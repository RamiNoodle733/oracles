// Test-side harness for the gap report.
//
// It does three jobs inside every test worker:
//
// 1. It defines `globalThis.__oracleGaps`, the switch that the instrumented
//    source calls at each mutation site (see schemata.mjs). The switch runs
//    the original code unless the site's mutant is the active one, and it
//    records which sites each test reached and which outcomes each `if`
//    condition took.
// 2. It records what each test asserted about. Every value a test passes to
//    `expect(...)` is serialized and folded into one hash per test, so a
//    mutant run can be compared with the unmutated run: equal hashes mean
//    the assertions saw the same values in the same order.
// 3. It skips tests that the current run did not select, so a mutant runs
//    only the tests that reach it.
//
// The runner provides the current run's state (active mutant, selected tests,
// output path) with `provide('oracleGaps', …)`, read here with `inject`. Each
// warm Vitest context provides its own state, so several can run mutants at
// once. A state file named by ORACLE_GAPS_STATE is the fallback. This file is
// copied into the target package, so `vitest` here is the target's own copy
// and its `chai` is the one the tests use.
//
// In a mutant run, the oracle framework stops a property's unit at its first
// failure instead of shrinking it: a kill needs one failing history, not the
// smallest one.
import mutationSwitch from './mutation-switch.cjs'
import { createHook } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import fs, {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs'
import { once } from 'node:events'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve as resolvePath,
} from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { threadId } from 'node:worker_threads'
import { afterAll, beforeEach, chai, expect, inject, vi } from 'vitest'
import {
  inputHash,
  keepProperties,
  patchWorkerThreads,
  watchReads,
} from './inputs.mjs'
import { raiseCount, realPathOf, waitForCount, writeWhole } from './paths.mjs'

const run =
  inject(`oracleGaps`) ??
  (process.env.ORACLE_GAPS_STATE
    ? JSON.parse(readFileSync(process.env.ORACLE_GAPS_STATE, `utf8`))
    : { mutant: null, select: null, capture: null })
// A batch runs many copies of test files in one worker, each with its own
// mutant (check.mjs). This file runs before each copy loads, so it takes
// that copy's settings, and resets the module registry: the copy's imports
// then load the package's modules afresh, under its mutant, with no state
// left by an earlier copy.
// Real clocks and timers, taken once per worker, when the first copy's setup
// runs: before any test fakes timers, `Date`, or `performance`, and before
// the counting wrappers below replace the timers. So are the builtins the
// capture calls on the values a test asserts on and on `globalThis`: a test
// may spy on one and count its calls, and the capture's own calls must not
// reach that spy.
const real = (globalThis.__oracleGapsReal ??= {
  setInterval: globalThis.setInterval,
  now: Date.now.bind(Date),
  keys: Object.keys,
  getPrototypeOf: Object.getPrototypeOf,
  getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
  is: Object.is,
  ownKeys: Reflect.ownKeys,
  isArray: Array.isArray,
  from: Array.from,
  isView: ArrayBuffer.isView,
  isInteger: Number.isInteger,
  stringify: JSON.stringify,
})
const realInterval = real.setInterval
const realNow = real.now

// A wrapper keeps every own property of the function it wraps, such as
// `util.promisify.custom`, so `util.promisify(setTimeout)` still resolves
// with its value under the capture (inputs.mjs, keepProperties).

// The paths to the clock, wrapped once per worker, before any test file
// loads, each telling the copy now running (`__oracleGapsClock`): a timer or
// an interval of the global functions (a test that made one can do work that
// follows the clock, as a polling or a deadline loop does, classify.mjs; an
// immediate waits a turn, not a time, as the framework's `withinTurns` does,
// so it is not told); a read of
// `Date.now`, `new Date()` or `Date()` with no argument, `performance.now`,
// `performance.eventLoopUtilization`, `process.hrtime`, `process.uptime`,
// `os.uptime`, and `Temporal.Now`; a timer of `node:timers` or
// `node:timers/promises` (which do not go through the global functions),
// of `AbortSignal.timeout`, and of `Atomics.wait` or `Atomics.waitAsync`
// with a timeout; and `monitorEventLoopDelay`. A fake clock replaces
// these, and its reads do not follow the real clock. A reference taken
// before this file ran (a module that loads before the harness and keeps
// `Date.now`) is not seen.
if (!globalThis.__oracleGapsClocks) {
  globalThis.__oracleGapsClocks = true
  const told = (read) =>
    keepProperties(read, function (...args) {
      globalThis.__oracleGapsClock?.()
      return read.apply(this, args)
    })
  globalThis.setTimeout = told(globalThis.setTimeout)
  globalThis.setInterval = told(globalThis.setInterval)
  const RealDate = Date
  RealDate.now = told(RealDate.now)
  const TrackedDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      if (args.length === 0) globalThis.__oracleGapsClock?.()
      return Reflect.construct(target, args, newTarget)
    },
    apply(target, self, args) {
      globalThis.__oracleGapsClock?.()
      return Reflect.apply(target, self, args)
    },
  })
  // A date's constructor stays the global `Date`.
  RealDate.prototype.constructor = TrackedDate
  globalThis.Date = TrackedDate
  performance.now = told(performance.now)
  performance.eventLoopUtilization = told(performance.eventLoopUtilization)
  process.hrtime = told(process.hrtime)
  process.hrtime.bigint = told(process.hrtime.bigint)
  process.uptime = told(process.uptime)
  AbortSignal.timeout = told(AbortSignal.timeout)
  // A wait with a timeout returns by the clock, or by another thread's
  // timing.
  for (const name of [`wait`, `waitAsync`]) {
    const wait = Atomics[name]
    if (wait)
      Atomics[name] = keepProperties(wait, function (...args) {
        if (args[3] !== undefined && args[3] !== Infinity)
          globalThis.__oracleGapsClock?.()
        return wait.apply(this, args)
      })
  }
  const now = globalThis.Temporal?.Now
  for (const name of now ? Object.getOwnPropertyNames(now) : [])
    if (typeof now[name] === `function`) now[name] = told(now[name])
  const require = createRequire(import.meta.url)
  const timers = require(`node:timers`)
  const promises = require(`node:timers/promises`)
  for (const module of [timers, promises])
    for (const name of [`setTimeout`, `setInterval`])
      module[name] = told(module[name])
  promises.scheduler.wait = told(promises.scheduler.wait)
  const os = require(`node:os`)
  os.uptime = told(os.uptime)
  const hooks = require(`node:perf_hooks`)
  hooks.monitorEventLoopDelay = told(hooks.monitorEventLoopDelay)
  // Synchronous process calls do not enter async_hooks' I/O callbacks.
  // Record native execution before launch, even if the child discards the
  // preload or its telemetry and marker writes both fail.
  const children = require(`node:child_process`)
  const customPromise = Symbol.for(`nodejs.util.promisify.custom`)
  const nativeLaunch = (launch, custom = true) => {
    const wrapped = function (...args) {
      globalThis.__oracleGapsNativeClock?.()
      return launch.apply(this, args)
    }
    // execFile's promise implementation closes over the original function;
    // copying it unchanged would bypass the launch boundary. Its promise,
    // return properties and double-promisify identity remain unchanged.
    for (const key of Reflect.ownKeys(launch)) {
      if (key === `prototype`) continue
      const descriptor = Object.getOwnPropertyDescriptor(launch, key)
      if (key === customPromise && typeof descriptor.value === `function`) {
        if (custom) descriptor.value = nativeLaunch(descriptor.value, false)
        else if (descriptor.value === launch) descriptor.value = wrapped
      }
      Object.defineProperty(wrapped, key, descriptor)
    }
    return wrapped
  }
  for (const name of [
    `spawn`,
    `spawnSync`,
    `exec`,
    `execSync`,
    `execFile`,
    `execFileSync`,
    `fork`,
  ])
    children[name] = nativeLaunch(children[name])
  // `util.promisify` of a global or `node:timers` timer resolves through
  // `node:timers/promises`, whose functions are told above.
  syncBuiltinESMExports()
}
const unit = run.units?.[globalThis.__vitest_worker__?.filepath]
// The mutants that a copy earlier in this batch killed. A later copy of the
// same mutant runs nothing: the mutant is decided (stop at first kill).
if (globalThis.__oracleGapsKilled?.capture !== run.capture)
  globalThis.__oracleGapsKilled = { capture: run.capture, mutants: new Set() }
