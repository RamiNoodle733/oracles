// The static analysis (analysis.mjs) in a worker thread of its own, one per
// session (check.mjs, openSession). The analysis is synchronous: on a large
// package its type checking holds the thread it runs on for as long as it
// takes (110 s on TanStack DB's `db` package before each function's
// references were resolved once, 3.3 s since; issue #173). On the session's
// thread that stopped the daemon's beat, so the CLI that waited on it gave
// up and checked cold (v21.2 R39) although the daemon was working. On its
// own thread, the session's thread stays free to beat. The worker keeps the
// analysis's memory (its compiler host and last ownership) between the
// session's checks, as the session's thread did.
//
// The check beats each time the analysis tells it that it moved on (a test
// file read, a source instrumented, a file parsed for the program, a
// function walked for its owners), at most every BEAT_MS, as it beats each
// time it polls a running copy: a beat says that the work goes on, not only
// that the thread is free.
// An analysis stuck in one step sends nothing, and its CLI's bound ends the
// wait as it did on the session's thread.
//
// The result crosses the thread as plain data: the instrumented sources,
// the mutants and the declarations as they are, and the ownership as its
// snapshot for the sources the check asks about (owners.mjs,
// ownershipView). An error crosses as its class (a refusal or not), its
// message, its stack and its own plain fields (a refusal's fix, an error's
// code).
import { writeSync } from 'node:fs'
import { getHeapStatistics } from 'node:v8'
import { parentPort, Worker, workerData } from 'node:worker_threads'
import { analyze, cliTypeScript } from './analysis.mjs'
import { Refusal } from './ending.mjs'
import { ownershipView } from './owners.mjs'

const role = `oracle-gaps-analysis`
const BEAT_MS = 200

// An error's own fields that cross the thread: those with a plain value.
const plainFields = (error) =>
  Object.fromEntries(
    Object.entries(error ?? {}).filter(([, value]) =>
      [`string`, `number`, `boolean`].includes(typeof value),
    ),
  )

if (workerData?.role === role) {
  const ts = cliTypeScript()
  parentPort.on(`message`, ({ id, pkg, sources, testFiles, asked }) => {
    let told = 0
    const progress = () => {
      if (Date.now() - told < BEAT_MS) return
      told = Date.now()
      parentPort.postMessage({ id, progress: true, at: told })
    }
    try {
      const {
        sources: judged,
        instrumented,
        childInstrumented,
        mutants,
        declarations,
        owned,
      } = analyze(ts, pkg, sources, testFiles, progress, {
        holdable: workerData.holdable === true,
      })
      parentPort.postMessage({
        id,
        result: {
          sources: judged,
          instrumented,
          childInstrumented,
          mutants,
          declarations,
          owned: owned.snapshot(
            [...new Set([...judged, ...asked])],
            [...declarations.keys()],
          ),
        },
      })
    } catch (error) {
      parentPort.postMessage({
        id,
        error: {
          ...plainFields(error),
          refusal: error instanceof Refusal,
          name: error.name,
          message: String(error.message ?? error),
          stack: error.stack,
        },
      })
    }
  })
}

/**
 * Ends the process as V8 ends one that runs out of memory: its fatal line,
 * which names the heap, then an abort. The supervisor reads the line and
 * tells the user to give Node more memory (index.mjs), as it did when the
 * analysis ran on the session's thread.
 */
function abortOutOfMemory(error) {
  // Written at once, before the abort, which would drop a buffered write.
  writeSync(
    2,
    `FATAL ERROR: the static analysis thread reached its heap limit - JavaScript heap out of memory (${error.message})\n`,
  )
  process.abort()
}

/**
 * The session's analysis thread. `analyze` resolves with what analysis.mjs
 * returns, the ownership answering for `sources` and `asked` (the sources
 * of the check's authored mutants), and calls `beat` as the analysis moves
 * on, at most every BEAT_MS, with the worker's time of the move. The worker
 * holds the process open only while an analysis runs. It has a heap of its
 * own, which may grow to the same limit as this process's main heap
 * (`heapMb`), on top of it, since a large package's program is most of the
 * analysis's memory. A worker that runs
 * out of memory ends the process (`outOfMemory`); one that dies otherwise
 * fails its check, and the next check starts another. `close` fails an
 * analysis still running and ends the worker. Only a `holdable` thread, the
 * daemon's, holds at the analysis's test-only pause point (analysis.mjs).
 */
export function analysisThread({
  heapMb = Math.ceil(getHeapStatistics().heap_size_limit / 2 ** 20),
  outOfMemory = abortOutOfMemory,
  holdable = false,
} = {}) {
  let worker
  let next = 0
  const pending = new Map()
  const failAll = (error) => {
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
    worker = undefined
  }
  const start = () => {
    const started = new Worker(new URL(import.meta.url), {
      workerData: { role, holdable },
      resourceLimits: { maxOldGenerationSizeMb: heapMb },
    })
    started.on(`message`, ({ id, progress, at, result, error }) => {
      const waiter = pending.get(id)
      // A message for an analysis that close failed, from a worker that is
      // ending, has no waiter.
      if (!waiter) return
      if (progress) {
        waiter.beat(at)
        return
      }
      pending.delete(id)
      if (pending.size === 0) started.unref()
      if (error === undefined) {
        waiter.resolve(result)
        return
      }
      const { refusal, name, message, stack, ...fields } = error
      const failure = Object.assign(
        refusal ? new Refusal(message, fields.fix) : new Error(message),
        fields,
      )
      // The analysis throws errors only, each with its name and stack.
      failure.name = name
      failure.stack = stack
      waiter.reject(failure)
    })
    // The first of `error` and `exit` fails what is pending; the other finds
    // the worker already gone.
    const lost = (error) => {
      if (worker !== started) return
      if (error.code === `ERR_WORKER_OUT_OF_MEMORY`) outOfMemory(error)
      failAll(error)
    }
    started.on(`error`, lost)
    started.on(`exit`, (code) =>
      lost(new Error(`the analysis thread exited with code ${code}`)),
    )
    return started
  }
  return {
    async analyze(
      { pkg, sources, testFiles, asked = /** @type {string[]} */ ([]) },
      beat,
    ) {
      worker ??= start()
      const id = (next += 1)
      worker.ref()
      const result = await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, beat })
        worker.postMessage({ id, pkg, sources, testFiles, asked })
      })
      // The snapshot stays as data too: plan.mjs `sourceOwnersOf` reads it.
      return {
        ...result,
        owned: ownershipView(result.owned),
        snapshot: result.owned,
      }
    },
    async close() {
      const closing = worker
      failAll(new Error(`the analysis thread was closed`))
      await closing?.terminate()
    },
  }
}
