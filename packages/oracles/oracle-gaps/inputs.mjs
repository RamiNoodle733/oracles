// What a run reads, as the daemon keys it. Every read is a daemon input
// (maintainer decision, 2026-11-16, "All of them"): a file read through fs
// on any path, node_modules included, an environment variable, and what
// the config's own plugins read. So when one changes between two checks,
// the next check through the daemon reports what a cold run reports (the
// CLI oracle's law 9).
//
// An input's key is `fs:<path>` for a file, hashed by its text (or as
// `not a file`, or `missing`), `dir:<path>` for a directory's listing,
// hashed by its entries' names and kinds, or `dirs:<path>` for a recursive
// one, `stat:<path>` for a test of whether a path exists and what it is,
// hashed by that, `statx:<path>` for a path's metadata (a file's size, mode
// and text, a directory's kind alone; never its times), `env:<name>`
// for a variable, hashed by its value, or `env:*` for the
// set of names, which code reads when it lists the environment. The harness (capture-setup.mjs) watches a test's reads in
// its worker, and the session (check.mjs) watches what the config and its
// plugins read in the CLI's process. Both files are copied beside the
// harness with this one.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { posix } from './paths.mjs'

// The calls that read a file (a stream's too, by the whole file). Each is
// taken once per process, before a wrapper replaces it, so hashing a file is
// not itself a read.
const reads = [
  [fs, [`readFileSync`, `readFile`, `createReadStream`]],
  [fs.promises, [`readFile`]],
]
// The calls that test whether a file exists and what it is: an input by its
// existence and kind (G42's stat family), not by its text, so that Vite's
// resolution, which stats each module it imports, does not make every
// module's text an input of every run. `existsSync` tells nothing more.
const stats = [[fs, [`existsSync`]]]
// The calls that read a path's metadata: a stat's size changes with the
// text, so the result is an input by the file's size, mode, and text
// (`statx:`), not by kind alone (133-1). The callback form of `stat` is one
// too (133-6).
const metadata = [
  [fs, [`statSync`, `stat`]],
  [fs.promises, [`stat`]],
]
// The calls that list a directory.
const listings = [
  [fs, [`readdirSync`, `readdir`, `opendirSync`, `opendir`]],
  [fs.promises, [`readdir`, `opendir`]],
]
// The calls that write a file's text. A file that a reader wrote before it
// reads it holds the reader's own output, which follows from the reader's
// other inputs, so that read is no input: a test's temporary file, or the
// config that Vite bundles into a temporary file and then imports.
const writes = [
  [fs, [`writeFileSync`, `writeFile`, `appendFileSync`, `appendFile`]],
  [fs.promises, [`writeFile`, `appendFile`]],
]
// The calls that copy a file or a tree from their first path to their second.
// The source is read, and the destination is the tree's own output once the
// copy succeeds, as a write's is (`copied`, below). A test that copies a
// fixture into a directory it makes, then has its child read it, is no input.
const copies = [
  [fs, [`copyFileSync`, `cpSync`]],
  [fs.promises, [`copyFile`, `cp`]],
]
// The calls that make a directory: its path (mkdir) or the one it returns
// (mkdtemp) is the run's own output from the call's success, so a read of it
// after that is no input (a test's temporary directory, removed at the end).
const makes = [
  [fs, [`mkdirSync`, `mkdtempSync`]],
  [fs.promises, [`mkdir`, `mkdtemp`]],
]
const original = (globalThis.__oracleGapsOriginalFs ??= {
  readFileSync: fs.readFileSync,
  statSync: fs.statSync,
  readdirSync: fs.readdirSync,
  realpathSync: fs.realpathSync.native,
})
const sha1 = (data) => createHash(`sha1`).update(data).digest(`hex`)

/**
 * The SHA-1 of a file's bytes, read in chunks: a whole-file read fails for a
 * regular file past about 2 GiB (ERR_FS_FILE_TOO_LARGE), and such a file's
 * edits must still be seen (CR-10). Equal to `sha1(readFileSync(path))` for
 * any file that a whole read can take.
 */