const killed = globalThis.__oracleGapsKilled.mutants
const skippedCopy = unit !== undefined && killed.has(unit.mutant)
// The global names the worker had before its first copy loaded. Resetting
// modules gives a copy fresh module state, but a module may also mark
// `globalThis` (a duplicate-instance check does), and that mark would
// outlive the reset. Each copy starts from the worker's first globals, as in
// a fresh worker; Vitest's names and this runner's stay.
const firstGlobals = (globalThis.__oracleGapsGlobals ??= new Set(
  real.ownKeys(globalThis),
))
// A setup file may define a new global without \`configurable\`, which no
// reset could remove: the next copy's setup would then throw "Cannot
// redefine property". A new global stays removable, so each copy still
// starts from the worker's first globals.
if (!globalThis.__oracleGapsDefine) {
  globalThis.__oracleGapsDefine = true
  const removable = (target, key, descriptor) =>
    target === globalThis && !firstGlobals.has(key)
      ? { ...descriptor, configurable: true }
      : descriptor
  const define = Object.defineProperty
  const defineAll = Object.defineProperties
  const reflectDefine = Reflect.defineProperty
  Object.defineProperty = (target, key, descriptor) =>
    define(target, key, removable(target, key, descriptor))
  Object.defineProperties = (target, descriptors) =>
    target === globalThis
      ? defineAll(
          target,
          Object.fromEntries(
            real
              .ownKeys(descriptors)
              .map((key) => [key, removable(target, key, descriptors[key])]),
          ),
        )
      : defineAll(target, descriptors)
  Reflect.defineProperty = (target, key, descriptor) =>
    reflectDefine(target, key, removable(target, key, descriptor))
}
const ownName = (key) =>
  /^(__vitest|__VITEST|__oracle|vitest)/i.test(
    typeof key === `symbol` ? (key.description ?? ``) : key,
  )
function stateOf() {
  if (run.units && !skippedCopy) {
    for (const key of real.ownKeys(globalThis))
      if (!firstGlobals.has(key) && !ownName(key)) delete globalThis[key]
    vi.resetModules()
  }
  return unit ? { ...run, ...unit } : run
}
const state = stateOf()
// In a mutant run, the oracle framework stops a property's unit at its first
// failure and does not shrink it: a kill needs one failing history, not the
// smallest one (maintainer decision, 2026-12-18). Set for every copy, as a
// worker keeps `__oracle` globals from one copy to the next. An unmutated
// run shrinks, so a failure it reports names its smallest history.
globalThis.__oracleFirstFailure = state.mutant != null
// A test-only hook for the CLI's own oracle, not for users:
// ORACLE_GAPS_TEST_TORN_ROWS names a directory where each batch's watchdog
// counts its polls (`state.hold`, check.mjs). A batch's closing row is then
// written in two appends, and the second waits until the watchdog has polled
// twice after the first, so a poll reads the row half written, by construction
// and not by timing (issue #83). The hold writes `<hold>.reached` once that
// happens, or `<hold>.unreached` if the watchdog does not poll within 60 s,
// which the oracle reports as an unreached witness. Every row ends with a
// newline in either case.
function appendClosingRow(row) {
  const hold = state.hold
  // Only a batch's copy (`unit`) has a watchdog that polls.
  if (hold === undefined || unit === undefined)
    return appendFileSync(state.capture, row)
  const half = row.length >> 1
  appendFileSync(state.capture, row.slice(0, half))
  // The watchdog raises the count by an append (raiseCount), so this read
  // never blocks a raise (#211). The count keeps one file: a watchdog that
  // rewrote it by a rename, which win32 refuses beside this read, marks the
  // hold `replaced` on every platform, and a count this read cannot take marks
  // it `unreadable`. Either fails the witness, as `unreached` does.
  let marker
  try {
    marker = waitForCount(`${hold}.polls`, 2)
  } catch {
    marker = `unreadable`
  }
  writeWhole(`${hold}.${marker}`, ``)
  appendFileSync(state.capture, row.slice(half))
}
// What this copy reads: each file through fs, on any path, node_modules
// included, by a sync, a promise, or a callback read, or a check of whether
// a file exists or what it is; and each environment variable, or the set of
// names when the copy lists them (inputs.mjs). Every read is a daemon input
// (maintainer decision, 2026-11-16): the daemon stores the run under them as
// it does the modules the copy evaluated (the closing row's `loaded`), so an
// edit of only such an input runs it again, as a cold run sees the edit
// (law 9). A file keeps its hash from the copy's first read of it, so the
// run is stored under the text it read and not under an edit that lands
// later in the run (review of #55, F1). A variable's hash is the runner's,
// from the environment it gives the check (check.mjs, servedHash). A file
// that the copy, or a process it started at any depth, wrote before the copy
// read it is its own output, no input, whether the copy reads its text or
// tests whether it exists (`stat:`).
globalThis.__oracleGapsReads = new Map()
const wrote = new Set()
// The child processes' writes: every Node process a test starts preloads
// child-writes.mjs, which each of its own children inherits through
// NODE_OPTIONS, and appends the key of each file it writes to this copy's
// log, in the session directory beside this file.
// The session directory, from this file's path. Not `new URL(<literal>,
// import.meta.url)`: a client-transform environment (jsdom) rewrites that
// form to a URL of Vite's dev server.
const home = dirname(fileURLToPath(import.meta.url))
const childLog = join(
  home,
  `child-writes-${process.pid}-${threadId}-${(globalThis.__oracleGapsCopies = (globalThis.__oracleGapsCopies ?? 0) + 1)}.log`,
)
let childRead = 0
// A run whose child resolutions were not all logged cannot be stored.
let nativeUncacheable = false
// Native work in this file, a launch or a child's telemetry: its clocks run
// outside this realm's wrappers, so every later test's count could follow
// the clock (a module-load child can feed later tests).
let nativeClocked = false
// The processes and workers this copy launched, and how many of them checked
// in through the preload (child-writes.mjs `S`): a launch that never checks
// in logged none of its reads, so the copy is not stored.
let launches = 0
let checkedIn = 0
/**
 * Folds the log lines that the copy's process tree wrote since the last fold,
 * in the order they were written (child-writes.mjs). A child's read of a file
 * that the tree had not written is an input of the copy, with the hash the
 * child took at that read; a child's write makes the file the tree's own
 * output. A line still being written waits for the next fold (133-2).
 */
