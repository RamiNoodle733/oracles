// What a test's own child processes read and write, at any depth. The harness
// (capture-setup.mjs) preloads this file into every Node process that a test
// starts (`--import` in NODE_OPTIONS, which each child passes on to its own
// children) and names a log per copy (ORACLE_GAPS_CHILD_WRITES). Each line is
// a JSON array, written as the process makes the call:
//   ["R", key, hash]  a read of the input `key`, hashed now, before the read;
//   ["W", key]        a write of the file `key`, which makes it the tree's own
//                     output, so a later read of it is no input.
// An append reads the text it adds to, then writes (`R` and then `W`), so the
// text is an input and the file is still the tree's output after the write.
// The copy folds the log in order (capture-setup.mjs, foldChildren): a read
// the tree had not written is an input of the test, whichever process made
// it (maintainer decisions "Own writes aren't inputs", 2026-11-17, "Optimize
// #133 before merging", 2026-11-19; review of #133, F-2). An environment
// variable is the CLI's to watch: the whole environment restarts the daemon.
// The log is written through a file descriptor, which no wrapper watches.
import './child-schemata.cjs'
import nativeRuntime from './native-runtime.cjs'
import { openSync, writeFileSync, writeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { inputHash, patchWorkerThreads, watchReads } from './inputs.mjs'

const log = nativeRuntime.environmentFor().ORACLE_GAPS_CHILD_WRITES
if (log) {
  // The log is telemetry: a failed write (a full disk, a log that cannot be
  // opened) must not change the child's own result (CR-19). The child then
  // goes on unlogged, and leaves `<log>.lost`, which the copy reads, so the
  // run that it belongs to is not stored as complete.
  let fd
  let lost = false
  const lose = () => {
    lost = true
    try {
      writeFileSync(`${log}.lost`, ``)
    } catch {
      // The marker cannot be written either; nothing more to do.
    }
  }
  try {
    fd = openSync(log, `a`)
  } catch {
    lose()
  }
  const put = (line) => {
    if (lost) return
    try {
      writeSync(fd, `${JSON.stringify(line)}\n`)
    } catch {
      lose()
    }
  }
  // This process checks in with the copy that launched it (`S`, with the
  // copy's token), so the copy knows that each process it started logs its
  // reads; a process that dropped this preload never checks in, and its copy
  // is not stored. Its own children check in with no token: the copy counts
  // only the launches it made (decision by Kyle Mathews, 2026-12-17, the
  // store must keep native runs).
  put([`S`, nativeRuntime.environmentFor().ORACLE_GAPS_LAUNCH ?? null])
  delete process.env.ORACLE_GAPS_LAUNCH
  watchReads((key, write) => {
    if (key.startsWith(`env:`)) return
    if (write !== true) put([`R`, key, inputHash(key)])
    // A write is logged once it has succeeded (inputs.mjs), so a failed one
    // makes nothing the tree's own (CR-12).
    if (write === true) put([`W`, key])
  })
  // A worker started by this process, or by a worker, gets the preload too
  // (CR-25).
  patchWorkerThreads(fileURLToPath(import.meta.url))
}