export function fileSha1(path) {
  const hash = createHash(`sha1`)
  const fd = fs.openSync(path, `r`)
  try {
    const chunk = Buffer.allocUnsafe(1 << 20)
    for (;;) {
      const count = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (count === 0) break
      hash.update(chunk.subarray(0, count))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest(`hex`)
}

/**
 * A file's input hash now, never from a cache: the hash of its text, or
 * `not a file` (a test can stat a directory, whose input is that a
 * directory is there), or `missing`.
 */
export function fileHash(path) {
  try {
    return original.statSync(path).isFile() ? fileSha1(path) : `not a file`
  } catch {
    return `missing`
  }
}

// The directory that holds an entry of a listing: `parentPath` where Node has
// it (20.12 and later, 21.4 and later), else `path`, which Node 20.1 to 20.11
// gave as the parent (CR-11), else the listing's root.
const parentOf = (entry, root) => entry.parentPath ?? entry.path ?? root

/**
 * A directory's input hash now: that of its entries' names and kinds, every
 * level's for a recursive listing, or `not a directory`, or `missing`.
 */
function listingHash(path, recursive) {
  try {
    return sha1(
      original
        .readdirSync(path, { withFileTypes: true, recursive })
        // The runner's own entries (its session directory) are no input.
        .filter(
          (entry) =>
            !isRunnerFile(`${posix(parentOf(entry, path))}/${entry.name}/`),
        )
        .map(
          (entry) =>
            `${posix(parentOf(entry, path))}/${entry.name}\0${entry.isDirectory() ? `d` : entry.isSymbolicLink() ? `l` : `f`}`,
        )
        .sort()
        .join(`\0`),
    )
  } catch (error) {
    return error?.code === `ENOTDIR` ? `not a directory` : `missing`
  }
}

/** A file's or a directory's input hash now, by its key. */
export const inputHash = (key) =>
  key.startsWith(`fs:`)
    ? fileHash(key.slice(3))
    : key.startsWith(`stat:`)
      ? kindOf(key.slice(5))
      : key.startsWith(`statx:`)
        ? metadataHash(key.slice(6))
        : key.startsWith(`dirs:`)
          ? listingHash(key.slice(5), true)
          : listingHash(key.slice(4), false)

/** A path's existence and kind now. */
function kindOf(path) {
  try {
    const stat = original.statSync(path)
    return stat.isFile() ? `file` : stat.isDirectory() ? `directory` : `other`
  } catch {
    return `missing`
  }
}

/**
 * A path's metadata now, as a stat input judges it: a file by its size, its
 * mode, and its text, never by its times or its identity (inode). Times and
 * identity are only a fast check of a change, and not a reliable one: a
 * checkout, a branch switch, or `touch` gives a file new times, and often a
 * new inode, with the same text, and `cp -p` keeps the times of a new text.
 * So the text decides (maintainer decision, 2026-12-08; 133-1 asked that an
 * edit which keeps the size, or a hand edit which keeps the time, is still a
 * change, and the text hash sees both). A test whose result depends on a
 * file's times themselves is not seen: a limit. `contentOf` hashes the text;
 * the CLI passes its per-check memo (check.mjs, fileHashes), whose fast check
 * is the size and modification time. A directory's is its kind alone: its
 * times move with every entry the runner itself writes beside the tests, and
 * its entries are an input where a test lists them.
 */
export function metadataHash(path, contentOf = fileSha1) {
  try {
    const stat = original.statSync(path)
    if (stat.isDirectory()) return `directory`
    if (!stat.isFile()) return `other`
    let text
    try {
      text = contentOf(path)
    } catch {
      // Unreadable (no permission), or removed since the stat.
      text = `unreadable`
    }
    // The CLI's memo names a failed read instead of throwing it, so its
    // names mean the same here: the session's hash is the one the worker
    // recorded (review of #399).
    if (text === `missing` || text === `not a file`) text = `unreadable`
    return sha1([stat.size, stat.mode, `file`, text].join(`\0`))
  } catch {
    return `missing`
  }
}

/** A variable's input hash under `env`, or for `*`, that of its names. */
export const envHash = (
  name,
  env = globalThis.__oracleGapsEnv ?? process.env,
) =>
  sha1(
    name === `*`
      ? Object.keys(env).sort().join(`\0`)
      : `${env[name] === undefined ? `unset` : `=${env[name]}`}`,
  )

// A path as it was given, made absolute against the working directory but
// with its `..` components kept (CR-22).
const spelledAbsolute = (path) =>
  isAbsolute(path) ? path : `${process.cwd()}/${path}`

// The runner's own files: a session directory (`.oracle-gaps-<pid>/`, which
// holds this file) and the copies of test files
// (`.oracle-gaps-<pid>-<n>-<name>`). A user's path that only contains
// `.oracle-gaps` is an input like any other.
// The mid-run test marker (`.oracle-gaps-midrun.txt`, one per package) is
// the test harness's own file, so it is runner-owned too.
// The runner's own files, which no test reads as an input: its copies, the
// marker of a mid-run check, and Vitest's results caches (`.vite/vitest` and
// `.vitest-cache`, rewritten by every run of Vitest with the run's timings, so
// no run finds the same text; a nested run of Vitest writes them too).
export const isRunnerFile = (path) =>
  /\/\.oracle-gaps-\d+[-/]/.test(path) ||
  path.endsWith(`/.oracle-gaps-midrun.txt`) ||
  /\/node_modules\/\.vite\/vitest\//.test(path) ||
  /\/node_modules\/\.vitest-cache\/_metadata\.json$/.test(path)

/**
 * A wrapper keeps every own property of the function it wraps (its name
 * and length, which code that dispatches on arity reads, or
 * `util.promisify.custom`), so a test that passes alone passes under the
 * capture (law 3; review of #55).
 */
export function keepProperties(from, to) {
  for (const key of Reflect.ownKeys(from))
    if (key !== `prototype`)
      Object.defineProperty(to, key, Object.getOwnPropertyDescriptor(from, key))
  return to
}

/**
 * Watches this process's reads from now on: each read calls `record(key)`
 * with the input's key, and each write of a file or a variable
 * `record(key, true)`, the
 * `record` of the latest call. The wrappers are
 * installed once per process. A file's path is the path rule's (paths.mjs),
 * and the runner's own files are left out. An ES module's
 * `import { readFileSync } from 'node:fs'` reads the wrappers too.
 */
export function watchReads(record) {
  globalThis.__oracleGapsRecord = record
  if (globalThis.__oracleGapsWatching) return
  globalThis.__oracleGapsWatching = true
  record = (key, write) => globalThis.__oracleGapsRecord(key, write)
  // Records what a call reads before it runs, and returns the mark that
  // records what a write makes the tree's own once the write has succeeded
  // (undefined for a call that writes nothing). A failed write marks nothing
  // (CR-12), so a read after it is an input.
  const watched = (target, kind, args, name) => {
    const write = kind === `write`
    // A listing's options come first, a write's after its data.
    const options = kind === `list` ? args[0] : args[1]
    // A write that keeps the bytes it does not overwrite reads them first:
    // an append (a call named `append...`, or the flag `a`), and a
    // read-write open without truncation (the flag `r+`, CR-21; a numeric
    // flag without O_TRUNC, such as fs.constants.O_RDWR, CR-21). Its read is
    // an input unless the copy wrote the file first (133-3), so it records
    // `append` (a read) before the call, and `true` (the write) after it.
    const flag =
      typeof options === `object` && options !== null
        ? (options.flag ?? `w`)
        : `w`
    const keeps =
      write &&
      (/append/i.test(name) ||
        (typeof flag === `number`
          ? (flag & fs.constants.O_TRUNC) === 0
          : /^[ar]/.test(String(flag))))
    let path
    try {
      // A path keeps the spelling it was given: the kernel resolves `..`
      // after a symbolic link, which `resolve` would collapse first (CR-22).
      if (target instanceof URL) path = fileURLToPath(target)
      else if (typeof target === `string`) path = spelledAbsolute(target)
      else if (Buffer.isBuffer(target))
        path = spelledAbsolute(target.toString())
    } catch {
      return undefined
    }
    if (path === undefined || isRunnerFile(posix(path))) return undefined
    const prefix =
      kind === `stat`
        ? `stat`
        : kind === `statx`
          ? `statx`
          : kind !== `list`
            ? `fs`
            : options?.recursive
              ? `dirs`
              : `dir`
    const keys = [`${prefix}:${posix(path)}`]
    // A written file is also known by its directory's real path, which a
    // later read through a link, or an import by its real URL, names.
    if (write)
      try {
        keys.push(
          `fs:${posix(join(original.realpathSync(dirname(path)), basename(path)))}`,
        )
      } catch {
        // No directory to write in: the write fails as it would.
      }
    if (!write) {
      for (const key of keys) record(key, false)
      return undefined
    }
    if (keeps) for (const key of keys) record(key, `append`)
    return () => {
      for (const key of keys) record(key, true)
    }
  }
  // A copy reads its source (the first path) and writes its destination (the
  // second), which is marked once the copy has succeeded.
  const copied = (source, destination, name) => {
    watched(source, `read`, [], name)
    return watched(destination, `write`, [], name)
  }
  for (const [calls, kind] of [
    [reads, `read`],
    [stats, `stat`],
    [metadata, `statx`],
    [listings, `list`],
    [writes, `write`],
    [copies, `copy`],
  ])
    for (const [owner, names] of calls)
      for (const name of names) {
        const call = owner[name]
        owner[name] = keepProperties(call, function (target, ...rest) {
          const mark =
            kind === `copy`
              ? copied(target, rest[0], name)
              : watched(target, kind, rest, name)
          if (mark === undefined) return call.call(this, target, ...rest)
          // The mark follows the write's success: a callback without an
          // error, a promise's resolution, or the sync return.
          if (typeof rest.at(-1) === `function`) {
            const done = rest.pop()
            rest.push(function (error, ...values) {
              if (!error) mark()
              return done.call(this, error, ...values)
            })
            return call.call(this, target, ...rest)
          }
          const result = call.call(this, target, ...rest)
          if (result && typeof result.then === `function`)
            return result.then((value) => {
              mark()
              return value
            })
          mark()
          return result
        })
      }
  for (const [owner, names] of makes)
    for (const name of names) {
      const call = owner[name]
      const returned = name.startsWith(`mkdtemp`)
      const made = (path) => {
        if (path === undefined) return
        const mark = watched(path, `write`, [], name)
        if (mark !== undefined) mark()
      }
      // A recursive mkdir returns the first directory it made: it made each
      // directory from that one to its target, so each is the run's own
      // (decision by Kyle Mathews, 2026-12-17: the store keeps such runs).
      const madeAll = (target, value) => {
        if (returned) return made(value)
        if (typeof value === `string` && typeof target === `string`) {
          const first = resolve(value)
          const within = (path) =>
            path === first || path.startsWith(`${first}${sep}`)
          for (let at = resolve(target); within(at); at = dirname(at)) made(at)
          return
        }
        made(target)
      }
      owner[name] = keepProperties(call, function (target, ...rest) {
        const result = call.call(this, target, ...rest)
        if (result && typeof result.then === `function`)
          return result.then((value) => {
            madeAll(target, value)
            return value
          })
        madeAll(target, result)
        return result
      })
    }
  syncBuiltinESMExports()
  // A variable read by name, a test of whether it is set, and a listing of
  // the names, which reads the set of names.
  // The environment itself, which hashing reads without being watched.
  globalThis.__oracleGapsEnv = process.env
  process.env = new Proxy(process.env, {
    get(env, name) {
      if (typeof name === `string`) record(`env:${name}`)
      return Reflect.get(env, name)
    },
    has(env, name) {
      if (typeof name === `string`) record(`env:${name}`)
      return Reflect.has(env, name)
    },
    ownKeys(env) {
      record(`env:*`)
      return Reflect.ownKeys(env)
    },
    // A write goes to the environment itself, which keeps its own rules
    // (a value is a string). A variable the reader set is its own output.
    set(env, name, value) {
      if (typeof name === `string`) record(`env:${name}`, true)
      return Reflect.set(env, name, value)
    },
  })
}

// The code of an eval worker with the preload first (CR-24). The preload goes
// after the directive prologue (every leading string-literal statement, such
// as `'use strict'`, and `'custom'` before it), which must stay the first
// statements of the code, or the worker's strictness changes.
const preloadedCode = (code, preload) => {
  // Leading space and comments, then string-literal statements, each ended by
  // `;` or a line end (so `'use strict'.length` is not a directive).
  const prologue =
    /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:(['"])(?:[^'"\\\n]|\\.)*\1(?:[ \t]*;|[ \t]*(?=\n))\s*)*/.exec(
      code,
    )[0]
  return `${prologue};require(${JSON.stringify(preload)});\n${code.slice(prologue.length)}`
}

/**
 * Gives every Worker that this realm starts the child-writes preload, so a
 * worker's reads and writes reach the log of its process tree (#143). A
 * worker takes the `--import` in its execArgv, and an eval worker ignores it,
 * so its code first requires the preload (`preloadedCode`). A worker whose
 * `env` is an object gets the log's name too. Applied in the test's realm by
 * capture-setup.mjs, and in every preloaded process by child-writes.mjs, so a
 * worker started from a worker is covered at any depth (CR-25).
 */
export function patchWorkerThreads(preload) {
  if (globalThis.__oracleGapsWorkerPatch) return
  globalThis.__oracleGapsWorkerPatch = true
  const threads = createRequire(import.meta.url)(`node:worker_threads`)
  const Base = threads.Worker
  const runnerKeys = [
    `ORACLE_GAPS_CHILD_WRITES`,
    `ORACLE_GAPS_CHILD_SCHEMATA`,
    `ORACLE_GAPS_CHILD_MUTANT`,
    `ORACLE_GAPS_CHILD_TEST`,
    `ORACLE_GAPS_CHILD_PROBES`,
    `ORACLE_GAPS_CHILD_BUDGET`,
  ]
  const runnerEnv = (env, snapshot, ownOnly = false) => {
    // Subprocesses consume enumerable own and inherited environment keys. A null
    // prototype also keeps a key named __proto__ as ordinary environment data.
    const result = Object.create(null)
    if (ownOnly) {
      for (const [key, value] of Object.entries(env)) result[key] = value
    } else {
      for (const key in env) result[key] = env[key]
    }
    for (const key of runnerKeys) delete result[key]
    return Object.assign(result, snapshot)
  }
  // A SHARE_ENV worker's user environment stays live, but processes it
  // launches still belong to its immutable runner context. Overlay only the
  // runner keys at each Node launch boundary; never mutate process.env.
  const inheritedContext =
    !threads.isMainThread &&
    threads.getEnvironmentData(`@tanstack/oracles:runner-context`)
  if (
    (inheritedContext || globalThis.__oracleGapsLocalContext) &&
    !globalThis.__oracleGapsProcessPatch
  ) {
    globalThis.__oracleGapsProcessPatch = true
    const children = createRequire(import.meta.url)(`node:child_process`)
    for (const name of [
      `spawn`,
      `spawnSync`,
      `exec`,
      `execSync`,
      `execFile`,
      `execFileSync`,
      `fork`,
    ]) {
      const launch = children[name]
      const withContext = (args) => {
        const withArgs = name !== `exec` && name !== `execSync`
        const index =
          withArgs &&
          (Array.isArray(args[1]) || args[1] === undefined || args[1] === null)
            ? 2
            : 1
        const options = args[index]
        const shell = name === `exec` || name === `execSync`
        const callback =
          (name === `exec` || name === `execFile`) &&
          typeof options === `function`
        // Node accepts null options for execFile/fork, but spawn rejects
        // them. Invalid values must reach Node unchanged for its validation.
        if (
          !shell &&
          !callback &&
          options !== undefined &&
          !(options === null && name !== `spawn` && name !== `spawnSync`) &&
          !(
            options !== null &&
            typeof options === `object` &&
            !Array.isArray(options)
          )
        )
          return args
        const snapshot =
          globalThis.__oracleGapsLocalContext?.() ?? inheritedContext
        const next = {
          ...(options ?? {}),
          env: runnerEnv(options?.env || process.env, snapshot),
        }
        if (callback) args.splice(index, 0, next)
        else args[index] = next
        return args
      }
      const wrapped = function (...args) {
        return Reflect.apply(launch, this, withContext(args))
      }
      const descriptors = Object.getOwnPropertyDescriptors(launch)
      delete descriptors.prototype
      // Node's custom promisifier closes over the original launch function;
      // copying it unchanged would bypass the runner-context overlay.
      const custom = Symbol.for(`nodejs.util.promisify.custom`)
      if (typeof launch[custom] === `function`) {
        descriptors[custom] = {
          ...descriptors[custom],
          value: function (...args) {
            return Reflect.apply(launch[custom], this, withContext(args))
          },
        }
      }
      Object.defineProperties(wrapped, descriptors)
      children[name] = wrapped
    }
    syncBuiltinESMExports()
  }
  const href = pathToFileURL(preload).href
  class Watched extends Base {
    constructor(file, options = {}) {
      globalThis.__oracleGapsNativeClock?.()
      const contextKey = `@tanstack/oracles:runner-context`
      const inherited = threads.isMainThread
        ? undefined
        : threads.getEnvironmentData(contextKey)
      const snapshot =
        globalThis.__oracleGapsLocalContext?.() ??
        inherited ??
        Object.fromEntries(
          runnerKeys.flatMap((key) =>
            process.env[key] === undefined ? [] : [[key, process.env[key]]],
          ),
        )
      const previous = threads.getEnvironmentData(contextKey)
      // Worker uses own enumerable keys; subprocesses retain inherited ones.
      const env =
        options.env && typeof options.env === `object`
          ? runnerEnv(options.env, snapshot, true)
          : options.env
      threads.setEnvironmentData(contextKey, snapshot)
      try {
        super(
          options.eval && typeof file === `string`
            ? preloadedCode(file, preload)
            : file,
          {
            ...options,
            env,
            execArgv: [
              ...(options.execArgv ?? process.execArgv),
              `--import`,
              href,
            ],
          },
        )
      } finally {
        threads.setEnvironmentData(contextKey, previous)
      }
    }
  }
  threads.Worker = Watched
  syncBuiltinESMExports()
}