function foldChildren() {
  // Only the bytes after the last fold (`childRead`), so a check's folds cost
  // what the tree wrote since the last one, not the whole log (review of #133,
  // 133-15).
  let text
  let fd
  try {
    // Sized before it is opened: most copies start no process, so the log
    // does not exist, and a failed open throws, on every read the copy
    // records. The original statSync (inputs.mjs) records no read.
    const found = globalThis.__oracleGapsOriginalFs.statSync(childLog, {
      throwIfNoEntry: false,
    })
    if (found === undefined || found.size <= childRead) return
    fd = openSync(childLog, `r`)
    const size = fstatSync(fd).size
    if (size <= childRead) return
    const chunk = Buffer.alloc(size - childRead)
    readSync(fd, chunk, 0, chunk.length, childRead)
    text = chunk.toString(`utf8`)
  } catch {
    return
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  const end = text.lastIndexOf(`\n`)
  if (end < 0) return
  const reads = globalThis.__oracleGapsReads
  let childCut = false
  for (const line of text.slice(0, end).split(`\n`)) {
    if (line === ``) continue
    const event = JSON.parse(line)
    const [op, key, hash] = event
    if (op === `U`) {
      nativeUncacheable = true
      continue
    }
    if (op === `S`) {
      if (key === childLog) checkedIn += 1
      continue
    }
    if (op === `M`) {
      // A child belongs to the test that spawned it, even if it outlives that test.
      // Late events cannot become evidence for a different test.
      if (key !== null && (!inTest || key !== childOwner)) continue
      const [kind, id, value] = event.slice(2)
      const inOwner = key !== null
      // Child clocks and timers are outside this realm's wrappers. Native
      // work is measured, but it cannot certify a count-only verdict. Its
      // reads are logged (child-writes.mjs and the loader's resolution
      // inputs), so the unit stays storable (decision by Kyle Mathews,
      // 2026-12-17).
      nativeClocked = true
      clocked = true
      if (kind === `hit`) {
        ;(inOwner ? hits : background).add(id)
        if (inOwner) historyHits?.add(id)
      }
      if (kind === `infect`) (inOwner ? infected : backgroundInfected).add(id)
      if (kind === `calls` && inOwner) calls += id
      if (kind === `cut` && inOwner) childCut = true
      if (kind === `outcome`) {
        const into = inOwner ? outcomes : backgroundOutcomes
        const seen = into.get(id) ?? [false, false]
        seen[value ? 0 : 1] = true
        into.set(id, seen)
      }
      continue
    }
    if (op === `W`) markOwn(key)
    // A child's stat or listing of a path the tree wrote before it is the
    // tree's own output too: its key names the file, as ownOutput maps it.
    else if (!isOwn(key) && !reads.has(key)) reads.set(key, hash)
  }
  childRead += Buffer.byteLength(text.slice(0, end + 1))
  // The capture append in spin() is watched too. Consume the child event
  // before that append can re-enter this fold, so the cut row is written
  // once and earlier recorded behavioral verdicts remain ahead of it.
  if (childCut) spin()
}
/**
 * Whether the copy or a process it started wrote the file that `key` names:
 * a stat of a file is a read of the file (`stat:` and `statx:`).
 */
function ownOutput(key) {
  foldChildren()
  return isOwn(key)
}
// Whether the tree wrote, or made, the path a read names: by the name it was
// read under, or by its real path, so a read through a link the test made to
// its own output is no input either (decision by Kyle Mathews, 2026-12-17:
// the store keeps such runs). A missing path's real path is its directory's.
function realKeyOf(own) {
  if (!own.startsWith(`fs:`)) return own
  const path = own.slice(3)
  const original = globalThis.__oracleGapsOriginalFs
  try {
    return `fs:${posixOf(original.realpathSync(path))}`
  } catch {
    try {
      return `fs:${posixOf(original.realpathSync(dirname(path)))}/${basename(path)}`
    } catch {
      return own
    }
  }
}
function isOwn(key) {
  const own = ownKeyOf(key)
  return wrote.has(own) || wrote.has(realKeyOf(own))
}
// A write marks the path as named and its real path, so a read under either
// spelling is the tree's own.
function markOwn(key) {
  wrote.add(key)
  wrote.add(realKeyOf(key))
}
// The write log's key for a read's key: a stat, metadata, or listing of a path
// names the path, which the log keys as `fs:` (the tree's writes and makes).
function ownKeyOf(key) {
  return key.replace(/^(stat|statx|dirs?):/, `fs:`)
}
// Rule: an append to the run's own capture rows or test-output.log reads
// nothing first, since the runner created that file for this run, so its
// text is the run's own output and not an input. The reuse miss of #133: the
// log's first pre-read was recorded as missing, the log grew while the run
// settled, so the unit was never stored. A plain read of either file is
// still an input.
const posixOf = (path) =>
  process.platform === `win32` ? path.replaceAll(`\\`, `/`) : path
function isRunnerOwnAppend(key, write) {
  if (write !== `append` || !state.capture || key.startsWith(`env:`))
    return false
  const own = [state.capture, join(dirname(state.capture), `test-output.log`)]
  const path = canonicalOf(key.slice(key.indexOf(`:`) + 1))
  return own.some((file) => path === canonicalOf(file))
}
// A file's path with its directory's real path, so one file has one spelling
// whatever name it was given: win32's 8.3 short name of the temporary
// directory (`RUNNER~1`) is expanded, as the keys' paths are. The directory
// of a missing file's path is kept as it is named.
function canonicalOf(file) {
  const path = posixOf(file)
  try {
    return `${realPathOf(dirname(path))}/${basename(path)}`
  } catch {
    return path
  }
}
watchReads((key, write) => {
  // The child reads that came before this event fold first, so each is
  // judged, in its order, before this read tests the tree's writes and the
  // reads (CR-16: a child's earlier hash must not be overwritten here).
  foldChildren()
  const reads = globalThis.__oracleGapsReads
  // A read, or the read that a write which keeps its bytes makes before the
  // write (`append`, 133-3, CR-21), is an input unless the copy or its process
  // tree wrote the file first, or the append is the runner's own
  // (isRunnerOwnAppend). A write marks the file once it has succeeded (`true`).
  if (
    write !== true &&
    !isRunnerOwnAppend(key, write) &&
    !reads.has(key) &&
    !wrote.has(key) &&
    !ownOutput(key)
  )
    reads.set(key, key.startsWith(`env:`) ? null : inputHash(key))
  if (write === true) markOwn(key)
})
if (!globalThis.__oracleGapsChildren) {
  globalThis.__oracleGapsChildren = true
  process.env.NODE_OPTIONS =
    `${process.env.NODE_OPTIONS ?? ``} --import=${pathToFileURL(join(home, `child-writes.mjs`)).href}`.trim()
}
process.env.ORACLE_GAPS_CHILD_WRITES = childLog
process.env.ORACLE_GAPS_LAUNCH = childLog
if (state.childSources)
  process.env.ORACLE_GAPS_CHILD_SCHEMATA = state.childSources
else delete process.env.ORACLE_GAPS_CHILD_SCHEMATA
process.env.ORACLE_GAPS_CHILD_MUTANT = JSON.stringify(state.mutant)
process.env.ORACLE_GAPS_CHILD_PROBES = JSON.stringify(state.probeSites ?? [])
process.env.ORACLE_GAPS_CHILD_BUDGET = String(
  state.callBudget ?? Number.MAX_SAFE_INTEGER,
)
delete process.env.ORACLE_GAPS_CHILD_TEST
// This realm explicitly owns a capture. Its lexical context takes precedence
// over an outer worker's launch snapshot without consulting shared env state.
function childContext() {
  return {
    ORACLE_GAPS_CHILD_WRITES: childLog,
    ORACLE_GAPS_LAUNCH: childLog,
    ...(state.childSources
      ? { ORACLE_GAPS_CHILD_SCHEMATA: state.childSources }
      : {}),
    ORACLE_GAPS_CHILD_MUTANT: JSON.stringify(state.mutant),
    ORACLE_GAPS_CHILD_PROBES: JSON.stringify(state.probeSites ?? []),
    ORACLE_GAPS_CHILD_BUDGET: String(
      state.callBudget ?? Number.MAX_SAFE_INTEGER,
    ),
    ...(childOwner === undefined ? {} : { ORACLE_GAPS_CHILD_TEST: childOwner }),
  }
}
globalThis.__oracleGapsLocalContext = childContext
// Node resolves a require without fs: the package.json files that decide a
// request's main (its directory's) and type (the resolved file's package
// scope) are read by Node itself, so the fs wrapper never sees them (probed:
// editing a sub's main changed the module, and no fs read showed it). This
// wraps Module._resolveFilename, Node's private resolver, in this realm. Each
// resolution records the package.json files it consults, from the request's
// candidate and from the resolved file's directory, up to the first that
// exists (a missing one is recorded too), as inputs. The check (check.mjs,
// the header) says what the oracle shows if a Node version renames it.
const { Module } = createRequire(import.meta.url)(`node:module`)
if (typeof Module?._resolveFilename !== `function`)
  throw new Error(
    `oracle-gaps: this Node has no Module._resolveFilename, so a require's package.json inputs cannot be recorded (capture-setup.mjs)`,
  )
const resolveFilename = Module._resolveFilename
// The package.json keys from `dir` upward, through the first that exists.
function scopeKeysOf(dir) {
  const keys = []
  for (let at = dir; ; at = dirname(at)) {
    const key = `fs:${posixOf(join(at, `package.json`))}`
    keys.push(key)
    if (inputHash(key) !== `missing` || dirname(at) === at) break
  }
  return keys
}
function recordScope(dir) {
  // The child reads that came first fold before these reads are tested (CR-26).
  foldChildren()
  const reads = globalThis.__oracleGapsReads
  for (const key of scopeKeysOf(dir))
    if (!reads.has(key) && !wrote.has(key) && !ownOutput(key))
      reads.set(key, inputHash(key))
}
Module._resolveFilename = function (request, parent, ...rest) {
  const from = parent?.filename
  const relative =
    typeof request === `string` &&
    from !== undefined &&
    (request.startsWith(`.`) || isAbsolute(request))
  if (relative) recordScope(join(dirname(from), request))
  const result = resolveFilename.call(this, request, parent, ...rest)
  if (typeof result === `string` && isAbsolute(result))
    recordScope(dirname(result))
  return result
}
// Worker threads (#143): a worker starts with the NODE_OPTIONS its process
// had at start, not later ones, so the copy's preload (child-writes.mjs) is
// given to each worker in its execArgv, as each child process gets it. The
// class is replaced in this realm only, and the builtin's ESM exports are
// synced, so a test's `import { Worker }` gets the wrapper. A worker whose
// `env` is an object gets the log's name too.
if (!globalThis.__oracleGapsWorkers) {
  globalThis.__oracleGapsWorkers = true
  // The patch (inputs.mjs) is the same one each preloaded process applies, so
  // a worker started from a worker is covered too (CR-25).
  patchWorkerThreads(join(home, `child-writes.mjs`))
}
// A test's own writes to the process's stdout and stderr (a debugging
// `process.stdout.write`) go to the run's test-output.log, beside its
// capture, not to the CLI's streams, whose every line is a line of the
// gap report's stream (review of #46, F2). The check names the log.
if (state.capture)
  globalThis.__oracleGapsOutput = join(
    dirname(state.capture),
    `test-output.log`,
  )
if (!globalThis.__oracleGapsStreams) {
  globalThis.__oracleGapsStreams = true
  for (const stream of [process.stdout, process.stderr])
    stream.write = (chunk, encoding, callback) => {
      const done = typeof encoding === `function` ? encoding : callback
      const output = globalThis.__oracleGapsOutput
      if (output) appendFileSync(output, chunk)
      if (typeof done === `function`) done()
      return true
    }
}
// A batch's watchdog reads this row to know which copy is running. A copy
// whose test file fails to load runs no `afterAll` and so writes no closing
// row; the next copy's start ends its turn.
if (unit && state.capture)
  appendFileSync(
    state.capture,
    `${JSON.stringify({ file: globalThis.__vitest_worker__?.filepath, started: true, at: realNow() })}\n`,
  )
// The seed travels with each run's state, so a worker that a warm context
// started under an earlier check's seed runs under this run's seed.
if (`seed` in state) {
  if (state.seed === null) delete process.env[state.seedVariable]
  else process.env[state.seedVariable] = String(state.seed)
}
const fc = await import(`fast-check`).catch(() => undefined)
if (fc) {
  // A property that takes no seed from the shared config would draw new
  // histories on every run; a global seed makes every run draw the same ones.
  // Nothing else changes: a global stop at the first failure would also
  // stop the shrinking that a test of fast-check itself checks, and fail it
  // under every mutant, so only the oracle framework's own units stop
  // (`__oracleFirstFailure` above).
  fc.configureGlobal({
    ...fc.readConfigureGlobal(),
    seed: fc.readConfigureGlobal().seed ?? 20251102,
  })
}

// Ambient randomness is made deterministic per test: `Math.random`,
// `crypto.getRandomValues`, and `crypto.randomUUID` draw from a generator
// seeded by the test's name, so a test sees the same values in every run
// whatever ran before it. Production paths are unchanged; only the values
// they draw repeat.
function seededRandom(text) {
  let seed = 2166136261
  for (let i = 0; i < text.length; i += 1)
    seed = Math.imul(seed ^ text.charCodeAt(i), 16777619)
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function installRandom(text) {
  const next = seededRandom(text)
  Math.random = next
  const crypto = globalThis.crypto
  if (!crypto) return
  crypto.getRandomValues = (array) => {
    const bytes = new Uint8Array(
      array.buffer,
      array.byteOffset,
      array.byteLength,
    )
    for (let i = 0; i < bytes.length; i += 1)
      bytes[i] = Math.floor(next() * 256)
    return array
  }
  crypto.randomUUID = () => {
    const hex = Array.from({ length: 32 }, () =>
      Math.floor(next() * 16).toString(16),
    )
    hex[12] = `4`
    hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16)
    const text = hex.join(``)
    return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
  }
}
// Code that runs while the test file loads, such as a runtime nonce created
// on first use, draws from its own seeded generator; it runs in a fixed order.
installRandom(`module`)
const selected = state.select ? new Set(state.select) : null
// Set ORACLE_GAPS_DEBUG to a path to keep every rendered value, for finding
// the source of a nondeterministic capture.
const debug = process.env.ORACLE_GAPS_DEBUG
let digest = createHash(`sha1`)
let count = 0
// An oracle property's observations (oracle-property.ts) are hashed on their
// own. A mutant that changes one without failing the check is a comparison
// gap: the driver records an output that the check does not compare.
let observed = createHash(`sha1`)
let observations = 0

// Site hits and `if` outcomes for the running test. Code that runs outside
// any test (module setup, or async work that outlives its test) records into
// the file's background set, which counts for every test in the file.
let hits = new Set()
let outcomes = new Map()
let inTest = false
let childOwner
let childExecutions = 0
// The current test file. `afterAll`'s arguments differ between Vitest 3
// (the suite) and Vitest 4 (a fixture context, then the suite), so the file
// is taken from the last test instead.
let currentFile
const background = new Set()
const active = state.mutant
// Calls to the mutation helpers in the running test. A mutant that makes a
// loop spin forever on instrumented code calls them without end, and a
// worker stuck in such a loop never reaches a timer or a cancel. Past the
// copy's budget (`callBudget`, from check.mjs: a hundred times the most calls
// any unmutated test of the file made, and at least 100,000), the copy throws
// from every helper call and writes a spin row, and the batch reports it as a
// spin, which fails bounded work when its count cannot follow the clock
// (check.mjs `countOnly`). A count, unlike a clock, does not depend on load. It is also the
// test's work, which a work bound judges (classify.mjs): each site
// evaluation counts once, so a call statement, a call whose value is used, a
// comparison, a logical operator, an `if`, and each pass of a loop's
// condition count, and code with no site (a plain assignment, a `for...of`
// pass, a builtin's own work, code outside the instrumented sources) counts
// nothing. Probe code is never work (maintainer decision, 2026-11-16): a
// probe-only site (check.mjs `probeSites`) counts nothing either.
let calls = 0
let spun = false
const probeOnly = new Set(state.probeSites)
const hit = (id) => {
  ;(inTest ? hits : background).add(id)
  historyHits?.add(id)
  if (inTest && !probeOnly.has(id)) calls += 1
  if (spun || (state.callBudget && calls > state.callBudget)) spin()
}
// The test a cut ends, the route it registered, and whether its count could
// have followed the clock by then: a spin or no progress is a verdict of a
// built-in law on that route (M, 2026-11-16, "Spin, no progress and the work
// budget are kills"), and a spin only when its count could not (M, 2026-11-16,
// "Count-only kills").
function cutTest() {
  return {
    key: currentTask && testKey(currentTask),
    route,
    ...(clocked || ioDone.value ? { clocked: true } : {}),
  }
}
function spin() {
  if (!spun) {
    spun = true
    appendFileSync(
      state.capture,
      // The test that ran past the budget: a failing law's cut blocks its
      // mutant by that law (classify.mjs blockersOf).
      `${JSON.stringify({ file: thisFile, spin: true, ...cutTest() })}\n`,
    )
  }
  throw new Error(
    `oracle-gaps: the copy's call budget ran out (a loop that never ends)`,
  )
}
// The sites whose mutant would have changed a value here, in the running
// test or, outside any test, in the file's background. A mutant that
// changes no value in any unmutated run of its owners runs exactly as the
// unmutated code does, so it needs no run of its own (check.mjs). Calls, `!`,
// and logical operators always change a value. A comparison's mutant changes
// its value only when the two operators disagree on these operands; an
// operand that is not a primitive might run code when compared, so it counts
// as a change without a second comparison.
let infected = new Set()
// The first pair of operands each comparison saw in the running test (no
// mutant active: the unmutated runs classify with them), each as `shown`
// records it.
let operands = new Map()
const backgroundInfected = new Set()
// The outcomes of the `if`s that ran outside any test, such as at module
// load: code that runs when a file loads the module reaches every test of
// that file (maintainer decision, 2026-11-06), so these count as taken there.
const backgroundOutcomes = new Map()
const infect = (id) => (inTest ? infected : backgroundInfected).add(id)
const primitive = (value) =>
  value === null || (typeof value !== `object` && typeof value !== `function`)
// An operand as its kind and its text, which classify.mjs prints
// (`operandText`): `-0` for negative zero, a string past 40 characters as
// its first 37 and a digest of the whole, so two different values never
// record alike, and a value that is not a primitive as its type alone.
const shown = (value) => {
  if (!primitive(value)) return [typeof value]
  // Characters are code points, so a cut never splits an astral-plane one.
  const chars = typeof value === `string` ? real.from(value) : undefined
  if (chars !== undefined && chars.length > 40)
    return [
      `string`,
      chars.slice(0, 37).join(``),
      createHash(`sha1`).update(value).digest(`hex`).slice(0, 8),
    ]
  return [
    value === null ? `null` : typeof value,
    real.is(value, -0) ? `-0` : String(value),
  ]
}

// Temporary profiling (ORACLE_GAPS_PROFILE): how many fast-check histories
// each test ran, and in how many of them each site was hit, to measure what
// replaying only the reaching histories would save.
let histories = 0
let siteHistories = new Map()
let historyHits = null
// fast-check also outlives a batch's copies, so its wrapper calls the
// copy now running.
globalThis.__oracleGapsHistory = {
  get: () => historyHits,
  set: (value) => {
    historyHits = value
  },
  done: () => {
    if (!inTest || !historyHits) return
    histories += 1
    for (const id of historyHits)
      siteHistories.set(id, (siteHistories.get(id) ?? 0) + 1)
  },
}
if (fc && process.env.ORACLE_GAPS_PROFILE) {
  const samples = [
    () => fc.property(fc.constant(0), () => true),
    () => fc.asyncProperty(fc.constant(0), async () => true),
  ]
  for (const sample of samples) {
    const prototype = Object.getPrototypeOf(sample())
    const run = prototype.run
    if (typeof run !== `function` || run.counted) continue
    const counted = function (...args) {
      const history = globalThis.__oracleGapsHistory
      const outer = history.get()
      history.set(new Set())
      const done = () => {
        history.done()
        history.set(outer)
      }
      let result
      try {
        result = run.apply(this, args)
      } catch (error) {
        done()
        throw error
      }
      if (typeof result?.then === `function`) return result.finally(done)
      done()
      return result
    }
    counted.counted = true
    prototype.run = counted
  }
}
globalThis.__oracleGaps = mutationSwitch({
  active,
  hit,
  infect,
  operand(id, a, b) {
    if (inTest && !operands.has(id)) operands.set(id, [shown(a), shown(b)])
  },
  outcome(id, value) {
    const into = inTest ? outcomes : backgroundOutcomes
    const seen = into.get(id) ?? [false, false]
    seen[value ? 0 : 1] = true
    into.set(id, seen)
  },
})

function testKey(task) {
  const names = []
  for (let t = task; t; t = t.suite) if (t.name) names.unshift(t.name)
  return `${task.file?.filepath} > ${names.join(` > `)}`
}

// Random identifiers such as `crypto.randomUUID()` version keys differ on
// every run. Within one test, each distinct UUID is renamed `uuid#n` in order
// of first appearance: whether two values share an identity is kept, the
// random value is not.
const uuidPattern =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
let uuids = new Map()
function canonical(text) {
  return text.replace(uuidPattern, (uuid) => {
    const key = uuid.toLowerCase()
    if (!uuids.has(key)) uuids.set(key, `uuid#${uuids.size}`)
    return uuids.get(key)
  })
}

// Wall-clock times such as `Date.now()` stamps differ on every run too. An
// integer or Date within ten years of this run's start is a time and renders
// as `time`. Even whether two stamps are equal depends on whether two events
// fell in the same millisecond, so no identity is kept. Time cannot be made
// deterministic the way randomness is (below): timers depend on it.
const runStart = Date.now()
const tenYears = 10 * 365 * 24 * 60 * 60 * 1000
const time = () => `time`

// A class instance renders as its identity, `ClassName#n` in order of first
// appearance in the test, not as its fields. A matcher such as `toBe` compares
// identity, and a production object's fields hold internal state, including
// clock readings, that no assertion sees. A class with its own `toJSON`, and a
// Temporal value, render through it instead. Limit: a mutant that changes
// only the fields of a class instance compared with `toEqual` reads as no
// observed difference; captures classify survivors and never decide a kill.
let identities = new Map()
function identity(value, name) {
  if (!identities.has(value))
    identities.set(value, `${name}#${identities.size}`)
  return identities.get(value)
}
const isTime = (value) =>
  real.isInteger(value) && Math.abs(value - runStart) < tenYears

// A stable, cycle-safe rendering. It keeps the distinctions an assertion can
// see (types, order, Map and Set entries, error identity by name and message)
// and drops ones it cannot (object identity, functions' bodies).
function render(value, seen = new Set(), depth = 0) {
  if (depth > 8) return `…`
  if (value === null) return `null`
  const type = typeof value
  if (type === `undefined`) return `undefined`
  if (type === `number`)
    return real.is(value, -0) ? `-0` : isTime(value) ? time() : String(value)
  if (type === `string`) return real.stringify(canonical(value.slice(0, 4000)))
  if (type === `boolean` || type === `bigint`) return `${type}:${value}`
  if (type === `symbol`) return `symbol:${value.description ?? ``}`
  if (type === `function`) return `fn:${value.name}`
  if (seen.has(value)) return `[cycle]`
  seen.add(value)
  try {
    if (value instanceof Error)
      return `Error:${value.name}:${canonical(value.message)}:${render(value.cause, seen, depth + 1)}`
    if (value instanceof Date)
      return `Date:${isTime(value.getTime()) ? time() : value.getTime()}`
    if (value instanceof Map)
      return `Map{${[...value].map(([k, v]) => `${render(k, seen, depth + 1)}=>${render(v, seen, depth + 1)}`).join(`,`)}}`
    if (value instanceof Set)
      return `Set{${[...value].map((v) => render(v, seen, depth + 1)).join(`,`)}}`
    if (real.isArray(value))
      return `[${value.map((v) => render(v, seen, depth + 1)).join(`,`)}]`
    if (real.isView(value))
      return `${value.constructor.name}(${real.from(value).join(`,`)})`
    if (typeof value.then === `function`) return `Promise`
    const prototype = real.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      const name = value.constructor?.name ?? `anonymous`
      if (typeof value.toJSON === `function`)
        return `${name}(${render(value.toJSON(), seen, depth + 1)})`
      if (String(value[Symbol.toStringTag] ?? ``).startsWith(`Temporal.`))
        return `${name}(${String(value)})`
      return identity(value, name)
    }
    const name = prototype === null ? `null-proto` : `Object`
    const keys = real.keys(value).sort()
    // An accessor is recorded as one, never called: a getter can count its
    // reads, and the capture must not change what the test observes.
    const field = (k) => {
      const descriptor = real.getOwnPropertyDescriptor(value, k)
      return descriptor && !(`value` in descriptor)
        ? `accessor`
        : render(value[k], seen, depth + 1)
    }
    return `${name}{${keys.map((k) => `${k}:${field(k)}`).join(`,`)}}`
  } finally {
    seen.delete(value)
  }
}

// Every matcher is a method on chai's Assertion prototype. Wrapping each one
// records its name and the value under test before the matcher runs. chai
// outlives the copies of a batch (check.mjs), so the wrappers are installed
// once per worker and call the hooks of the copy now running.
globalThis.__oracleGapsHooks = {
  matcher(name, assertion) {
    // Outside any test (a file-level hook, or async work that outlived its
    // test) there is no row: the last one closed its hash (finishTest), and
    // updating it throws out of the hook (#188). The assertion still runs,
    // so a failing one still fails the file.
    if (!inTest) return
    try {
      const rendered = `${name}(${render(chai.util.flag(assertion, `object`))})\n`
      digest.update(rendered)
      if (debug)
        appendFileSync(
          debug,
          `${expect.getState().currentTestName}\t${rendered}`,
        )
      count += 1
    } catch {
      digest.update(`${name}(unrenderable)\n`)
    }
  },
  inTest: () => inTest,
  errors: () => currentTask?.result?.errors ?? [],
  recordAssertion: () => recordAssertion(),
}
const proto = chai.Assertion.prototype
// `withTest` is Vitest's binding of an assertion to its test, and `assert` is
// the check every matcher calls; neither is a matcher. Whether `withTest`
// runs varies between runs, and wrapping `assert` counts each matcher twice.
const notMatchers = new Set([`constructor`, `withTest`, `assert`])
const WRAPPED = Symbol.for(`oracle-gaps.wrapped`)
if (!proto[WRAPPED]) {
  proto[WRAPPED] = true
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (notMatchers.has(name)) continue
    const descriptor = Object.getOwnPropertyDescriptor(proto, name)
    if (!descriptor || typeof descriptor.value !== `function`) continue
    const matcher = descriptor.value
    Object.defineProperty(proto, name, {
      ...descriptor,
      value: function (...args) {
        const hooks = globalThis.__oracleGapsHooks
        hooks.matcher(name, this)
        // A soft assertion (`expect.soft`) does not throw: Vitest records its
        // failure among the test's errors and the test goes on. A failure is
        // seen as a new assertion error there.
        const soft = hooks.inTest() && chai.util.flag(this, `soft`)
        const errorsBefore = hooks.errors().length
        try {
          const returned = matcher.apply(this, args)
          if (
            soft &&
            hooks
              .errors()
              .slice(errorsBefore)
              .some((error) => error?.name === `AssertionError`)
          )
            hooks.recordAssertion()
          return returned
        } catch (error) {
          // A thrown assertion error is recognized by its type, never by its
          // message.
          if (hooks.inTest() && error instanceof chai.AssertionError)
            hooks.recordAssertion()
          throw error
        }
      },
    })
  }
}

// An assertion that fails is a verdict under an unnamed law, as older
// oracles judge (transitional; check.mjs), with the route active when it
// failed.
function recordAssertion() {
  recordVerdict(`(unnamed)\u0000${route}`, {
    property: currentFile,
    law: `(unnamed)`,
    checkpoint: `assertion`,
    route,
  })
}
// A verdict is kept on its test's row, written at the test's end, and also
// written at once as an `early` row. A cut copy may never end its test (a
// backstop, or a loop whose budget throw the test's own code swallows), and
// then its row is never written. The early row keeps the verdict, which is a
// kill when its route is reproducible: a later cut never erases it (register C
// 2026-11-24, "A verdict before a cut still kills"; check.mjs `earlyOf`).
function recordVerdict(key, value) {
  verdicts.set(key, value)
  if (state.capture && inTest)
    appendFileSync(
      state.capture,
      `${JSON.stringify({ file: thisFile, early: true, key: testKey(currentTask), verdict: value })}\n`,
    )
}

// A mutant run may stop at its first kill (maintainer decision,
// 2026-11-06): once a test fails with a verdict under a behavioral law, any
// but reach agreement, on a reproducible route, the file's remaining tests
// are skipped. The runner also runs no further file (check.mjs). A verdict
// in a test that passes kills nothing, as in the classification, and so does
// a verdict in a nondeterministic test.
// The reproducible routes, from classify.mjs through the run's state (this
// file is copied into the package and imports nothing of the CLI's).
const reproducibleRoutes = new Set(state.reproducibleRoutes ?? [])
let stopped = skippedCopy
let currentTask
// When the current test started, so its row records how long it took.
let testStarted = 0

// Each law violation the oracle framework raises, so the runner classifies
// a kill by the law that rejected the mutant rather than by error text.
let verdicts = new Map()
globalThis.__oracleVerdict = ({ property, law, checkpoint }) => {
  // A verdict after its test ended cannot be attributed to it.
  if (!inTest) return
  foldChildren()
  // A verdict carries the route active when it fired, so a test that runs
  // several campaigns is attributed per campaign.
  const key = `${property}\u0000${law}\u0000${checkpoint}\u0000${route}`
  recordVerdict(key, { property, law, checkpoint, route })
}
// The route the framework registered for the current test (index.mjs routeOf).
let route
globalThis.__oracleRoute = (registered) => {
  if (inTest) route = registered
}
// The work bound the current test's property declares (oracle-property.ts
// `work`): classify.mjs judges the test's work, its `calls`, against it.
let workBound
globalThis.__oracleWorkBound = (ratio) => {
  if (inTest) workBound = ratio
}
// Whether the current test's count could follow the clock (maintainer
// decision, 2026-11-12, under P3: a kill must replay on an idle machine):
// it made a real timer or interval by any path, or read the clock (the
// wrappers above), or its own I/O completed while it ran (`ioDone`, by state:
// the async_hooks hook below, never a sample). A read counts when any frame
// of its stack is the test's or production's: a read whose every frame is
// the test runner's (Vitest's, or Vite's module runner, which evaluates this
// file and the test files), fast-check's, the oracle framework's (its shrink
// budget), Node's, or this file's does not, while a user's read through a
// spy (tinyspy's frame first) still does.
let clocked = false
// A backslash separates only on win32 (on POSIX it is a name's character).
const SEP = process.platform === `win32` ? `[\\\\/]` : `/`
const machinery = new RegExp(
  `${SEP}node_modules${SEP}(?:vitest|@vitest|vite|fast-check|@fast-check|tinypool|tinyspy|chai|@tanstack${SEP}oracles)${SEP}|${SEP}packages${SEP}oracles${SEP}src${SEP}`,
)
// Whether a stack names the test's or production's code: a frame outside
// Node, this file, and the machinery.
const namesTest = (stack) =>
  String(stack)
    .split(`\n`)
    .slice(1)
    .some((frame) => {
      const file =
        frame.match(/\((.*):\d+:\d+\)$/)?.[1] ??
        frame.match(/at (.*):\d+:\d+$/)?.[1]
      return (
        file !== undefined &&
        !file.startsWith(`node:`) &&
        !file.endsWith(`capture-setup.mjs`) &&
        !machinery.test(file)
      )
    })
function fromTest() {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 50
  const stack = new Error().stack
  Error.stackTraceLimit = limit
  return namesTest(stack)
}
globalThis.__oracleGapsClock = () => {
  if (inTest && !clocked && fromTest()) clocked = true
}

// Native code can read clocks outside this realm's wrappers, so a test that
// launches a process or a worker is clocked. Its reads are logged by the
// preload, and the launch counts until the child checks in (`launches`): a
// child that dropped the preload keeps the copy from being stored.
globalThis.__oracleGapsNativeClock = () => {
  launches += 1
  if (!fromTest()) return
  nativeClocked = true
  clocked = true
}

globalThis.__oracleObserve = (checkpoint, value) => {
  // An observation from work that outlived its test has no row, as an
  // assertion outside a test has none (the matcher hook above).
  if (!inTest) return
  observed.update(`${checkpoint}(${render(value)})\n`)
  observations += 1
}

// Whether this `beforeEach` call continues the test already running: a
// property of @fast-check/vitest (`test.prop`) runs the suite's hooks
// between its runs. Such a call starts nothing: the test's state carries
// across its runs, and its one row is written when it finishes.
let continuing = false
function beginTest(context) {
  continuing = context.task === currentTask
  if (continuing) return
  // The row is written after all the test's hooks: a test file's own
  // `afterEach` that throws skips the hooks after it, and the row must not
  // depend on the test's cleanup.
  context.onTestFinished(() => finishTest(context))
  foldChildren()
  currentFile = context.task.file?.filepath
  currentTask = context.task
  observed = createHash(`sha1`)
  observations = 0
  if (stopped || (selected && !selected.has(testKey(context.task))))
    context.skip()
  // A copy is named for its batch, so a test's ambient randomness is
  // seeded by its key in the original file, which the unmutated runs use:
  // a mutant's copy draws what the original drew.
  const key = testKey(context.task)
  const copy = context.task.file?.filepath
  installRandom(
    unit?.file !== undefined && key.startsWith(`${copy} > `)
      ? `${unit.file}${key.slice(copy.length)}`
      : key,
  )
  digest = createHash(`sha1`)
  count = 0
  calls = 0
  uuids = new Map()
  identities = new Map()
  hits = new Set()
  infected = new Set()
  operands = new Map()
  outcomes = new Map()
  verdicts = new Map()
  testStarted = performance.now()
  histories = 0
  siteHistories = new Map()
  route = undefined
  workBound = undefined
  clocked = nativeClocked
  inTest = true
  childOwner = `${process.pid}:${threadId}:${childLog}:${++childExecutions}`
  process.env.ORACLE_GAPS_CHILD_TEST = childOwner
}
beforeEach(beginTest)

// Tests whose observations varied between the two unmutated runs: their
// verdicts judge nothing, so they never stop a run.
const ignored = new Set(state.ignore ?? [])
// A test's row, written once the test has finished (registered in the
// first `beforeEach`).
function finishTest(context) {
  try {
    foldChildren()
  } finally {
    inTest = false
    childOwner = undefined
    delete process.env.ORACLE_GAPS_CHILD_TEST
  }
  if (
    state.stopOnKill &&
    !ignored.has(testKey(context.task)) &&
    (context.task.result?.state === `fail` ||
      (context.task.result?.errors?.length ?? 0) > 0) &&
    [...verdicts.values()].some(
      (v) =>
        v.law !== `reach agreement` && reproducibleRoutes.has(v.route ?? route),
    )
  ) {
    stopped = true
    if (unit) killed.add(unit.mutant)
  }
  if (!state.capture) return
  appendFileSync(
    state.capture,
    `${JSON.stringify({
      key: testKey(context.task),
      hash: digest.digest(`hex`),
      count,
      observed: observations > 0 ? observed.digest(`hex`) : undefined,
      hits: [...hits],
      calls,
      infected: [...infected],
      operands: [...operands],
      ...(clocked || ioDone.value ? { clocked: true } : {}),
      outcomes: [...outcomes],
      verdicts: [...verdicts.values()],
      route,
      work: workBound,
      ms: Math.round(performance.now() - testStarted),
      // The test's own result, so a batch cut short by a hang still has the
      // results of the copies that finished.
      state: context.task.result?.state,
      message: (context.task.result?.errors ?? [])
        .map((error) =>
          error?.cause?.message
            ? `${error.cause.name ?? ``}: ${error.cause.message}`
            : `${error?.name ?? ``}: ${error?.message ?? ``}`,
        )
        .join(`\n`)
        .slice(0, 2000),
      ...(process.env.ORACLE_GAPS_PROFILE
        ? { histories, siteHistories: [...siteHistories] }
        : {}),
    })}\n`,
  )
  hits = new Set()
  infected = new Set()
  operands = new Map()
}

const thisFile = globalThis.__vitest_worker__?.filepath

// I/O and idleness (maintainer decision, 2026-11-07; state only, 2026-11-15;
// only the test's I/O, 2026-11-15). A test's I/O is a handle or request that
// the test's or production's code started, never one the runner made for
// itself (its channel, stdio, a write that forwards the test's console
// output); a test that had some active is clocked (its count could follow
// the time). A copy given `idleMs` (every mutant copy, per copy, v21.2 R51) is
// idle, by state alone, when none of its test's timers is due within its
// horizon and none of its test's I/O is active (C, timers by ownership,
// 2026-11-16): a timer the
// runner keeps (Vitest's task-update or test-limit timer) never counts, and
// one the test made counts by any path (the globals, `node:timers`,
// `node:timers/promises`), ref'd or not. A
// busy synchronous or microtask loop blocks this sampler, so it cannot look
// idle; it ends by its call budget or the backstop. After `idleMs` of that
// state it writes an idle row, and the batch's watchdog cuts it off as no
// progress.
//
// Who started each timer, handle and request is recorded once per worker, when Node
// makes it: the test, when the test's or production's code is on the stack
// then (`namesTest`), or when the resource that triggered it is the test's.
// Node triggers a write by the stream it writes to, so the runner's write on
// its own channel is the runner's even when a test's console.log led to it.
// The stack is read only when the sampler meets the resource, or when the
// resource triggers another. Promises are not recorded.
// Each live timer and immediate, with its record.
const liveTimers = (globalThis.__oracleGapsTimers ??= new Map())
// Whether an I/O handle or request of the running test's ran its callback
// (a read completed, data arrived) since the test began: by state, so a
// short read that no sample sees still counts (C, 2026-11-17).
const ioDone = (globalThis.__oracleGapsIoDone ??= { value: false })
const startedBy = (globalThis.__oracleGapsStartedBy ??= (() => {
  const records = new WeakMap()
  const live = new Map()
  createHook({
    init(id, type, trigger, resource) {
      if (type === `PROMISE`) return
      const parent = live.get(trigger)
      const record = {}
      if (parent !== undefined && owned(parent)) record.test = true
      else {
        const limit = Error.stackTraceLimit
        Error.stackTraceLimit = 50
        Error.captureStackTrace(record)
        Error.stackTraceLimit = limit
      }
      live.set(id, record)
      records.set(resource, record)
      if (type === `Timeout` || type === `Immediate`)
        liveTimers.set(id, [resource, record])
      else record.io = true
    },
    before(id) {
      const record = live.get(id)
      if (record?.io && !ioDone.value && owned(record)) ioDone.value = true
    },
    destroy(id) {
      live.delete(id)
      liveTimers.delete(id)
    },
    trackPromises: false,
  }).enable()
  return records
})())
function owned(record) {
  return (record.test ??= namesTest(record.stack))
}
// Node lists a handle by its owner (a socket, a child process), and records
// the handle itself.
const testsIo = () =>
  [...process._getActiveRequests(), ...process._getActiveHandles()].some(
    (resource) => {
      const record = startedBy.get(resource) ?? startedBy.get(resource?._handle)
      return record !== undefined && owned(record)
    },
  )
// Whether a timer of the test's is due within `horizon` ms of `now`, both in
// the timers' own clock: an immediate is due at once, and a timer at its
// start plus its delay (its next run, for an interval).
const testsTimerDue = (now, horizon) =>
  [...liveTimers.values()].some(
    ([timer, record]) =>
      owned(record) &&
      (timer._idleStart === undefined ||
        timer._idleStart + timer._idleTimeout - now <= horizon),
  )
// Test-only hooks for the CLI's own oracle, not for users. With
// ORACLE_GAPS_TEST_SAMPLES (a directory), the sampler raises a count in
// `<pid>-<threadId>` there each time it judges a running test (raiseCount: the
// file's size), so a witness can hold its own I/O open for a count of samples
// rather than for a time. The count only rises; a witness waits for it to
// rise by its own number from where it first read it.
// With ORACLE_GAPS_TEST_RUNNER_WRITE (a directory), the runner itself holds
// one write pending through each test, on a local pipe whose reader never
// reads, as a write that forwards output can stay pending on win32; a copy
// that goes idle while it is pending marks the directory. With
// ORACLE_GAPS_TEST_RUNNER_TIMER (a directory), the runner itself keeps one
// 100 ms interval through each test, made through the global setInterval as
// Vitest's task-update timer is; a copy that goes idle while it runs marks the
// directory.
const samplesAt = process.env.ORACLE_GAPS_TEST_SAMPLES
const runnerWrites = process.env.ORACLE_GAPS_TEST_RUNNER_WRITE
const runnerTimers = process.env.ORACLE_GAPS_TEST_RUNNER_TIMER
let held
let heldTimer
if (state.capture) {
  let testing = false
  let since
  let reported = false
  beforeEach(() => {
    if (continuing) return
    testing = true
    since = undefined
    ioDone.value = false
  })
  beforeEach((context) => {
    if (continuing) return
    context.onTestFinished(() => {
      testing = false
    })
  })
  if (runnerWrites)
    beforeEach(async (context) => {
      if (continuing) return
      const name = `oracle-gaps-${process.pid}-${threadId}-${(globalThis.__oracleGapsHolds = (globalThis.__oracleGapsHolds ?? 0) + 1)}`
      const server = createServer({ pauseOnConnect: true }).listen(
        process.platform === `win32`
          ? `\\\\.\\pipe\\${name}`
          : join(tmpdir(), `${name}.sock`),
      )
      await once(server, `listening`)
      const accepted = once(server, `connection`)
      const client = connect(server.address())
      await once(client, `connect`)
      const [peer] = await accepted
      client.write(Buffer.alloc(1 << 22))
      held = client
      context.onTestFinished(() => {
        held = undefined
        client.destroy()
        peer.destroy()
        server.close()
      })
    })
  if (runnerTimers)
    beforeEach((context) => {
      if (continuing) return
      const timer = setInterval(() => {}, 100)
      heldTimer = timer
      context.onTestFinished(() => {
        heldTimer = undefined
        clearInterval(timer)
      })
    })
  realInterval(function () {
    const now = realNow()
    if (!testing || reported) return
    // A raise, not a rewrite, because the test's pipe child reads this count
    // meanwhile (#311).
    if (samplesAt) raiseCount(join(samplesAt, `${process.pid}-${threadId}`))
    const io = testsIo()
    // A timer due after the copy's full time limit cannot end its wait in
    // time, so it does not keep the copy busy: a test waiting on it would be
    // a timeout at the limit anyway (a collection's five-minute GC timer).
    // The timers' clock now is this interval's own due time.
    if (
      io ||
      testsTimerDue(
        this._idleStart + this._idleTimeout,
        state.idleHorizonMs ?? Infinity,
      )
    ) {
      since = undefined
      return
    }
    since ??= now
    if (!state.idleMs || now - since < state.idleMs) return
    reported = true
    if (held?.writableLength)
      writeWhole(join(runnerWrites, `idle-${process.pid}-${threadId}`), ``)
    if (heldTimer)
      writeWhole(join(runnerTimers, `idle-${process.pid}-${threadId}`), ``)
    appendFileSync(
      state.capture,
      `${JSON.stringify({ file: thisFile, idle: true, ...cutTest() })}\n`,
    )
  }, 50).unref()
}
afterAll(() => {
  if (!state.capture) return
  if (currentFile)
    appendFileSync(
      state.capture,
      `${JSON.stringify({ key: `${currentFile} > (background)`, background: true, hits: [...background], infected: [...backgroundInfected], outcomes: [...backgroundOutcomes] })}\n`,
    )
  // A batch's watchdog reads this row to know that the copy finished; a
  // skipped copy says so, and its run is no evidence. It also lists the
  // files of the modules the copy evaluated, which include a module that
  // only a mutated branch imports at run time: the daemon stores the run
  // under them (check.mjs).
  const evaluated = globalThis.__vitest_worker__?.evaluatedModules
  // The map keeps every module the worker evaluated, and the copy's module
  // reset only marks them unevaluated, so the copy's own are those marked.
  const loaded = [...(evaluated?.idToModuleMap ?? [])]
    .filter(([, node]) => node.evaluated)
    .map(([id]) => id.split(`?`)[0])
    .filter((path) => isAbsolute(path))
  // The hash of each file the copy read, from its first read, under its own
  // key (`fs:<path>`): a test's read of a file is another input than the
  // module that its context serves from that file, which can differ from
  // the file's text (fourth review of #55, F-A2). A variable it read has no
  // hash here (`env:<name>`, null).
  // The child processes' reads after the copy's last own read or write.
  foldChildren()
  const readAt = Object.fromEntries(globalThis.__oracleGapsReads)
  // The files the copy or its process tree wrote or copied (`own`): the run's
  // own output, which no input of the run is (check.mjs, settleIn).
  const own = [...wrote]
    .filter((key) => key.startsWith(`fs:`))
    .map((key) => key.slice(`fs:`.length))
  // A child process that lost a line of its log (child-writes.mjs) left the
  // marker, so the run's reads are not all here (CR-19).
  const childLost =
    nativeUncacheable || checkedIn < launches || existsSync(`${childLog}.lost`)
  appendClosingRow(
    `${JSON.stringify({ file: thisFile, closed: true, at: realNow(), loaded, readAt, own, childLost, ...(skippedCopy ? { skipped: true } : {}) })}\n`,
  )
})
