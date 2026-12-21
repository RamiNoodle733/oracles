// One gap check over a package, cold or through the daemon (index.mjs,
// daemon.mjs).
//
// With `--diff-base <rev>`, the mutant phase judges only the mutants on lines
// changed since `<rev>` (law 16 of the end-to-end oracle, which states the
// rule); the run is partial, and says so (report.mjs `diffNote`).
//
// The evidence of a check is a set of units. A unit is one Vitest run of one
// test file under one mutant spec: an unmutated pass, an operator mutant, or
// an authored patch. Its result is plain data, the outcomes of its tests,
// their errors, its capture rows, and the modules it imported, so the
// classification (`outcomeOf` and the mutant loop) is a pure function of the
// units, the ownership, and the options. A cold run computes every unit. The
// daemon keeps each unit in its evidence store with the hash of every module
// the run imported, as Vitest reports them, and of what was served for each
// instrumented or patched source, and of every other read the run made: a
// file its tests read through `fs` on any path, a variable they read, and
// what the config and its plugins read in this process (inputs.mjs; every
// read is a daemon input, maintainer decision, 2026-11-16). A stored unit is
// reused only while every one of those hashes is unchanged. So a check
// through the daemon reports what a cold run reports (the CLI oracle's law
// 9). Not covered: a read through another fs API than those inputs.mjs
// watches, a read from a child process that a test starts with an environment
// that drops NODE_OPTIONS (#143), and a new file that changes how an unchanged
// import resolves. A worker thread a test starts is covered (capture-setup.mjs).
// Own output (law 9, round 13, accepted 2026-12-02 (maintainer)): a path that
// the run's own process tree wrote, created or copied before the read, is not
// an input, and a directory the run added entries to is not an input; mkdir
// and mkdtemp count as writes (inputs.mjs, capture-setup.mjs, settleIn). A path
// the run read present and then changed, which the tree did not write first, is
// an input that moved, so its run is not stored. Limit, accepted 2026-12-02
// (maintainer): a later run that finds a leftover of an earlier run at such a
// path reuses the stored run, so a test whose outcome depends on that leftover
// is not hermetic, and not covered.
// Vitest's own results cache is the runner's output (inputs.mjs isRunnerFile).
// Node's own reads of the package.json files that a require consults (main,
// type) are covered by a wrapper on Module._resolveFilename in the copy
// (capture-setup.mjs). That is a private Node API, not a documented one: if a
// Node version renames it, capture-setup.mjs throws at setup, so the copy and
// the check fail loudly rather than run unwrapped; if Node changes its
// behaviour so that the wrapper is bypassed, the package.json histories
// (`an edit to the package.json main that a test requires`, and `type`) show it
// as a daemon result that differs from the cold one (law 9, incremental equals
// cold, RED on the unwrapped copy).
//
// A unit's identity also carries the global inputs: this CLI's own files,
// the harness, the Vite config and the files it loads, the package's
// manifest and the lockfile, the Node version, and the options that change a
// run (the seed, the test timeout, and bail).
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  promises,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, isBuiltin, syncBuiltinESMExports } from 'node:module'
import { constants, hostname } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative as relativePath,
} from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyAuthored, loadAuthored } from './authored.mjs'
import { captureLines, createCaptureReader } from './capture-lines.mjs'
import runtimeSources from './runtime-sources.cjs'
const { copyRuntimeSource } = runtimeSources
import {
  authoredKey,
  diffNote,
  gapsOf,
  keyAndSelect,
  renderReport,
  renderStdout,
} from './report.mjs'
import {
  baselineLines,
  blockedLines,
  escapeControls,
  gapLine,
  progressLine,
  streamLine,
  verdictLine,
  testNamesOf,
} from './stream.mjs'
import { cliTypeScript, isRunnerCopy } from './analysis.mjs'
import { codeKey, isCodePath } from './code-key.mjs'
import { analysisThread } from './analysis-thread.mjs'
import { instrument } from './schemata.mjs'
import { Refusal } from './ending.mjs'
import { typecheckOracleFiles } from './typecheck.mjs'
import {
  backstopMs,
  callBudget,
  changesNothing,
  copyLimitMs,
  countedCopies,
  countOnly,
  cutByTime,
  firstPassFiles,
  firstPassOwners,
  judgeSequence,
  judgingFiles,
  lawCut,
  leftOf,
  mostCallsOf,
  sourceOwnersOf,
  spentBy,
  storedFits,
  valueChangesOf,
  workBudget,
} from './plan.mjs'
import { runPacked } from './schedule.mjs'
import {
  baseOf,
  isWithin,
  posix,
  raiseCount,
  writeWhole,
  realPathOf,
  relativeWithin,
  removeSession,
  sessionDirOf,
  specifierOf,
} from './paths.mjs'
import { stateDirOf } from './evidence.mjs'
import {
  envHash,
  fileSha1,
  inputHash,
  metadataHash,
  watchReads,
} from './inputs.mjs'

/**
 * The URL a resolved module is imported from: its real path. Under Node's
 * preserve-symlinks mode (NODE_PRESERVE_SYMLINKS=1, or --preserve-symlinks) a
 * require resolves a package to its link, not its target, and an ESM import of
 * the link does not find the dependencies that sit beside the target (pnpm
 * links each package from node_modules/.pnpm): "Cannot find package
 * '@vitest/utils'". The target is what Node imports by default, so the real
 * path loads the same module in either mode.
 */
export const moduleUrlOf = (resolved) =>
  pathToFileURL(realpathSync.native(resolved)).href
import {
  baselineOf,
  blockedOr,
  blockersOf,
  judgeAuthored,
  judgeMutant,
  judgeOrdinary,
  needsOrdinary,
  outcomeOf,
  passOf,
  reproducibleRoutes,
  targetsOf,
} from './classify.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const sha1 = (text) => createHash(`sha1`).update(text).digest(`hex`)
// How long a copy may sit idle, by state, before it is cut off as no progress
// (capture-setup.mjs). The longest idle stretch measured in correct
// tests was 51 ms (79,180 test runs, 2026-11-07), so this is ten times that.
const IDLE_MS = 500
// The test a spin or no progress ended, from its cut row (capture-setup.mjs),
// with the route it registered, under its original file's key (`map`): the
// built-in law (bounded work or no progress) judges it on that route (M,
// 2026-11-16, "Spin, no progress and the work budget are kills"). The row
// also says whether the test had read the clock by then, which the check's
// count-only rule reads for a spin (`countOnly`).
const cutVerdicts = (row, map = (key) => key) => [
  {
    key: row?.key && map(row.key),
    test: row?.key && map(row.key).split(` > `).slice(1).join(` > `),
    route: row?.route,
    ...(row?.clocked ? { clocked: true } : {}),
  },
]
// The verdicts a copy wrote before it was cut (capture-setup.mjs recordVerdict,
// an `early` row). A cut never erases them: a verdict on a reproducible route
// is a kill (register C 2026-11-24, "A verdict before a cut still kills").
// That holds for any cut, a count's too, but only for a verdict before it: a
// copy's rows after its spin row (a test that caught the budget's throw and
// went on) come after its cut.
function earlyVerdictsOf(capture, belongs = () => true) {
  if (!existsSync(capture)) return []
  const spun = new Set()
  const early = []
  for (const line of captureLines(capture, { partial: true })) {
    if (!line.includes(`"early":true`) && !line.includes(`"spin":true`))
      continue
    const row = JSON.parse(line)
    if (row.spin) spun.add(row.file)
    else if (row.early && !spun.has(row.file) && belongs(row))
      early.push({
        test: row.key.split(` > `).slice(1).join(` > `),
        ...row.verdict,
      })
  }
  return early
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** The host that a session directory names, if it names one. */
function sessionHostOf(dir) {
  try {
    return readFileSync(join(dir, `host`), `utf8`)
  } catch {
    return undefined
  }
}

/**
 * Serves a copy of a test file (runBatch) to Vitest's own read of it. Each
 * copy exists only in memory, and Vitest reads every test file in its main
 * process to find its per-file pragmas (`@vitest-environment`,
 * `@module-tag`; cli-api's `promises.readFile(filepath)`, which gives "" for
 * a file that is not there), so a copy would run in the config's default
 * environment instead of its file's. The wrapper's plugin serves the copy to
 * Vite, by the absolute path that Vitest imports it by: no plugin resolves a
 * copy, since Vite would name a resolved copy from its root, the config's
 * test root, and import it again by that name (issue #101). The read of a
 * copy's path returns its text; any other read is Node's own.
 */
let copiesServed = false
function serveCopies() {
  if (copiesServed) return
  copiesServed = true
  const readFile = promises.readFile
  promises.readFile = function (path, options, ...rest) {
    const text =
      typeof path === `string`
        ? globalThis.__oracleGapsCopies?.get(posix(path))
        : undefined
    if (text === undefined) return readFile.call(this, path, options, ...rest)
    const encoded =
      typeof options === `string` || typeof options?.encoding === `string`
    return Promise.resolve(encoded ? text : Buffer.from(text))
  }
  // The named exports of `node:fs/promises`, which Vitest imports too.
  syncBuiltinESMExports()
}

// This CLI's own code and the framework it reads. They are part of the run
// identity and of every unit's identity.
const ownFiles = [
  `index.mjs`,
  `args.mjs`,
  `check.mjs`,
  `analysis.mjs`,
  `analysis-thread.mjs`,
  `classify.mjs`,
  `schemata.mjs`,
  `native-source.mjs`,
  `owners.mjs`,
  `report.mjs`,
  `stream.mjs`,
  `authored.mjs`,
  `capture-setup.mjs`,
  `capture-lines.mjs`,
  `runtime-sources.cjs`,
  `native-runtime.cjs`,
  `inputs.mjs`,
  `child-writes.mjs`,
  `child-schemata.cjs`,
  `child-schemata-loader.mjs`,
  `mutation-switch.cjs`,
  `paths.mjs`,
  `evidence.mjs`,
  `daemon.mjs`,
  `ending.mjs`,
  `typecheck.mjs`,
  `code-key.mjs`,
  `plan.mjs`,
  `schedule.mjs`,
  `../src/oracle-property.ts`,
].map((file) => join(here, file))

// Temporary profiling: with ORACLE_GAPS_PROFILE set, each phase and each
// run appends one JSON line to <out>/profile.jsonl.
let profileFile
const span = (kind, started, fields = {}) => {
  if (!profileFile) return
  appendFileSync(
    profileFile,
    `${JSON.stringify({ kind, ms: Date.now() - started, at: started, ...fields })}\n`,
  )
}

/** A hash of this CLI's own code and the framework it reads. */
export function codeIdentity() {
  const hash = createHash(`sha1`)
  for (const file of ownFiles)
    hash.update(`${file}\0${existsSync(file) ? readFileSync(file) : ``}\0`)
  return hash.digest(`hex`)
}

/** A sequencer that runs files in the order given. */
class KeepOrder {
  async sort(files) {
    return files
  }
  async shard(files) {
    return files
  }
}

/**
 * Every plugin of a resolved config, Vite's and Vitest's own as well as the
 * config's, with each hook run under `reading` (openSession), so what a hook
 * reads is a session input: the tsconfig.json that Vite's esbuild plugin
 * reads is an input as a sidecar of the config's own plugin is (review of
 * #133, F1). A `load` or `transform` hook names the module it serves. The
 * runner's own plugin is left as it is. A plugin is wrapped once; a hook is
 * a function or an object with a `handler`, as Vite takes it.
 */
const hooked = new WeakSet()
/** Whether a plugin of the config, not Vite's, Vitest's or this runner's, loads or transforms modules. */
const transformsCode = (option) =>
  !/^oracle-gaps-/.test(option.name ?? ``) &&
  !/^(vite|vitest)(:|$)/.test(option.name ?? ``) &&
  (option.load !== undefined || option.transform !== undefined)
function pluginHooks(plugins, reading, unrecorded) {
  for (const option of plugins) {
    if (option.name === `oracle-gaps-schemata` || hooked.has(option)) continue
    hooked.add(option)
    hookPlugin(option, reading, unrecorded)
  }
}
function hookPlugin(option, reading, unrecorded) {
  for (const [name, hook] of Object.entries(option)) {
    const handler = typeof hook === `function` ? hook : hook?.handler
    if (typeof handler !== `function`) continue
    const at = { load: 0, transform: 1 }[name]
    const watched = function (...args) {
      const id = at === undefined ? undefined : args[at]
      return reading.run(
        {
          hook: true,
          module:
            typeof id === `string`
              ? `fs:${posix(id.split(`?`)[0])}`
              : undefined,
          // Vite's own plugins stat a path to learn only whether it is a file
          // (resolution, as inputs.mjs's stat family says), so their metadata
          // reads are kind reads: an edit of the file keeps its kind.
          kindOnly: option.name.startsWith(`vite:`),
        },
        () => handler.apply(this, args),
      )
    }
    // A frozen plugin object cannot take the wrapper: its assignment throws
    // in this module's strict code. Its hooks are not recorded, so the check
    // stores no unit of them, and names the plugin (CR-2).
    try {
      option[name] =
        typeof hook === `function` ? watched : { ...hook, handler: watched }
    } catch {
      unrecorded.add(String(option.name))
      return
    }
  }
}

/**
 * Hashes of files by content, memoized by size, modification time, change
 * time and inode for one check (`forget`, which each check calls first): an edit between two
 * checks that keeps a file's size and modification time, as `cp -p` leaves
 * it, is still seen (D10; the TLA model's weakened-stamp run).
 */
export function fileHashes() {
  const memo = new Map()
  const hashOf = (path) => {
    let stat
    try {
      stat = statSync(path)
    } catch {
      return `missing`
    }
    // A test can stat or test for a directory (a fixtures folder): its input
    // is that a directory is there, not its content (review of #55).
    if (!stat.isFile()) return `not a file`
    // The change time and the inode too: an edit within one check that keeps
    // the size and puts the modification time back still moves them (review
    // of #399). The digest is the text's, so the same text hashes the same.
    const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`
    const known = memo.get(path)
    if (known?.stamp === stamp) return known.hash
    let hash
    try {
      hash = fileSha1(path)
    } catch {
      // Removed between the stat and the read.
      return `missing`
    }
    memo.set(path, { stamp, hash })
    return hash
  }
  hashOf.forget = () => memo.clear()
  return hashOf
}

/** The lockfile that pins the package's dependencies, if any. */
function lockfileOf(pkg) {
  for (let dir = pkg; ; dir = dirname(dir)) {
    for (const name of [`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`])
      if (existsSync(join(dir, name))) return join(dir, name)
    if (dirname(dir) === dir) return undefined
  }
}

/**
 * One-file bundles of the package's workspace dependencies: the packages it
 * reaches by name through a node_modules link to a directory outside any
 * node_modules, and theirs in turn. Vitest otherwise fetches a dependency's
 * built files one at a time, about 150 for a large workspace dependency, in every context.
 * A bundle sits in the package's state in the OS temp directory
 * (`stateDirOf`), never in the repository. Each bare import in it is left
 * external: a workspace package's by its name, so that a dependency of a
 * dependency loads from its own bundle, and any other's by the file it
 * resolves to from the bundled package, so it loads as the package's own
 * import would, wherever the bundle is. It is outside node_modules, so
 * Vitest inlines it, and every copy evaluates it afresh after its module
 * reset (fresh module state, law 3). Its file name carries the hash of its
 * text, so evidence that read it is keyed by what it contains. The package
 * under test is never bundled: its sources are the mutated ones.
 *
 * Only a package that the bundle can stand in for whole is bundled: one
 * whose `exports` names a single entry, so no import can reach its modules
 * apart from the bundle and load a second instance of them, and whose entry
 * builds. Any other loads file by file, as Vitest loads it. A dependency's
 * devDependencies are not followed: only the package's own tests load
 * devDependencies.
 */
export async function workspaceBundles(pkg) {
  const linked = new Map()
  const queue = [pkg]
  while (queue.length > 0) {
    const dir = queue.shift()
    const manifest = JSON.parse(readFileSync(join(dir, `package.json`), `utf8`))
    const names = Object.keys({
      ...manifest.dependencies,
      ...manifest.peerDependencies,
      ...(dir === pkg ? manifest.devDependencies : {}),
    })
    for (const name of names) {
      if (linked.has(name)) continue
      const link = join(dir, `node_modules`, name)
      if (!existsSync(link)) continue
      const real = realPathOf(link)
      if (real.includes(`/node_modules/`) || real === pkg) continue
      linked.set(name, { dir: real, from: dir })
      queue.push(real)
    }
  }
  if (linked.size === 0) return new Map()
  const requireVite = createRequire(
    createRequire(join(pkg, `package.json`)).resolve(`vite`),
  )
  const esbuild = await import(moduleUrlOf(requireVite.resolve(`esbuild`)))
  // A package's one ESM entry: its `exports` for `.`, under `import`, else
  // `node` or `default`. A package with no `exports`, or one that also
  // exports a subpath (other than its manifest), has none.
  const entryOf = (dir) => {
    const { exports } = JSON.parse(
      readFileSync(join(dir, `package.json`), `utf8`),
    )
    const subpaths = Object.keys(
      typeof exports === `object` && exports !== null ? exports : {},
    ).filter((key) => key.startsWith(`.`))
    if (
      exports === undefined ||
      subpaths.some((key) => key !== `.` && key !== `./package.json`)
    )
      return undefined
    let entry = subpaths.length > 0 ? exports[`.`] : exports
    while (entry && typeof entry === `object`)
      entry = entry.import ?? entry.node ?? entry.default
    return typeof entry === `string` ? join(dir, entry) : undefined
  }
  // A bare import's package name: its first segment, or two for a scope.
  const packageOf = (path) =>
    path
      .split(`/`)
      .slice(0, path.startsWith(`@`) ? 2 : 1)
      .join(`/`)
  const externals = {
    name: `oracle-gaps-externals`,
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData === externals) return undefined
        if (isBuiltin(args.path) || linked.has(args.path))
          return { path: args.path, external: true }
        const found = await build.resolve(args.path, {
          kind: args.kind,
          resolveDir: args.resolveDir,
          pluginData: externals,
        })
        return {
          path: found.errors.length > 0 ? args.path : found.path,
          external: true,
        }
      })
    },
  }
  const bundles = new Map()
  for (const [name, { dir }] of linked) {
    const entry = entryOf(dir)
    if (!entry) continue
    const built = await esbuild
      .build({
        entryPoints: [entry],
        absWorkingDir: dir,
        bundle: true,
        write: false,
        format: `esm`,
        platform: `node`,
        plugins: [externals],
        // A package's tsconfig `paths` can point a dependency at its sources;
        // the bundle keeps every package import as the built code has it.
        tsconfigRaw: `{}`,
        logLevel: `silent`,
      })
      .catch(() => undefined)
    if (!built) continue
    const text = built.outputFiles[0].text
    const out = join(
      stateDirOf(pkg),
      `bundles`,
      `${packageOf(name).replace(`/`, `+`)}-${sha1(text).slice(0, 16)}.mjs`,
    )
    if (!existsSync(out)) {
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, text)
    }
    bundles.set(name, out)
  }
  return bundles
}

/**
 * The config file Vitest itself loads in a package, relative to it: the
 * first of Vitest's config names (a vitest.config first, in Vitest's
 * extension order) in the package's directory, or, failing that, in the
 * nearest parent directory that has one, as Vitest's own find-up does
 * (cli-api, over `configFiles`; maintainer decision, 2026-11-11).
 */
function discoveredConfig(pkg) {
  const names = [`vitest`, `vite`].flatMap((name) =>
    [`ts`, `mts`, `cts`, `js`, `mjs`, `cjs`].map(
      (extension) => `${name}.config.${extension}`,
    ),
  )
  for (let dir = pkg; ; dir = dirname(dir)) {
    const name = names.find((file) => existsSync(join(dir, file)))
    if (name) return posix(relativePath(pkg, join(dir, name)))
    if (dirname(dir) === dir) return undefined
  }
}

/**
 * Whether Vite loads a config file of the package as an ES module, as its
 * `isFilePathESM` decides: `.mjs` and `.mts` are, `.cjs` and `.cts` are
 * not, and any other extension follows the `type` of the nearest
 * package.json.
 */
function isModuleConfig(pkg, config) {
  if (/\.c[jt]s$/.test(config)) return false
  if (/\.m[jt]s$/.test(config)) return true
  let dir = dirname(join(pkg, config))
  while (!existsSync(join(dir, `package.json`)) && dirname(dir) !== dir)
    dir = dirname(dir)
  const manifest = join(dir, `package.json`)
  return (
    existsSync(manifest) &&
    JSON.parse(readFileSync(manifest, `utf8`)).type === `module`
  )
}

// A cold run's session holds nowhere (openSession).
const noPause = async () => {}

/**
 * A session over one package: the Vitest that the package resolves, and warm
 * Vitest contexts that later checks reuse. A cold run opens a session for one
 * check; the daemon keeps one open. `pause` is the daemon's test-only hold at
 * a named point (daemon.mjs `pauseAt`); a cold run has none, so its check
 * never holds (v21.2 G43).
 */
export async function openSession(pkg, pause = noPause) {
  // The analysis reads with this CLI's own TypeScript, never the package's: a
  // TypeScript 7 package exposes its version and no compiler API. The CLI's
  // private copy is TypeScript 5, so a copy without the API is a broken
  // install, refused before any work. Both this session and its analysis
  // worker load the same private compiler through cliTypeScript().
  const ts = cliTypeScript()
  if (typeof ts.createSourceFile !== `function`)
    throw new Refusal(
      `the TypeScript this CLI depends on (${ts.version}) has no compiler API`,
      `Reinstall @tanstack/oracles, which ships its own TypeScript 5.`,
    )
  // The analysis runs on a thread of its own (analysis-thread.mjs), so this
  // thread stays free to beat while it runs (issue #173).
  const analysis = analysisThread({ holdable: pause !== noPause })
  // What Vitest, the config, and the config's own plugins read in this
  // process (`reading`): every plugin input is a daemon input (maintainer
  // decision, 2026-11-16, "All of them"). What Vitest and Vite read while
  // Vitest loads and while a context warms (`warmReads`, some hundred files
  // and variables) is a global input of every unit (globalKey). What a hook
  // of the config's own plugins reads (`hookReads`, pluginHooks), at any
  // time, is an input of every unit that settles after it, with its hash
  // from that read (settleIn). A daemon whose session read a file that has
  // changed since is replaced (inputsChanged, daemon.mjs), since a plugin or
  // a module may keep what it read. A load or transform hook's read of the
  // module it serves is that module's own text, the module's input already.
  // A file that the session wrote earlier in the check before it read it,
  // such as the config Vite bundles into a temporary file, is the session's
  // own output (maintainer decision, 2026-11-17, "Own writes aren't
  // inputs": the same process, earlier in the check). Each check starts
  // with no write (`wrote`), and a file the session wrote must still hold
  // what it wrote at the next check (`written`, inputsChanged), since a
  // hand edit of it is no write of the session. So is a variable that the
  // CLI set (ORACLE_GAPS_STATE, which names each check's output), which a
  // copy may read too. A read that comes after its warm ended, from work the
  // warm left behind, is a hook's read, so the global inputs stay those of
  // the warm itself.
  const warmReads = new Map()
  const hookReads = new Map()
  // The hook reads in the order they came (`hookLog`), kept once in the
  // store per session (`hook-log:<id>`): a unit names the part of the log
  // that came before it settled (`hooks:<id>:<n>`), which is an input while
  // every read in that part holds its hash, so no unit carries the reads
  // themselves (about 3,000 on TanStack DB's suite; review of #133).
  const hookLogId = sha1(`${process.pid}:${Date.now()}:${Math.random()}`)
  const hookLog = []
  // How much of the hook log the store holds (see check).
  let hookLogStored = 0
  // Per check: how far each session's log still holds (logHolds).
  const holds = new Map()
  const wrote = new Set()
  const written = new Map()
  const reading = new AsyncLocalStorage()
  watchReads((read, write) => {
    const at = reading.getStore()
    const key =
      at?.kindOnly && read.startsWith(`statx:`)
        ? `stat:${read.slice(`statx:`.length)}`
        : read
    if (write === true && key.startsWith(`env:`)) wrote.add(key)
    const reads = at?.hook || at?.done ? hookReads : warmReads
    if (at === undefined || at.discovery || key === at.module) return
    // A stat of a file the session wrote is no input either, as a copy's stat
    // of its own output is not (capture-setup.mjs, ownOutput; CR-3).
    const ownWrite =
      wrote.has(key) || wrote.has(key.replace(/^(stat|statx):/, `fs:`))
    // A read, or the read that a write which keeps its bytes makes before it
    // (133-3, CR-21), is an input unless the session wrote the file first.
    if (write !== true && !ownWrite && !reads.has(key)) {
      const hash = key.startsWith(`env:`)
        ? reads === hookReads
          ? envHash(key.slice(4))
          : null
        : inputHash(key)
      reads.set(key, hash)
      if (reads === hookReads) hookLog.push([key, hash])
    }
    if (write === true) {
      // A write is the session's, once it has succeeded: the file must still
      // hold the text it wrote at the next check, so its hash is taken now,
      // not at the check's end, where a hand edit made in between would be
      // stored as the session's own text (`written`; CR-14).
      wrote.add(key)
      if (key.startsWith(`fs:`)) written.set(key, inputHash(key))
      // A listed path that this write changed is no longer held by the hook
      // log's prefixes, which a later unit would otherwise still judge held
      // (CR-18).
      holds.clear()
    }
  })
  // Runs `work` as a warm under `reading`.
  const warming = async (work) => {
    const at = {}
    try {
      return await reading.run(at, work)
    } finally {
      at.done = true
    }
  }
  // The plugins whose hooks could not be recorded (hookPlugin). While any is
  // here, the session keeps no unit: each check computes every unit, as a cold
  // run does, and names each plugin on its stream (CR-2).
  const unrecorded = new Set()
  // Whether a context's config has a plugin, other than Vite's, Vitest's and
  // this runner's own, that loads or transforms modules: such a plugin may
  // read a comment, so while one is here every module is keyed by its text,
  // never by its code (code-key.mjs). Undefined until a context resolves its
  // plugins; once true, it stays true for the session.
  let foreignCode
  globalThis.__oracleGapsPluginHooks = (plugins) => {
    if (plugins.some(transformsCode)) foreignCode = true
    else foreignCode ??= false
    return pluginHooks(plugins, reading, unrecorded)
  }
  const requireTarget = createRequire(join(pkg, `package.json`))
  let createVitest
  let resolved
  try {
    resolved = requireTarget.resolve(`vitest/node`)
    ;({ createVitest } = await warming(() => import(moduleUrlOf(resolved))))
  } catch (error) {
    // Where Vitest resolved and whether that is a real path (a symbolic link's
    // target is what ESM imports from), named so a failure on another machine
    // says which layout it had (the CI failure of the held histories).
    const layout =
      resolved === undefined
        ? `resolved nothing`
        : realPathOf(resolved) === posix(resolved)
          ? `resolved ${resolved}, a real path`
          : `resolved ${resolved}, not its real path ${realPathOf(resolved)}`
    // The layout comes before the error's text, and the text's line breaks are
    // flattened: the refusal's first line is the one a driver reads (the CI
    // failure of the held histories, 3a3d54b1 showed no layout at all).
    throw new Refusal(
      `the package's Vitest failed to load (${layout}; NODE_OPTIONS ${JSON.stringify(process.env.NODE_OPTIONS ?? null)}; NODE_PRESERVE_SYMLINKS ${JSON.stringify(process.env.NODE_PRESERVE_SYMLINKS ?? null)}; execArgv ${JSON.stringify(process.execArgv)}): ${String(error?.message ?? error).replaceAll(`\n`, ` / `)}`,
      `Install a working Vitest in the package, so that vitest/node loads from it.`,
    )
  }
  // Each process uses its own harness files, so a cold run beside the daemon
  // cannot remove the daemon's.
  // Vitest's CLI sets these before it loads a config, and a config may read
  // them; createVitest does not.
  process.env.TEST = `true`
  process.env.VITEST = `true`
  process.env.NODE_ENV ??= `test`
  // This process's own files, in a session directory of the package, so
  // that they resolve the package's modules, and never beside the tests,
  // where a Vitest run started meanwhile would find them (maintainer
  // disposition G4, 2026-11-11; the freeze's namespacing decision): the
  // capture setup and one wrapper config per context. The session removes
  // its directory when it closes, or when its process exits first (a stop,
  // an error); a killed run's is removed by the next.
  const home = sessionDirOf(pkg, process.pid)
  // A session directory that a killed run left behind, whose
  // process is gone, is removed now (maintainer decision, 2026-11-11). Only
  // one of this host's (its `host` file): a process id names a process only
  // in its own pid namespace, so a container and its host sharing the
  // package keep each other's.
  for (const name of readdirSync(pkg))
    if (
      /^\.oracle-gaps-\d+$/.test(name) &&
      sessionHostOf(join(pkg, name)) === hostname()
    )
      removeSession(pkg, Number(name.slice(13)))
  // At an exit before the session closes (a stop, an error), as when it closes.
  const removeHome = () => removeSession(pkg, process.pid)
  process.on(`exit`, removeHome)
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, `host`), hostname())
  const harness = join(home, `capture-setup.mjs`)
  copyRuntimeSource(join(here, `capture-setup.mjs`), harness)
  // The harness imports the input rule and the path rule beside it, and
  // preloads the child-write log into the processes a test starts
  // (capture-setup.mjs).
  copyRuntimeSource(join(here, `inputs.mjs`), join(home, `inputs.mjs`))
  copyRuntimeSource(
    join(here, `child-writes.mjs`),
    join(home, `child-writes.mjs`),
  )
  for (const file of [
    `child-schemata.cjs`,
    `child-schemata-loader.mjs`,
    `mutation-switch.cjs`,
    `runtime-sources.cjs`,
    `native-runtime.cjs`,
  ])
    copyRuntimeSource(join(here, file), join(home, file))
  copyRuntimeSource(join(here, `paths.mjs`), join(home, `paths.mjs`))
  // One wrapper config per context, over the package's own config (a path
  // relative to the package, or undefined for none). Each serves its own
  // context's patched sources, so authored mutants run in every context at
  // once without one seeing another's patch. Vite bundles the package's
  // config into the wrapper, in the wrapper's format, so a wrapper has the
  // format Vite would load that config in: an `.mts` wrapper for an ES
  // module config (where a top-level await works), and a `.cts` one for a
  // CommonJS config (where `require` works).
  const wrapperFor = (index, config) =>
    join(
      home,
      `vitest-${index}.config.${config === undefined || isModuleConfig(pkg, config) ? `mts` : `cts`}`,
    )
  const writeWrapper = (index, config) => {
    const wrapper = wrapperFor(index, config)
    writeFileSync(
      wrapper,
      `import { realpathSync } from 'node:fs'
import { mergeConfig } from 'vitest/config'
// The path rule beside this wrapper, by which copies are keyed.
import { posix } from './paths.mjs'
${
  config
    ? `import * as config from ${JSON.stringify(specifierOf(home, join(pkg, config)))}
// The package's config, read from its namespace at run time: a config with
// no default export then fails as it fails under Vitest, when it loads, and
// not when Vite bundles this wrapper, which esbuild reports on stderr
// itself (a static \`config.default\` is a warning there).
const base = Reflect.get(config, 'default')`
    : `const base = {}`
}
// Vitest accepts a config object, a promise of one, or a function that
// returns one, as Vite reads it: a function is called and awaited, anything
// else is awaited, and what is not an object is refused.
export default async (env) => {
  const loaded = typeof base === 'function' ? await base(env) : await base
  if (loaded === null || typeof loaded !== 'object')
    throw new Error(${JSON.stringify(`${config ?? `the config`}: config must export or return an object.`)})
  const merged = mergeConfig(loaded, {
  plugins: [{
    name: 'oracle-gaps-schemata',
    enforce: 'pre',
    // Every resolved plugin's hooks read their inputs under the runner's
    // watch (check.mjs, pluginHooks).
    configResolved(resolved) {
      globalThis.__oracleGapsPluginHooks(resolved.plugins)
    },
    // A workspace dependency loads from its one-file bundle
    // (workspaceBundles). A copy of a test file is not resolved here, so
    // Vite keeps the absolute path that Vitest imports it by, and \`load\`
    // serves it.
    resolveId(source, importer) {
      const bundle = globalThis.__oracleGapsBundles?.get(source)
      if (bundle !== undefined) return bundle
      // A copy exists only in memory, so Vite would resolve its bare imports
      // from the config root (its basedir falls back to the root when the
      // importer is not on disk). It resolves them from the test file the copy
      // stands for, as that file's own run does (issue #312).
      const origin = importer && globalThis.__oracleGapsOrigins?.get(posix(importer))
      return origin === undefined ? undefined : this.resolve(source, origin, { skipSelf: true })
    },
    // Each module this context transforms, so a run is stored under the
    // text its context served, not under an edit that lands later in the
    // run (review of #55, F1). The runner hashes it as it hashes every
    // input (servedHash), not as another pre plugin has rewritten it (F-A).
    transform(code, id) {
      globalThis.__oracleGapsTransformed?.(${index}, id.split('?')[0])
    },
    load(id) {
      // Vite's own asset and worker queries ('?raw', '?url', '?worker&url', ...)
      // are loaded as written, so their module is not instrumented (a stated
      // limit: a worker's code is not mutated). Any other query is the module
      // itself, served instrumented under its plain id.
      const at = id.indexOf('?')
      if (at >= 0 && [...new URLSearchParams(id.slice(at + 1)).keys()].every((key) => ['raw', 'url', 'worker', 'sharedworker', 'inline'].includes(key))) return undefined
      const path = at < 0 ? id : id.slice(0, at)
      // A copy of a test file (runBatch) exists only in memory, so this
      // plugin, which loads before the config's own, answers for it.
      const copy = globalThis.__oracleGapsCopies?.get(posix(path))
      if (copy !== undefined) return copy
      // This context's authored patch, or else the instrumented source of the
      // current check, both set by the runner in this process.
      try {
        const real = realpathSync(path)
        return globalThis.__oracleGapsServe?.[${index}]?.get(real) ?? globalThis.__oracleGapsSchemata?.get(real)
      } catch { return undefined }
    },
  }],
  })
  // The harness runs before the package's own setup files, so that it sees
  // the worker's globals before a setup file adds to them.
  merged.test = { ...merged.test, setupFiles: [${JSON.stringify(harness)}, ...[merged.test?.setupFiles ?? []].flat()] }
  return merged
}
`,
    )
  }
  globalThis.__oracleGapsServe = []
  // Per context: the hash of each module's text when it last transformed it.
  globalThis.__oracleGapsLoads = []
  // The text of each copy of a test file that a batch runs, by its path.
  globalThis.__oracleGapsCopies = new Map()
  // The test file that each copy stands for, by the copy's path (issue #312).
  globalThis.__oracleGapsOrigins = new Map()
  serveCopies()
  // The session gives the caller's directory back on close: a process that
  // stays in the package holds it, and win32 cannot remove a directory that a
  // process has as its working directory.
  const callerCwd = process.cwd()
  // Vitest resolves test-file filters and parts of its project setup against
  // the working directory, so the runner works from the package directory.
  process.chdir(pkg)
  const hashOf = fileHashes()
  // The text served for each path in the current check, and the hash each
  // context last served, so a changed file is invalidated in the warm
  // contexts before it is read again.
  globalThis.__oracleGapsSchemata = new Map()
  // A test's read of a file (`fs:<path>`) is hashed by the file's text, a
  // module by the text that its context serves.
  const servedHash = (path, index) => {
    if (path.startsWith(`fs:`)) return hashOf(path.slice(3))
    // A variable by its value in the environment this check runs under, and
    // a directory by its listing now.
    if (path.startsWith(`env:`)) return envHash(path.slice(4))
    if (path.startsWith(`hooks:`)) {
      const [, id, n] = path.split(`:`)
      return logHolds(id, Number(n)) >= Number(n) ? `held` : `changed`
    }
    if (path.startsWith(`shared:`)) return sharedHolds(path, index)
    // A stat input's text through this check's memo, as a read's (`fs:`).
    if (path.startsWith(`statx:`)) return metadataHash(path.slice(6), hashOf)
    if (/^(dir|dirs|stat):/.test(path)) return inputHash(path)
    const text =
      globalThis.__oracleGapsServe[index]?.get(path) ??
      globalThis.__oracleGapsSchemata.get(path)
    // A JS or TS module of the package is keyed by its code, without its
    // comments and formatting (code-key.mjs), unless a config plugin could
    // read its comments; a text that does not parse is keyed by its text.
    if (foreignCode === false && isCodePath(path)) {
      const code = codeHashOf(path, text)
      if (code !== undefined) return code
    }
    return text === undefined ? hashOf(path) : sha1(text)
  }
  // A module's code key, memoized by its path and the hash of its text: the
  // text served for it, or else its file's text through this check's memo.
  const codeKeys = new Map()
  const codeHashOf = (path, text) => {
    const textHash = text === undefined ? hashOf(path) : sha1(text)
    if (textHash === `missing` || textHash === `not a file`) return undefined
    const memo = `${path}\0${textHash}`
    if (!codeKeys.has(memo)) {
      let source = text
      if (source === undefined)
        try {
          const bytes = readFileSync(path)
          // The text read must be the text hashed: a file edited between the
          // two is keyed by its text, and its code key is not kept.
          if (sha1(bytes) !== textHash) return undefined
          source = bytes.toString(`utf8`)
        } catch {
          // Removed between the hash and the read: keyed by its text.
          return undefined
        }
      codeKeys.set(memo, codeKey(ts, path, source))
    }
    return codeKeys.get(memo)
  }
  // The inputs that many units read alike, a variable or a file under
  // node_modules, are stored once per distinct set (`shared:<hash>`, a row
  // of the store) and named by each unit that read them (sharedInputs), so
  // a unit keeps only the inputs that are its own (review of #133, M
  // "Optimize #133 before merging"). A set holds while each of its inputs
  // holds its hash, judged once per check and context.
  const shared = new Map()
  const sharedHolds = (path, index) => {
    const key = `${path}:${index}`
    if (!shared.has(key)) {
      const inputs = currentStore?.get(path)?.variants[0]?.inputs
      shared.set(
        key,
        inputs?.every(([input, hash]) => servedHash(input, index) === hash)
          ? `held`
          : `changed`,
      )
    }
    return shared.get(key)
  }
  // How much of a session's hook log, from its start, still holds its
  // hashes in this check: a unit that names `hooks:<id>:<n>` is unchanged
  // while the first n reads hold. Another session's log is read from the
  // store; the current one's grows while the check runs, so the count
  // extends as later units ask.
  let currentStore
  const logHolds = (id, n) => {
    const log =
      id === hookLogId
        ? hookLog
        : (currentStore?.get(`hook-log:${id}`)?.variants[0]?.inputs ?? [])
    const held = holds.get(id) ?? { count: 0, broken: false }
    holds.set(id, held)
    while (!held.broken && held.count < Math.min(n, log.length))
      if (servedHash(log[held.count][0]) === log[held.count][1]) held.count += 1
      else held.broken = true
    return held.count
  }
  // A context transformed a module (its wrapper's transform hook): the hash
  // of what it then serves.
  globalThis.__oracleGapsTransformed = (index, path) =>
    (globalThis.__oracleGapsLoads[index] ??= new Map()).set(
      path,
      servedHash(path, index),
    )
  // Per context: the hash of what it last served for each path.
  const lastServed = new Map()
  const servedBy = (index) => {
    if (!lastServed.has(index)) lastServed.set(index, new Map())
    return lastServed.get(index)
  }
  const indexOf = new Map()
  let contexts = []
  let contextsKey
  let contextsConfig
  // The name of the seed variable that the framework reads (`${envPrefix}_SEED`),
  // set by each check and carried in each run's state (capture-setup.mjs).
  let seedVariable = `ORACLE_SEED`
  // The probe-only sites (each one's number), set by each check and carried
  // in each run's state: probe code is never work (maintainer decision,
  // 2026-11-16), so the capture counts no call there (capture-setup.mjs).
  let probeSites = []
  const contextSpecs = new Map()
  let runCounter = 0
  // The retention test hook (retention-hook.mjs, README "Test hooks"): loaded
  // only when one of its variables is set, so a normal run never loads it.
  const hook =
    process.env.ORACLE_GAPS_TEST_RETENTION ||
    process.env.ORACLE_GAPS_TEST_REJECT_BATCH
      ? (await import(`./retention-hook.mjs`)).retentionHook({
          live: () => contexts,
          indexOf,
          contextSpecs,
        })
      : undefined

  // A context loads the package's own config through its wrapper, so an
  // error there is the author's: the run refuses, naming the config file
  // where the error names the wrapper.
  const fromConfig = (index, config, loading) =>
    loading.catch((error) => {
      const name = config ?? `the default Vitest config`
      const wrapper = wrapperFor(index, config)
      throw new Refusal(
        `the package's Vitest config (${name}) failed to load: ${String(
          error?.message ?? error,
        )
          .replaceAll(wrapper, config === undefined ? name : join(pkg, config))
          .replaceAll(basename(wrapper), name)}`,
        `Fix the error that the message names in ${name}, then run the check again.`,
      )
    })
  // Each warm context is a Vitest instance, and each listens on the process
  // (SIGINT, SIGTERM, exit, and unhandledRejection) until it closes. Those
  // listeners are owned, not leaked: the process's limit grows by one for
  // each open context and shrinks when it closes, so more than ten contexts
  // print no MaxListenersExceededWarning. A limit of 0 is no limit.
  const allowListeners = (count) => {
    const limit = process.getMaxListeners()
    if (limit > 0) process.setMaxListeners(limit + count)
  }
  const closeContext = (context) =>
    context.close().finally(() => allowListeners(-1))
  // Vite's logger, writing each message as `oracle-gaps: note vite: …`.
  const viteNote = (message) => {
    for (const line of String(message)
      .replace(/\x1b\[[0-9;]*m/g, ``)
      .split(`\n`))
      if (line.trim() !== ``) pulse.log(streamLine(`note`, `vite: ${line}`))
  }
  const viteNotes = {
    hasWarned: false,
    info: () => {},
    warn: viteNote,
    warnOnce: viteNote,
    error: viteNote,
    clearScreen: () => {},
    hasErrorLogged: () => false,
  }
  // Whether the config's own text parses, by the esbuild that Vite bundles
  // configs with, with its messages silenced: a syntax error rejects with
  // its first error. A Vite that does not load is the context's to report.
  async function configParses(config) {
    // The esbuild of the Vite that the package's Vitest loads.
    let esbuild
    try {
      const requireVite = createRequire(
        createRequire(requireTarget.resolve(`vitest/node`)).resolve(`vite`),
      )
      esbuild = await import(moduleUrlOf(requireVite.resolve(`esbuild`)))
    } catch {
      return
    }
    try {
      await esbuild.transform(readFileSync(join(pkg, config), `utf8`), {
        loader: /\.[cm]?ts$/.test(config) ? `ts` : `js`,
        logLevel: `silent`,
        sourcefile: config,
      })
    } catch (error) {
      const first = error?.errors?.[0]
      throw new Error(
        first
          ? `${config}:${first.location?.line}:${first.location?.column}: ${first.text}`
          : String(error?.message ?? error),
      )
    }
  }
  // A test-only hook for the CLI's own oracle, not for users
  // (ORACLE_GAPS_TEST_WARM_PROBE, a marker's path):
  // the first warm-up stands still as a config load can, on a service in
  // the run's process group, which a stop signal ends (as it ends the
  // esbuild service that bundles a config), while a handler that exits
  // 200 ms after the signal holds the process (as Vitest's does). It marks
  // the path when it starts, so the oracle sends its signal then.
  let warmProbed = false
  async function warmProbe() {
    const marker = process.env.ORACLE_GAPS_TEST_WARM_PROBE
    if (!marker || warmProbed) return
    warmProbed = true
    const exitLater = (signal) =>
      setTimeout(() => process.exit(128 + constants.signals[signal]), 200)
    process.once(`SIGINT`, exitLater)
    process.once(`SIGTERM`, exitLater)
    const service = spawn(
      process.execPath,
      [`-e`, `setInterval(() => {}, 1000)`],
      { stdio: `ignore` },
    )
    // The service's pid is the marker's text: a test that stops the service
    // by name (#139) reads it.
    writeFileSync(marker, String(service.pid))
    await new Promise((resolve) => service.on(`exit`, resolve))
    throw new Error(`The service was stopped`)
  }
  // A context warms under `reading` (see warmReads): what its config, Vite,
  // and Vitest read while it warms is a global input.
  function warmContext(settings, index) {
    return warming(() => warmIn(settings, index))
  }
  async function warmIn(settings, index) {
    await fromConfig(index, settings.config, warmProbe())
    writeWrapper(index, settings.config)
    // A context that fails to open gives its listener allowance back: one
    // that never opened, at once, and one that opened, when it closes.
    allowListeners(1)
    const context = await fromConfig(
      index,
      settings.config,
      createVitest(
        `test`,
        {
          root: pkg,
          config: wrapperFor(index, settings.config),
          watch: false,
          maxWorkers: 1,
          // Every test in a file runs, so a kill is attributed to each route
          // that produces it (see routeOf). A property still stops at its first
          // failure.
          bail: settings.bail,
          testTimeout: settings.testTimeout,
          hookTimeout: settings.testTimeout,
          teardownTimeout: settings.testTimeout,
          typecheck: { enabled: false },
          coverage: { enabled: false },
          // The runner orders the files itself (KeepOrder), so Vitest's
          // results cache, which it reads when a context warms and writes
          // after each run, would only be an input that every run changes.
          cache: false,
          // Vitest 5 caches transformed modules on disk by default, keyed by
          // the file, not by what this runner's plugin serves for it, so a
          // patched or instrumented source could come back as an earlier text.
          // Vitest 4 caches nothing unless asked.
          fsModuleCache: false,
          // Every module each test file imports, which a unit records as its
          // inputs.
          experimental: { importDurations: { limit: 1_000_000 } },
          // A batch runs copies of test files in one worker, sharing its
          // environment (runBatch), in the order given, so a hang is attributed
          // to the copy that was running.
          isolate: false,
          // Worker threads start much faster than child processes, and each
          // batch starts one (`--pool`; see args.mjs).
          pool: settings.pool,
          sequence: { sequencer: KeepOrder },
          reporters: [{}],
        },
        // Vite's own messages, such as a config that fails to load, as notes
        // of the stream (stream.mjs), so that every line the run writes has
        // the stream's prefix.
        { customLogger: viteNotes },
      ).catch((error) => {
        allowListeners(-1)
        throw error
      }),
    )
    // Vitest's discovery of the test files lists the package's directories.
    // Each check discovers them again, outside any warm (specsOf), so what a
    // listing found is never stale: those listings are no global input. The
    // `--out` directories that runs create beside the tests would otherwise
    // change every unit's identity at every check.
    for (const project of context.projects ?? []) {
      const globFiles = project.globFiles
      if (typeof globFiles === `function`)
        project.globFiles = (...args) =>
          reading.run({ discovery: true }, () => globFiles.apply(project, args))
    }
    // Vitest 3 calls this step `init`; Vitest 4 renamed it `standalone`.
    await fromConfig(
      index,
      settings.config,
      context.standalone ? context.standalone() : context.init(),
    ).catch(async (error) => {
      await closeContext(context).catch(() => undefined)
      throw error
    })
    // Each project of a `test.projects` config has its own environment and
    // setup files, which the runner's copies would not run under, so every
    // mutant would read as unreached. The run refuses instead.
    if (
      context.projects.some((project) => project !== context.getRootProject())
    ) {
      await closeContext(context)
      throw new Refusal(
        `the package's Vitest config defines test.projects, which the gap report does not run`,
        `Run the gap report on a package whose Vitest config has no test.projects.`,
      )
    }
    lastServed.delete(index)
    return context
  }
  // A warm context caches the test files it found; a file added since the last check, such as a new oracle
  // file, appears only after the cache is cleared. Returns the context's specs (registered by the caller).
  async function specsOf(context) {
    context.clearSpecificationsCache?.()
    const map = new Map()
    for (const spec of await context.globTestSpecifications()) {
      if (isRunnerCopy(spec.moduleId)) continue
      map.set(spec.moduleId, [...(map.get(spec.moduleId) ?? []), spec])
    }
    return map
  }
  // A context's close, up to the backstop (60 s). A close still pending past it
  // is a loud backstop gap (register L8), never a silent one: the caller never
  // warms a replacement while the old context is still closing.
  async function closeWithin(context, label) {
    const closed = await Promise.race([
      closeContext(context).then(
        () => true,
        () => true,
      ),
      sleep(60_000).then(() => false),
    ])
    if (!closed)
      throw new Error(
        `oracle-gaps: gap backstop: a context close (${label}) is still pending after 60 s; no replacement is warmed while it closes`,
      )
  }
  async function closeContexts() {
    await Promise.all(
      contexts.map((context) => closeWithin(context, `end of run`)),
    )
    // The closed contexts leave the registry with the array: a context closed for a config change is no longer
    // reachable through indexOf or contextSpecs (the daemon's edit sequence left them there before).
    for (const context of contexts) {
      indexOf.delete(context)
      contextSpecs.delete(context)
    }
    contexts = []
    lastServed.clear()
  }
  // This process's harness files are generated from this CLI's own files,
  // which every key covers, and their directory names the process, so they
  // are left out of every key and input.
  const ownHarness = (path) => isWithin(home, path)
  // The files the Vite config loaded, for the global key.
  const configFiles = () =>
    (contexts[0]?.vite?.config?.configFileDependencies ?? []).filter(
      (path) => !ownHarness(path),
    )

  /** Invalidates every path whose served text changed since a context read it. */
  function invalidateChanged(paths, only) {
    for (const context of only ? [only] : contexts) {
      const index = indexOf.get(context)
      const served = servedBy(index)
      for (const path of paths) {
        const hash = servedHash(path, index)
        if (served.get(path) === hash) continue
        context.invalidateFile(posix(path))
        // Its next transform records the text it then serves.
        globalThis.__oracleGapsLoads[index]?.delete(path)
        served.set(path, hash)
      }
    }
  }

  // The heartbeat (maintainer disposition G1, 2026-11-11): while one copy
  // runs, each interval it passes prints what it runs, in which test file,
  // and for how long, so that a long run never looks frozen. Its label is
  // its mutant's id, an authored mutant's `authored:<id>`, or `baseline`
  // for a run with no mutant. The interval is 30 s; the CLI's oracle
  // shortens it (ORACLE_GAPS_HEARTBEAT_MS). Each check sets where it logs,
  // and whom each poll of a running copy tells that the check progresses
  // (`progress`: the daemon's beat to the CLIs that wait on it).
  let pulse = { log: () => {}, progress: () => {}, every: 30_000 }
  function heartbeat() {
    let since
    let sent = 0
    return (label, file, started) => {
      pulse.progress()
      if (started !== since) {
        since = started
        sent = 0
      }
      const elapsed = Date.now() - started
      if (Math.floor(elapsed / pulse.every) <= sent) return
      sent = Math.floor(elapsed / pulse.every)
      pulse.log(
        streamLine(
          `busy`,
          `${label} in ${posix(relativePath(pkg, file))} for ${Math.floor(elapsed / 1000)}s`,
        ),
      )
    }
  }

  // Cancels a context's run so that its close stops the workers at once.
  // Vitest 5 stops a worker by asking it to and waits up to a minute for
  // the answer, which a worker stuck in a synchronous loop never gives; a
  // second cancel while the first is under way stops it by force, as a
  // second Ctrl+C does. Vitest 4 needs only the first.
  function forceCancel(context) {
    context.cancelCurrentRun(`keyboard-input`).catch(() => undefined)
    context.cancelCurrentRun(`keyboard-input`).catch(() => undefined)
  }

  let childInstrumented = new Map()
  const authoredChildSources = new Map()
  const childSourceManifests = new Map()
  function childSources(context) {
    const index = contexts.indexOf(context)
    const key = globalThis.__oracleGapsServe[index] ?? childInstrumented
    if (childSourceManifests.has(key)) return childSourceManifests.get(key)
    const sources = new Map(childInstrumented)
    for (const [path, code] of globalThis.__oracleGapsServe[index] ?? [])
      sources.set(path, authoredChildSources.get(code))
    // Cached runs can reference these until the session closes. Keep them
    // with the harness so session cleanup removes them after workers stop.
    const manifest = join(
      home,
      `child-sources-${childSourceManifests.size}.json`,
    )
    writeFileSync(manifest, JSON.stringify([...sources]))
    childSourceManifests.set(key, manifest)
    return manifest
  }

  /** One Vitest run of one test file, as plain data. */
  async function runUnit(
    context,
    out,
    file,
    {
      mutant = null,
      seed = null,
      limitMs,
      select = null,
      stopOnKill = false,
      ignore = [],
      callBudget = null,
      label = `baseline`,
    } = {},
  ) {
    const capture = join(out, `run-${process.pid}-${++runCounter}.jsonl`)
    const state = {
      // The one list of reproducible routes (classify.mjs), for the
      // harness's stop at a first kill.
      childSources: childSources(context),
      reproducibleRoutes: [...reproducibleRoutes],
      mutant,
      select,
      capture,
      seed,
      seedVariable,
      probeSites,
      stopOnKill,
      ignore,
      callBudget,
    }
    // Vitest 3 and 4 both expose the root project's `provide`; the state file
    // remains for setups that cannot `inject`.
    context.getRootProject?.().provide(`oracleGaps`, state)
    writeFileSync(join(out, `state.json`), JSON.stringify(state))
    const started = Date.now()
    const running = context.runTestSpecifications(
      contextSpecs.get(context).get(file) ?? [],
      false,
    )
    let timer
    let poller
    // A run past its call budget (capture-setup.mjs) is cut off once it has
    // had IDLE_MS to end on its own, as in a batch.
    const spinRow = () =>
      existsSync(capture)
        ? readFileSync(capture, `utf8`)
            .split(`\n`)
            .find((line) => line.includes(`"spin":true`))
        : undefined
    let spunAt
    const beat = heartbeat()
    // A run with no time limit (an unmutated one) only beats.
    const result = await Promise.race([
      running,
      new Promise((resolve) => {
        if (limitMs !== undefined)
          timer = setTimeout(() => resolve(undefined), limitMs)
        const poll = () => {
          beat(label, file, started)
          if (limitMs !== undefined && spinRow()) spunAt ??= Date.now()
          if (spunAt !== undefined && Date.now() - spunAt > IDLE_MS)
            return resolve(undefined)
          poller = setTimeout(poll, 50)
        }
        poller = setTimeout(poll, 50)
      }),
    ])
    clearTimeout(timer)
    clearTimeout(poller)
    const seconds = (Date.now() - started) / 1000
    // A run that spun fails bounded work as it stands, even one that then
    // ended, and names the test that ran past the budget.
    const spun = spinRow()
    const spunBy = spun
      ? readFileSync(capture, `utf8`)
          .split(`\n`)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((row) => row.spin)?.key
      : undefined
    const profiled = {
      file: baseOf(file),
      mutant,
      select: select?.length ?? null,
      limitMs,
    }
    if (result === undefined) {
      // A run cut off is cancelled without waiting: a worker stuck in a
      // synchronous loop never answers. The cancel lets the caller's
      // replacement close the context at once, which stops the worker (a
      // close with no cancel waits for the run).
      running.catch(() => undefined)
      forceCancel(context)
      span(`run`, started, { ...profiled, timedOut: true })
      const earlyVerdicts = earlyVerdictsOf(capture)
      rmSync(capture, { force: true })
      return {
        file,
        timedOut: true,
        seconds,
        cause: spun ? `spin` : `backstop`,
        earlyVerdicts,
        ...(spun
          ? { builtIn: cutVerdicts(JSON.parse(spun)), spin: true, spunBy }
          : {}),
      }
    }
    // The result also lists test modules from earlier runs, with their old
    // results. Only this run's file counts.
    const modules = result.testModules.filter((m) => m.moduleId === file)
    if (profileFile) {
      const d = modules[0]?.diagnostic?.() ?? {}
      const states = modules.flatMap((m) =>
        [...m.children.allTests()].map((t) => t.result().state),
      )
      span(`run`, started, {
        ...profiled,
        tests: states.length,
        ran: states.filter((x) => x !== `skipped`).length,
        environment: Math.round(d.environmentSetupDuration ?? 0),
        prepare: Math.round(d.prepareDuration ?? 0),
        collect: Math.round(d.collectDuration ?? 0),
        setup: Math.round(d.setupDuration ?? 0),
        testsMs: Math.round(d.duration ?? 0),
      })
    }
    const rows = []
    let closing = {}
    const earlyVerdicts = spun ? earlyVerdictsOf(capture) : []
    if (existsSync(capture)) {
      for (const line of readFileSync(capture, `utf8`)
        .split(`\n`)
        .filter(Boolean)) {
        const row = JSON.parse(line)
        // A closing row marks the end of a file for a batch's watchdog.
        if (!row.closed && !row.idle && !row.spin) rows.push([row.key, row])
        if (row.closed && row.file === file) closing = row
      }
      rmSync(capture)
    }
    // A run that spun ended, so its closing row names what it read (F-D).
    if (spun)
      return spunRun(
        file,
        seconds,
        modules,
        closing,
        cutVerdicts(JSON.parse(spun)),
        spunBy,
        earlyVerdicts,
      )
    const tests = modules.flatMap((module) =>
      [...module.children.allTests()].map((testCase) => {
        const testResult = testCase.result()
        return {
          key: `${module.moduleId} > ${testCase.fullName}`,
          fullName: testCase.fullName,
          // The names a baseline's replay selects the test by (stream.mjs).
          names: testNamesOf(testCase),
          state: testResult.state,
          // fast-check attaches the error its predicate threw as the cause.
          message: (testResult.errors ?? [])
            .map((error) => {
              const cause = error.cause
              return cause?.message
                ? `${cause.name ?? ``}: ${cause.message}`
                : `${error.name ?? ``}: ${error.message ?? ``}`
            })
            .join(`\n`),
        }
      }),
    )
    return {
      file,
      timedOut: false,
      seconds,
      // The file's own time: loading and collecting it, and its tests.
      duration: Math.max(
        0,
        ...modules.map((m) => {
          const d = m.diagnostic?.() ?? {}
          return ((d.collectDuration ?? 0) + (d.duration ?? 0)) / 1000
        }),
      ),
      setupErrors: modules.flatMap((m) =>
        (m.errors?.() ?? []).map((error) => error.message),
      ),
      // Each describe whose own hook failed (a `beforeAll` or `afterAll`):
      // its error, and the tests it holds, whose laws fail with it (review of
      // #176, F4). A file-level hook's error is the module's, above.
      hooks: modules.flatMap((m) =>
        [...m.children.allSuites()].flatMap((suite) => {
          const errors = suite.errors?.() ?? []
          return errors.length === 0
            ? []
            : [
                {
                  error: errors[0].message,
                  keys: [...suite.children.allTests()].map(
                    (t) => `${m.moduleId} > ${t.fullName}`,
                  ),
                },
              ]
        }),
      ),
      tests,
      unhandled: (result.unhandledErrors ?? []).map((error) =>
        String(error?.message ?? error),
      ),
      rows,
      inputs: importsOf(file, modules, closing),
      readAt: closing.readAt,
      own: closing.own,
      // A child process's log lost lines, so its reads are not all here
      // (child-writes.mjs): the run is not stored (CR-19).
      childLost: closing.childLost === true,
    }
  }

  /**
   * The unit of a run that spun past its call budget, alone or in a batch:
   * a timeout. It ended, so its closing row names what it read, which it is
   * stored under (F-D).
   */
  function spunRun(
    file,
    seconds,
    modules,
    closing = {},
    builtIn,
    spunBy,
    earlyVerdicts,
  ) {
    return {
      file,
      timedOut: true,
      cause: `spin`,
      builtIn,
      // A spun copy keeps the verdicts it recorded before its spin (C
      // 2026-11-24, "A verdict before a cut still kills").
      earlyVerdicts,
      spin: true,
      spunBy,
      seconds,
      inputs: importsOf(file, modules, closing),
      readAt: closing.readAt,
      own: closing.own,
      childLost: closing.childLost === true,
    }
  }

  /**
   * The modules a run of `file` loaded: those Vitest reports it imported,
   * and those its copy evaluated (`loaded`, from the capture's closing row),
   * which include a module that only a mutated branch imports at run time.
   */
  function importsOf(file, modules, closing = {}) {
    return [
      ...[
        ...new Set([
          file,
          ...modules.flatMap((m) =>
            Object.keys(m.diagnostic?.().importDurations ?? {}),
          ),
          ...(closing.loaded ?? []),
        ]),
      ].filter(
        (path) => isAbsolute(path) && !ownHarness(path) && !isRunnerCopy(path),
      ),
      // The files its tests read through fs, each its own input.
      ...Object.keys(closing.readAt ?? {}),
    ]
  }

  /**
   * Many units in one Vitest run. Each item runs in its own copy of its test
   * file, next to the original so that its imports resolve. The worker keeps
   * its environment between copies, and the capture setup gives each copy
   * its own mutant and a fresh module registry. A copy that passes its time
   * limit is cut off: the copies before it keep their results, it is
   * `timedOut`, and the caller reruns the rest. Returns one unit per
   * finished item, in order, and the index of the item that timed out.
   */
  let copyCounter = 0
  let holdCounter = 0
  async function runBatch(context, out, items, seed) {
    const capture = join(out, `run-${process.pid}-${++runCounter}.jsonl`)
    // The retention hook's view of this batch: its own index, and the totals
    // before it (retention-hook.mjs).
    const observed = hook?.begin(context)
    // Each copy is named beside its file, so that its imports resolve as the
    // file's do, and the wrapper's plugin serves its text: nothing is
    // written there.
    const copies = items.map((item) => {
      const copy = posix(
        join(
          dirname(item.file),
          `.oracle-gaps-${process.pid}-${++copyCounter}-${basename(item.file)}`,
        ),
      )
      globalThis.__oracleGapsCopies.set(copy, readFileSync(item.file, `utf8`))
      globalThis.__oracleGapsOrigins.set(copy, item.file)
      return copy
    })
    // A test-only hook (ORACLE_GAPS_TEST_TORN_ROWS, a directory): this batch's
    // watchdog counts its polls there, and its copies hold their closing rows
    // until it has polled twice (capture-setup.mjs). Each batch has its own
    // counter, so batches that run at once do not share one.
    const hold = process.env.ORACLE_GAPS_TEST_TORN_ROWS
      ? join(
          process.env.ORACLE_GAPS_TEST_TORN_ROWS,
          `batch-${process.pid}-${++holdCounter}`,
        )
      : undefined
    if (hold !== undefined) writeWhole(`${hold}.begun`, ``)
    const keyFor = (copy, file) => (key) =>
      key.startsWith(`${copy} > `) ? `${file}${key.slice(copy.length)}` : key
    // A file's test keys, named as its copy names them.
    const inCopy = (copy, file, keys) =>
      keys.map((key) =>
        key.startsWith(`${file} > `) ? `${copy}${key.slice(file.length)}` : key,
      )
    const units = Object.fromEntries(
      copies.map((copy, i) => [
        copy,
        {
          // The original file, by which the copy's tests seed their
          // ambient randomness, as the unmutated runs of the file do.
          file: items[i].file,
          mutant: items[i].mutant ?? null,
          select: items[i].select
            ? inCopy(copy, items[i].file, items[i].select)
            : null,
          stopOnKill: items[i].stopOnKill ?? false,
          ignore: inCopy(copy, items[i].file, items[i].ignore ?? []),
          idleMs: items[i].idleMs ?? null,
          callBudget: items[i].callBudget ?? null,
          idleHorizonMs: items[i].idleHorizonMs ?? null,
        },
      ]),
    )
    const state = {
      childSources: childSources(context),
      reproducibleRoutes: [...reproducibleRoutes],
      mutant: null,
      select: null,
      capture,
      seed,
      seedVariable,
      probeSites,
      units,
      hold,
    }
    context.getRootProject?.().provide(`oracleGaps`, state)
    writeFileSync(join(out, `state.json`), JSON.stringify(state))
    const project = context.getRootProject()
    const started = Date.now()
    const run = context.runTestSpecifications(
      copies.map((copy) => project.createSpecification(copy)),
      false,
    )
    // Test-only fault (ORACLE_GAPS_TEST_REJECT_BATCH=<n>): the n-th batch's
    // run rejects once its copies are in Vitest's state, as a crash would.
    const running = hook ? hook.fault(observed, run) : run
    // The watchdog: each copy writes a starting row when its setup runs and
    // a closing row when it finishes, so the copy that is running is the
    // last that started, or the one after it once that one closed. A copy
    // whose file fails to load never closes, and its turn ends when the next
    // one starts. A copy that passes its file's time limit is cut off.
    // A copy that reported itself idle, or past its call budget, is cut off
    // at once (capture-setup.mjs).
    const idle = new Set()
    const spun = new Set()
    // Each cut copy's spin or idle row: the test it ended and its route.
    const cutRows = new Map()
    const spunBy = new Map()
    // When each copy's spin row was first seen. The budget's throw usually
    // ends the loop and the copy finishes on its own; a copy still running
    // IDLE_MS after it spun swallowed the throw and is cut off.
    const spunAt = new Map()
    const closed = new Set()
    // Each copy's start, as the first poll that reads its start row saw it.
    const startedAt = new Map()
    // What was left of each copy's mutant limit when it started (L15,
    // plan.mjs `leftOf`): a mutant's copies share one budget (`budget`),
    // which each copy's run time spends once it closes.
    const leftAt = new Map()
    const budgetOf = (copy) => items[copies.indexOf(copy)]?.budget
    // The copies Vitest reports finished: passed, failed (a load failure too)
    // or skipped. A copy that never started is not in its state yet.
    const vitestDone = () =>
      new Set(
        (context.state?.getFiles() ?? [])
          .filter((file) =>
            [`pass`, `fail`, `skip`, `todo`].includes(file.result?.state),
          )
          .map((file) => file.filepath),
      )
    // Reads the capture's rows, then returns the copies that are still
    // running: started, and neither closed nor finished by Vitest.
    const watchdogCapture = createCaptureReader(capture)
    const readRows = () => {
      if (!existsSync(capture)) return []
      for (const line of watchdogCapture.read({ partial: true })) {
        const row = JSON.parse(line)
        if (row.started && !startedAt.has(row.file)) {
          startedAt.set(row.file, Date.now())
          const budget = budgetOf(row.file)
          leftAt.set(row.file, budget ? leftOf(budget.spentMs) : Infinity)
        }
        if (row.closed && !closed.has(row.file)) {
          closed.add(row.file)
          const budget = budgetOf(row.file)
          if (budget && startedAt.has(row.file))
            budget.spentMs += Date.now() - startedAt.get(row.file)
        }
        if (row.idle) {
          idle.add(row.file)
          cutRows.set(row.file, row)
        }
        if (row.spin) {
          spun.add(row.file)
          cutRows.set(row.file, row)
          if (!spunAt.has(row.file)) spunAt.set(row.file, Date.now())
        }
      }
      const done = vitestDone()
      return copies.filter(
        (copy) => startedAt.has(copy) && !closed.has(copy) && !done.has(copy),
      )
    }
    let current = 0
    // The cut that ended the running copy, if the watchdog cut it off, and how
    // long the copy had run then.
    let cutCause
    let cutMs
    // The limit the cut copy ran under: its backstop, or what was left of
    // its mutant's limit, the smaller.
    let cutLimitMs
    const beat = heartbeat()
    // Each poll counts itself, after it has read the capture (the hold in
    // capture-setup.mjs waits for two of these). The count is raised by
    // `raiseCount`, an append, which the hold's reads cannot block (#211).
    let timer
    const watchdog = new Promise((resolve) => {
      const poll = () => {
        const running = readRows()
        if (hold !== undefined) raiseCount(`${hold}.polls`)
        // Every copy is accounted for: no copy is still running, and none
        // can start after the run's last copy, so the watchdog is done.
        if (
          running.length === 0 &&
          copies.every((copy) => closed.has(copy) || vitestDone().has(copy))
        )
          return
        // Each running copy is cut by its own state: a spin past the call
        // budget (a count), no progress (a state), then the backstop (a clock).
        // The lowest-indexed running copy is the one reported.
        if (running.length > 0) {
          current = copies.indexOf(running[0])
          beat(
            items[current].label ?? `baseline`,
            items[current].file,
            startedAt.get(running[0]),
          )
        }
        for (const copy of running) {
          const i = copies.indexOf(copy)
          const since = startedAt.get(copy)
          if (Date.now() - (spunAt.get(copy) ?? Infinity) > IDLE_MS)
            cutCause = `spin`
          else if (idle.has(copy)) cutCause = `no progress`
          else if (
            Date.now() - since >
            copyLimitMs(items[i].limitMs, leftAt.get(copy) ?? Infinity)
          )
            cutCause =
              (leftAt.get(copy) ?? Infinity) < items[i].limitMs
                ? `out of time`
                : `backstop`
          if (cutCause !== undefined) {
            current = i
            cutMs = Date.now() - since
            cutLimitMs = copyLimitMs(
              items[i].limitMs,
              leftAt.get(copy) ?? Infinity,
            )
            const budget = budgetOf(copy)
            if (budget) budget.spentMs += cutMs
            return resolve(undefined)
          }
        }
        timer = setTimeout(poll, 50)
      }
      timer = setTimeout(poll, 50)
    })
    // The race sits inside the try below, so a rejected run (a crash, not a cut) still retires its
    // copies and writes its retention line. `raced` tells that apart from a cut, which resolves undefined.
    let result
    let raced = false
    try {
      result = await Promise.race([running, watchdog])
      raced = true
      clearTimeout(timer)
      const seconds = (Date.now() - started) / 1000
      // Each copy's rows, and the copies that skipped their tests because an
      // earlier copy in the batch killed their mutant.
      const skipped = new Set()
      // Each copy's closing row: the files of the modules it evaluated, and the
      // files it read with their hashes.
      const closings = new Map()
      // When each copy began, from its starting row, for the profile.
      const startings = new Map()
      const rowsOf = (partial) => {
        const rows = new Map(copies.map((copy) => [copy, []]))
        closings.clear()
        startings.clear()
        if (existsSync(capture))
          for (const line of captureLines(capture, { partial })) {
            const row = JSON.parse(line)
            const copy = copies.find(
              (c) =>
                posix(row.key ?? ``).startsWith(`${c} > `) ||
                posix(row.file ?? ``) === c,
            )
            if (copy && row.skipped) skipped.add(copy)
            if (copy && row.started) startings.set(copy, row.at)
            if (copy && row.closed) closings.set(copy, row)
            if (copy && row.spin) {
              spun.add(copy)
              cutRows.set(copy, row)
              if (row.key) spunBy.set(copy, row.key)
            }
            if (
              copy &&
              !row.closed &&
              !row.idle &&
              !row.spin &&
              !row.started &&
              !row.early
            )
              rows.get(copy).push(row)
          }
        return rows
      }
      const skippedUnit = (item) => ({ file: item.file, skipped: true })
      // Each copy's own span (ORACLE_GAPS_PROFILE): from its starting row to
      // its closing row, with the tests that ran in it. The copies of a batch
      // run one at a time in one worker, so the spans do not overlap. A copy
      // that started and never closed (its file failed to load, or the batch
      // was cut off in it) has no `ms` and `closed: false`.
      const copySpans = (rows) => {
        if (!profileFile) return
        copies.forEach((copy, i) => {
          const begun = startings.get(copy)
          if (begun === undefined) return
          const ended = closings.get(copy)?.at
          span(`copy`, begun, {
            ms: ended === undefined ? null : ended - begun,
            closed: ended !== undefined,
            file: posix(relativePath(pkg, items[i].file)),
            mutant: items[i].mutant ?? null,
            label: items[i].label ?? `baseline`,
            select: items[i].select?.length ?? null,
            tests: rows
              .get(copy)
              .filter((row) => !row.background && row.state !== `skip`).length,
            skipped: skipped.has(copy),
          })
        })
      }
      if (result === undefined) {
        // Cancelled without waiting; the caller replaces the context (see
        // runUnit).
        running.catch(() => undefined)
        forceCancel(context)
        span(`run`, started, {
          file: `batch`,
          items: items.length,
          timedOut: current,
        })
        // The copies before the one that hung finished: their units come
        // from their capture rows. One that never closed failed to load, and
        // a cut-off run does not say why, so it runs again (`undefined`).
        // A cut-off copy may still be appending its closing row, so the last
        // fragment is dropped (issue #83).
        const rows = rowsOf(true)
        // A count or state cut names the test it ended (`spunBy`): a failing
        // law's cut blocks the mutant, whatever a later copy would kill (lawCut).
        const cutBuiltIn =
          cutCause === `backstop`
            ? undefined
            : cutVerdicts(
                cutRows.get(copies[current]),
                keyFor(copies[current], items[current].file),
              )
        copySpans(rows)
        return {
          units: items.slice(0, current).map((item, i) => {
            if (!closed.has(copies[i])) return undefined
            if (skipped.has(copies[i])) return skippedUnit(item)
            // A copy that ran past its call budget, even one whose throw
            // ended the loop and let it finish, fails bounded work as it
            // stands, when its count cannot follow the clock (a count, not a
            // clock: no confirming run).
            if (spun.has(copies[i]))
              return spunRun(
                item.file,
                seconds,
                [],
                closings.get(copies[i]),
                cutVerdicts(
                  cutRows.get(copies[i]),
                  keyFor(copies[i], item.file),
                ),
                spunBy.has(copies[i])
                  ? keyFor(copies[i], item.file)(spunBy.get(copies[i]))
                  : undefined,
                earlyVerdictsOf(capture, (row) =>
                  posix(row.key ?? ``).startsWith(`${copies[i]} > `),
                ),
              )
            const map = keyFor(copies[i], item.file)
            const own = rows
              .get(copies[i])
              .map((row) => ({ ...row, key: map(row.key) }))
            return {
              file: item.file,
              timedOut: false,
              seconds: seconds / items.length,
              setupErrors: [],
              tests: own
                .filter((row) => !row.background)
                .map((row) => ({
                  key: row.key,
                  fullName: row.key.split(` > `).slice(1).join(` > `),
                  state:
                    row.state === `fail`
                      ? `failed`
                      : row.state === `skip`
                        ? `skipped`
                        : `passed`,
                  message: row.message ?? ``,
                })),
              unhandled: [],
              rows: own.map((row) => [row.key, row]),
              inputs: importsOf(item.file, [], closings.get(copies[i])),
              readAt: closings.get(copies[i])?.readAt,
              own: closings.get(copies[i])?.own,
              childLost: closings.get(copies[i])?.childLost === true,
            }
          }),
          timedOutAt: current,
          cause: cutCause,
          earlyVerdicts: earlyVerdictsOf(capture, (row) =>
            posix(row.key ?? ``).startsWith(`${copies[current]} > `),
          ),
          ...(cutBuiltIn
            ? { builtIn: cutBuiltIn, spunBy: cutBuiltIn[0].key }
            : {}),
          cutMs,
          cutLimitMs,
        }
      }
      // Errors outside any test cannot be attributed to one copy, so the
      // caller runs those items alone.
      if ((result.unhandledErrors ?? []).length > 0)
        return { units: [], unattributed: true }
      const rows = rowsOf(false)
      copySpans(rows)
      span(`run`, started, { file: `batch`, items: items.length })
      return {
        units: items.map((item, i) => {
          const copy = copies[i]
          if (skipped.has(copy)) return skippedUnit(item)
          if (spun.has(copy))
            return spunRun(
              item.file,
              seconds,
              [],
              closings.get(copy),
              cutVerdicts(cutRows.get(copy), keyFor(copy, item.file)),
              spunBy.has(copy)
                ? keyFor(copy, item.file)(spunBy.get(copy))
                : undefined,
              earlyVerdictsOf(capture, (row) =>
                posix(row.key ?? ``).startsWith(`${copy} > `),
              ),
            )
          const map = keyFor(copy, item.file)
          const modules = result.testModules.filter((m) => m.moduleId === copy)
          return {
            file: item.file,
            timedOut: false,
            seconds: Math.max(
              0,
              ...modules.map((m) => (m.diagnostic?.().duration ?? 0) / 1000),
            ),
            setupErrors: modules.flatMap((m) =>
              (m.errors?.() ?? []).map((error) => error.message),
            ),
            tests: modules.flatMap((module) =>
              [...module.children.allTests()].map((testCase) => {
                const testResult = testCase.result()
                return {
                  key: map(`${module.moduleId} > ${testCase.fullName}`),
                  fullName: testCase.fullName,
                  state: testResult.state,
                  message: (testResult.errors ?? [])
                    .map((error) => {
                      const cause = error.cause
                      return cause?.message
                        ? `${cause.name ?? ``}: ${cause.message}`
                        : `${error.name ?? ``}: ${error.message ?? ``}`
                    })
                    .join(`\n`),
                }
              }),
            ),
            unhandled: [],
            rows: rows
              .get(copy)
              .map((row) => [map(row.key), { ...row, key: map(row.key) }]),
            inputs: importsOf(item.file, modules, closings.get(copy)),
            readAt: closings.get(copy)?.readAt,
            own: closings.get(copy)?.own,
            childLost: closings.get(copy)?.childLost === true,
          }
        }),
      }
    } finally {
      for (const copy of copies) {
        globalThis.__oracleGapsCopies.delete(copy)
        globalThis.__oracleGapsOrigins.delete(copy)
      }
      // A run cut off by a hang is still running: its worker may still send
      // updates, so its state is not touched here. Its context is replaced
      // by the caller (replace), which closes it and drops its state.
      clearTimeout(timer)
      const cut = raced && result === undefined
      if (!cut) retireCopies(context, copies)
      await hook?.line(context, observed, copies, cut)
      rmSync(capture, { force: true })
    }
  }

  /**
   * Removes a batch's copies from Vitest's state and from Vite's module
   * graphs once their units are plain data (the register's C entry: the gap
   * CLI keeps no Vitest or Vite state for a mutant copy after the copy's
   * results are plain data). Each copy is a new file. Vitest keeps its path
   * in `filesMap` and `pathsSet`, and the file and test tasks it ran in
   * `idMap`, and Vite keeps a module node, with its transform, per copy.
   * Vitest's `clearFiles` replaces the path's file entry only, and leaves
   * `pathsSet` and the test tasks, so it is not used: each entry is removed.
   * Every map touched is guarded, and a Vitest or Vite whose shape changes
   * throws here rather than leaking quietly. During a run, Vitest holds the
   * run's copies until it ends, so the in-run peak scales with the batch's
   * share of copies, not with the suite.
   */
  function retireCopies(context, copies) {
    const { filesMap, idMap, pathsSet } = context.state ?? {}
    if (
      !(filesMap instanceof Map) ||
      !(idMap instanceof Map) ||
      !(pathsSet instanceof Set)
    )
      throw new Error(
        `oracle-gaps: this Vitest keeps no filesMap, idMap, or pathsSet in its state, so a check cannot retire its copies`,
      )
    // The batch's errors outside any test are plain data in its units now.
    clearErrors(context)
    const gone = new Set(copies)
    for (const [id, task] of idMap)
      if (gone.has(task.file?.filepath ?? task.filepath)) idMap.delete(id)
    for (const copy of copies) {
      filesMap.delete(copy)
      pathsSet.delete(copy)
    }
    retireModules(context.getRootProject().vite, gone)
  }

  /**
   * Drops the errors outside any test that Vitest's state holds once a
   * batch's units are plain data. Vitest clears them when a run starts, but
   * keeps the last run's until the next, so a batch would retain them (the
   * bounded-retention law, `errorsSet`).
   */
  function clearErrors(context) {
    if (typeof context.state?.clearErrors !== `function`)
      throw new Error(
        `oracle-gaps: this Vitest's state has no clearErrors, so a run cannot tell its own errors outside any test`,
      )
    context.state.clearErrors()
  }

  /**
   * Removes the copies' module nodes from every environment's Vite graph.
   * Each node is invalidated through Vite's API (which drops its transform),
   * then removed from the graph's id, url, etag, and file maps, and from its
   * neighbours' import sets. The graph's map shapes are guarded.
   */
  function retireModules(server, gone) {
    const environments = viteEnvironments(server)
    for (const environment of environments) {
      const graph = environment.moduleGraph
      const {
        urlToModuleMap,
        idToModuleMap,
        etagToModuleMap,
        fileToModulesMap,
      } = graph ?? {}
      if (
        !(urlToModuleMap instanceof Map) ||
        !(idToModuleMap instanceof Map) ||
        !(etagToModuleMap instanceof Map) ||
        !(fileToModulesMap instanceof Map) ||
        typeof graph.invalidateModule !== `function`
      )
        throw new Error(
          `oracle-gaps: this Vite's module graph has no id, url, etag, or file maps, so a check cannot retire its copies`,
        )
      for (const copy of gone) {
        for (const mod of fileToModulesMap.get(copy) ?? []) {
          graph.invalidateModule(mod)
          for (const imported of mod.importedModules)
            imported.importers.delete(mod)
          for (const importer of mod.importers)
            importer.importedModules.delete(mod)
          idToModuleMap.delete(mod.id)
          urlToModuleMap.delete(mod.url)
          // Vite keys the etag map by the etag, whose value is the node.
          for (const [etag, node] of etagToModuleMap)
            if (node === mod) etagToModuleMap.delete(etag)
        }
        fileToModulesMap.delete(copy)
      }
    }
  }

  // Vite's environments, each with its module graph. A Vite that exposes none
  // would make the module step a silent no-op, so it throws here.
  function viteEnvironments(server) {
    const environments = Object.values(server?.environments ?? {})
    if (environments.length === 0 || environments.some((e) => !e?.moduleGraph))
      throw new Error(
        `oracle-gaps: this Vitest exposes no Vite environments with module graphs, so a check cannot retire its copies' module nodes`,
      )
    return environments
  }

  // A check, after which each file the session wrote is known by its text.
  async function check(...args) {
    const store = args[1]
    const log = args[2] ?? console.error
    const unstored = () => unrecorded.size > 0
    const kept = {
      get: (id) => (unstored() ? undefined : store.get(id)),
      put: (id, entry) => {
        if (!unstored()) store.put(id, entry)
      },
      flush: () => store.flush?.(),
    }
    try {
      return await checkIn(args[0], kept, ...args.slice(2))
    } finally {
      for (const name of unrecorded)
        log(
          streamLine(
            `note`,
            `plugin ${escapeControls(name)} has a frozen hook object: this check runs cold and stores no unit of it`,
          ),
        )
      // A file the session wrote and then removed (Vite deletes the config it
      // bundles into a temporary file once it has loaded it) is no longer the
      // session's to keep: it is stored as missing, so the removal is not a
      // change that restarts the daemon. An edit that keeps the file in place
      // is still seen, since its hash stays the one taken when it was written
      // (CR-14, and the regression that the write-time hash caused).
      for (const key of wrote)
        if (key.startsWith(`fs:`) && inputHash(key) === `missing`)
          written.set(key, `missing`)
      // The session's hook log, for units that later sessions look up, once
      // it has grown: a put marks the store to be written again, whole.
      if (hookLog.length > hookLogStored && !unstored()) {
        store.put(`hook-log:${hookLogId}`, {
          inputs: [...hookLog],
          unit: null,
        })
        hookLogStored = hookLog.length
      }
    }
  }
  async function checkIn(
    options,
    store,
    log = console.error,
    progress = () => {},
    gone = () => false,
    // The daemon's diagnostic line (its log, daemon.log): a unit a check did
    // not store, and why. Undefined for a cold run, which writes none.
    diag = undefined,
  ) {
    // A check whose caller has gone (a daemon's CLI that checked cold) stops
    // before it writes more into its --out: here, at each phase's end, and
    // after a context warms in place of a cut one (`replace`), the one stretch
    // inside a phase with no running copy to beat.
    const stopIfGone = () => {
      if (gone()) throw new Error(`the check's caller has gone`)
    }
    stopIfGone()
    // Each check hashes every input from its text (fileHashes), and starts
    // with no write of its own.
    hashOf.forget()
    wrote.clear()
    holds.clear()
    shared.clear()
    currentStore = store
    const authored = options.mutants ? loadAuthored(options.mutants) : []
    seedVariable = `${options.envPrefix}_SEED`
    if (options.retiredFirstLimit)
      log(
        `oracle-gaps: note --first-limit is retired: a copy has no first budget, so it changes nothing (deterministic cuts, option A)`,
      )
    if (options.retiredMutantLimit)
      log(
        `oracle-gaps: note --mutant-limit is retired: a mutant's work budget bounds it, so it changes nothing (deterministic cuts, option A)`,
      )
    pulse = {
      log,
      progress,
      every: Number(process.env.ORACLE_GAPS_HEARTBEAT_MS ?? 30_000),
    }
    mkdirSync(options.out, { recursive: true })
    hook?.check(options.out)
    // An earlier run's internal error; a completed check writes the other
    // files of an ending over the earlier ones (ending.mjs).
    rmSync(join(options.out, `error.log`), { force: true })
    // The tests' own output to the process's streams (capture-setup.mjs).
    const testOutput = join(options.out, `test-output.log`)
    rmSync(testOutput, { force: true })
    profileFile = process.env.ORACLE_GAPS_PROFILE
      ? join(options.out, `profile.jsonl`)
      : undefined
    if (profileFile) rmSync(profileFile, { force: true })
    const checkStarted = Date.now()
    let phase = Date.now()
    const endPhase = (name, fields) => {
      span(`phase`, phase, { name, ...fields })
      phase = Date.now()
      stopIfGone()
    }
    // The state file is the fallback for setups that cannot `inject`.
    process.env.ORACLE_GAPS_STATE = join(options.out, `state.json`)
    // Workspace dependencies load from one-file bundles (workspaceBundles),
    // which are part of the settings: a changed dependency warms the
    // contexts again and changes the evidence key.
    const bundles = await workspaceBundles(pkg)
    globalThis.__oracleGapsBundles = bundles
    const settings = {
      testTimeout: options.testTimeout,
      pool: options.pool,
      bail: Number(process.env.ORACLE_GAPS_BAIL ?? 0),
      bundles: [...bundles],
      // The package's Vitest config: the one --config names, or the one
      // Vitest discovers; undefined for none.
      config: options.config ?? discoveredConfig(pkg),
    }
    // A config that does not parse is refused here, with the error, before
    // Vite bundles it: esbuild, which bundles it, prints its own error on
    // the CLI's streams (review of #46, F7).
    if (settings.config !== undefined)
      await fromConfig(0, settings.config, configParses(settings.config))
    // The daemon's test-only hold before the contexts warm: a healthy warm-up
    // made slow, released by the test, never by time.
    await pause(`daemon-warm`)
    // Contexts are warmed again when their settings or the Vite config they
    // loaded changed.
    const configHash = () =>
      sha1(JSON.stringify(configFiles().map((file) => [file, hashOf(file)])))
    if (
      JSON.stringify(settings) !== contextsKey ||
      (contexts.length > 0 && configHash() !== contextsConfig)
    ) {
      await closeContexts()
      for (let i = 0; i < options.contexts; i += 1) {
        contexts.push(await warmContext(settings, i))
        indexOf.set(contexts.at(-1), i)
        hook?.joined(contexts.at(-1))
      }
      contextsKey = JSON.stringify(settings)
      contextsConfig = configHash()
    }
    while (contexts.length < options.contexts) {
      contexts.push(await warmContext(settings, contexts.length))
      indexOf.set(contexts.at(-1), contexts.length - 1)
      hook?.joined(contexts.at(-1))
    }
    endPhase(`warm contexts`, { contexts: contexts.length })
    // The run names the config its contexts loaded, before any refusal that
    // the analysis or the baseline makes.
    log(
      streamLine(
        `config`,
        settings.config ?? `none, Vitest's default discovery`,
      ),
    )
    for (const context of contexts)
      contextSpecs.set(context, await specsOf(context))
    endPhase(`find test files`)

    // 1. The static half (analysis.mjs): instrumented sources, mutants,
    // declarations, and ownership. A broken declaration refuses the run. It
    // runs on the session's analysis thread, and the check beats each time the
    // analysis moves on, as each time it polls a running copy: a daemon whose
    // analysis takes longer than its CLI's bound is working, so its CLI keeps
    // waiting (issue #173). The ownership answers for the selected sources and
    // those of the authored mutants.
    // With no --source, the analysis judges every file an owns entry names.
    const {
      sources,
      instrumented,
      childInstrumented: childCode,
      mutants,
      declarations,
      owned,
      snapshot,
    } = await analysis.analyze(
      {
        pkg,
        sources: options.sources,
        testFiles: [...contextSpecs.get(contexts[0]).keys()],
        asked: authored.map((mutant) => mutant.source),
      },
      progress,
    )
    childInstrumented = childCode
    authoredChildSources.clear()
    childSourceManifests.clear()
    probeSites = mutants.filter((m) => m.probeGuard).map((m) => m.number)
    const previous = [...globalThis.__oracleGapsSchemata.keys()]
    globalThis.__oracleGapsSchemata = instrumented
    invalidateChanged(
      new Set([
        ...previous,
        ...instrumented.keys(),
        ...[...lastServed.values()].flatMap((served) => [...served.keys()]),
      ]),
    )
    endPhase(`static analysis`, { mutants: mutants.length })

    // TypeScript coverage and semantic check for TypeScript oracle files
    // (typecheck.mjs). Its findings are reported as notes, the summary, and
    // results.json; they never refuse or fail the run. Its notes are logged
    // after the baseline lines (below), so the baseline is the first result line.
    const typecheck = typecheckOracleFiles(ts, pkg, [...declarations.keys()], {
      config: options.tsconfig,
    })
    endPhase(`typecheck`, {
      checked: typecheck.checked.length,
      uncovered: typecheck.uncovered.length,
      diagnostics: typecheck.diagnostics.length,
    })

    // The global inputs of every unit.
    const lockfile = lockfileOf(pkg)
    const globalKey = sha1(
      JSON.stringify([
        // The harness is this CLI's capture setup and a wrapper that
        // check.mjs writes, both covered by `ownFiles`; their file names
        // carry the process id, so they are not part of the key.
        [
          ...ownFiles,
          join(pkg, `package.json`),
          ...configFiles(),
          ...(lockfile ? [lockfile] : []),
        ]
          .sort()
          .map((file) => [file, hashOf(file)]),
        // What Vitest, Vite, and the config read while Vitest loaded and the
        // contexts warmed (warmReads), each by its value at that read: the
        // contexts were warmed on that text, so a file edited since is keyed
        // by what the run used, and the next check, which finds the file
        // changed, computes it again (CR-4). A variable is read now.
        [...warmReads]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, hash]) => [
            key,
            key.startsWith(`env:`) ? servedHash(key) : hash,
          ]),
        process.version,
        options.seed ?? null,
        // The seed variable's name is `${envPrefix}_SEED`: a test reads it, so
        // a unit under another prefix is another unit (R7, 2026-12-04).
        options.envPrefix,
        settings,
        // A run cut off under one limit may end under a longer one.
        options.hangLimit,
      ]),
    )
    // How the evidence was produced: units reused and computed, runs cut off
    // at their time limit or for idleness (of them, `idle`), items rerun
    // after a cut-off batch, and mutants that changed no value and so needed
    // no run. Under the retention test hook only (README "Test hooks"), also
    // the computed units that ended without a cut (`ran`), for the e2e
    // oracle: `cut` counts copies cut off, while a copy that spun past its
    // call budget and then ended is timed out with no cut, so `computed - cut`
    // is no count of runs. A normal run's report has no `ran`.
    const evidence = {
      reused: 0,
      computed: 0,
      ...(hook ? { ran: 0 } : {}),
      cut: 0,
      idle: 0,
      spin: 0,
      rerun: 0,
      unchanged: 0,
      // Copies past their mutant's work budget (each a timeout).
      budget: 0,
      // Under `--audit-reuse`: the mutants judged again from fresh runs, and
      // those whose stored runs gave another outcome (id, stored, computed).
      ...(options.auditReuse === undefined ? {} : { audited: 0, differed: [] }),
    }
    // The mutants that a stored run judged in this check (`unitsBatch`), the
    // ones the reuse audit can judge again.
    const reusedFor = new Set()
    // The stale-run hook (staleRun) acts only while the audit judges every
    // reused mutant again, so no outcome it reads stale reaches the report.
    const staleRuns =
      process.env.ORACLE_GAPS_TEST_STALE_RUNS === `1` &&
      options.auditReuse === 1
    // Each file's imports in its unmutated run. A run that timed out reports
    // none, so it is stored under these: a mutant changes no import.
    const fileInputs = new Map()
    // The tests whose verdicts cannot stop a run (see `ignoredIn`) are part
    // of a unit's id: they change which tests run.
    const idOf = (file, spec, select, ignore = []) =>
      sha1(JSON.stringify([globalKey, file, spec, select ?? null, ignore]))
    // A run is reused when every input of one of its stored versions is
    // unchanged; undoing an edit finds the version from before it.
    const lookup = (id, index) =>
      store
        .get(id)
        ?.variants.find((variant) =>
          variant.inputs.every(
            ([path, hash]) => servedHash(path, index) === hash,
          ),
        )
    // A run starts from the current text of its files' known inputs (their
    // unmutated runs' modules): one that changed since the context read it,
    // also during this check, is invalidated first. Returns their hashes at
    // the start.
    function startIn(context, files) {
      const index = indexOf.get(context)
      const known = [
        ...new Set(files.flatMap((file) => fileInputs.get(file) ?? [])),
      ]
      invalidateChanged(known, context)
      return new Map(known.map((path) => [path, servedHash(path, index)]))
    }
    // Records what a settled run read in its context's ledger, so the next
    // check invalidates any of it that changes, and returns the inputs to
    // store the run under: each path with the hash of the text the run read,
    // a file's from the copy's first read of it (`readAt`), a module's from
    // its context's transform of it, or else its hash at the start, or now.
    // A path that changed while the run ran is invalidated, and the run is
    // not stored (undefined); nor is a run with no known input. `label` names
    // the unit in the diagnostic line (`diag`) of a run that is not stored.
    // `own` is the run's own output (capture-setup.mjs): a path its tree
    // created or copied is no input when the run read it absent, and so is a
    // directory it made entries in (law 9, own outputs are not inputs). A path
    // present when read, which the run then changed, is still an input.
    function settleIn(
      context,
      started,
      given,
      runReadAt = {},
      label,
      own = [],
    ) {
      const index = indexOf.get(context)
      const served = servedBy(index)
      const loads = globalThis.__oracleGapsLoads[index]
      const owned = (path) =>
        own.some((root) => path === root || path.startsWith(`${root}/`))
      const runPaths = given.filter((key) => {
        const path = key.slice(key.indexOf(`:`) + 1)
        const absent = (runReadAt[key] ?? started.get(key)) === `missing`
        if (/^(fs|stat|statx|dir|dirs):/.test(key) && absent && owned(path))
          return false
        if (
          /^(dir|dirs):/.test(key) &&
          own.some((root) => root.startsWith(`${path}/`))
        )
          return false
        return true
      })
      let stable = runPaths.length > 0
      const moved = []
      // What the config's plugins have read so far, each with its hash from
      // its read: the run may have read through any of it (see hookReads).
      // A variable that the CLI set (`wrote`) is its own output, which a
      // copy may read too (the harness's fallback read of ORACLE_GAPS_STATE).
      const hooks = `hooks:${hookLogId}:${hookLog.length}`
      const paths = [...new Set([...runPaths, hooks])].filter(
        (path) => !(path.startsWith(`env:`) && wrote.has(path)),
      )
      const readAt = { [hooks]: `held`, ...runReadAt }
      const inputs = paths.map((path) => {
        const now = servedHash(path, index)
        const hash =
          readAt[path] ?? loads?.get(path) ?? started.get(path) ?? now
        const read = served.get(path) ?? hash
        // The context may hold other text than the path's text now.
        if (read !== now || hash !== now) {
          context.invalidateFile(posix(path))
          loads?.delete(path)
        }
        if (hash !== now) {
          stable = false
          moved.push(
            `${path} read at ${hash.slice(0, 12)}, at check end ${now.slice(0, 12)}`,
          )
        }
        served.set(path, now)
        return [path, hash]
      })
      if (!stable && label !== undefined && diag !== undefined)
        diag(
          `oracle-gaps: note unit ${label} is not stored: ${
            moved.length > 0
              ? `an input moved during its run: ${moved.join(`; `)}`
              : `it read no input`
          }`,
        )
      return stable ? inputs : undefined
    }
    // The name a diagnostic line gives a unit: its file, spec and select.
    const labelOf = (file, spec, select) =>
      `${relativeWithin(pkg, file) ?? posix(file)} spec ${spec} select ${JSON.stringify(select ?? null)}`
    // A unit cut by the wall clock is not stored: a rerun on another machine
    // can finish it, so the daemon reruns it rather than reuse a backstop
    // decision (M, 2026-11-23; I8, I12). A count or state cut is stored.
    // A unit is stored without the hashes of what its copy read (`readAt`),
    // which only its settling used: the stored inputs hold them.
    const remember = (id, { readAt, own, ...unit }, inputs) => {
      if (!inputs) return
      const entry = { inputs: sharedInputs(inputs), unit }
      hook?.stored(entry)
      if (!cutByTime(unit)) store.put(id, entry)
    }
    // A unit's inputs with those that many units read alike (see
    // sharedHolds) moved into one stored set, which the unit names.
    const sharedInputs = (inputs) => {
      const common = []
      const own = []
      for (const input of inputs)
        (input[0].startsWith(`env:`) || input[0].includes(`/node_modules/`)
          ? common
          : own
        ).push(input)
      if (common.length < 2) return inputs
      // In one order, so the copies of a file, which read the same modules
      // in different orders, name one set.
      common.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      const path = `shared:${sha1(JSON.stringify(common))}`
      if (!store.get(path)) store.put(path, { inputs: common, unit: null })
      return [...own, [path, `held`]]
    }
    // A batch run in a slot's context, with the inputs to store each item
    // under: the modules its file's unmutated run read, and those its copy
    // loaded beyond them, as a mutated branch can import a module.
    async function batchIn(slot, items) {
      const { context } = slot
      const started = startIn(
        context,
        items.map(({ file }) => file),
      )
      const batch = await runBatch(
        context,
        options.out,
        items,
        options.seed ?? null,
      )
      const inputs = items.map(({ file, spec, select }, k) =>
        // A unit whose child log lost lines is not stored (CR-19).
        batch.units[k]?.childLost
          ? undefined
          : settleIn(
              context,
              started,
              [
                ...new Set([
                  ...(fileInputs.get(file) ?? []),
                  ...(batch.units[k]?.inputs ?? []),
                ]),
              ],
              batch.units[k]?.readAt,
              batch.units[k] && !batch.units[k].skipped
                ? labelOf(file, spec, select)
                : undefined,
              batch.units[k]?.own,
            ),
      )
      return { ...batch, inputs }
    }
    // A unit that depends on more than its inputs is not kept (`keep`).
    async function unit(context, file, spec, keep, runOptions = {}) {
      const index = indexOf.get(context)
      const id = idOf(file, spec, runOptions.select, runOptions.ignore)
      const looked = Date.now()
      const valid = lookup(id, index)
      span(`lookup`, looked, {
        file: baseOf(file),
        spec,
        hit: Boolean(valid),
      })
      if (valid) {
        evidence.reused += 1
        if (spec.startsWith(`unmutated:`) && valid.unit.inputs)
          fileInputs.set(file, valid.unit.inputs)
        return valid.unit
      }
      const started = startIn(context, [file])
      const result = await runUnit(context, options.out, file, {
        seed: options.seed ?? null,
        ...runOptions,
      })
      evidence.computed += 1
      if (result.timedOut) evidence.cut += 1
      else if (hook) evidence.ran += 1
      // A run cut off keeps its file's known inputs and any it named itself
      // (third review of #55, F-D).
      const paths = result.timedOut
        ? [
            ...new Set([
              ...(fileInputs.get(file) ?? []),
              ...(result.inputs ?? []),
            ]),
          ]
        : result.inputs
      if (!result.timedOut && spec.startsWith(`unmutated:`))
        fileInputs.set(file, result.inputs)
      if (paths) {
        // A run whose child log lost lines is not stored (CR-19).
        const inputs = result.childLost
          ? undefined
          : settleIn(
              context,
              started,
              paths,
              result.readAt,
              keep && !result.skipped
                ? labelOf(file, spec, runOptions.select)
                : undefined,
              result.own,
            )
        if (keep) remember(id, result, inputs)
      }
      return result
    }
    // Units for many requests at once. Each is looked up first; the rest run
    // as one batch (runBatch). A batch cut off (a copy's backstop, idleness,
    // or a spin) settles that copy as cut, with its cause and the built-in
    // verdict of a cut by count or state, and reruns the rest in a fresh
    // context; a batch with
    // errors outside any test runs its items alone. `needed` says, from the
    // units found so far, whether a request must still run; a request that
    // need not run, gets no unit; a copy that skipped its tests gets a
    // skipped marker, which its caller runs again (runOwners).
    // A profile row for one copy (ORACLE_GAPS_PROFILE): its mutant, its file's
    // measured time, its limit, the cause that ended it or `completed`, and its
    // duration.
    const copyRow = (request, { cause, durationMs }) =>
      appendFileSync(
        profileFile,
        `${JSON.stringify({
          kind: `copy`,
          mutant: request.label,
          file: baseOf(request.file),
          cause,
          fileMs: Math.round((fileSeconds.get(request.file) ?? 0) * 1000),
          limitMs: request.limitMs,
          durationMs,
        })}\n`,
      )
    async function unitsBatch(slot, requests, needed = () => true) {
      const index = indexOf.get(slot.context)
      const got = new Array(requests.length)
      let rest = []
      const settle = (request, u, inputs) => {
        if (u.skipped) return
        got[request.i] = u
        remember(request.id, u, inputs)
        evidence.computed += 1
      }
      // The mutants (by their limit's budget) with a copy that runs: a later
      // copy of theirs is not looked up, since what is left of its limit is
      // known only once the earlier one ran (L15).
      const running = new Set()
      requests.forEach((request, i) => {
        const id = idOf(
          request.file,
          request.spec,
          request.select,
          request.ignore,
        )
        // A fresh request (the reuse audit's) is run, never looked up.
        const found =
          request.fresh || running.has(request.budget)
            ? undefined
            : lookup(id, index)
        // A stored copy counts as it ran: it is reused only when it fits what
        // is left of its mutant's limit (plan.mjs `storedFits`).
        const valid =
          found &&
          (request.budget === undefined ||
            storedFits(found.unit, leftOf(request.budget.spentMs)) === `reuse`)
            ? found
            : undefined
        if (valid) {
          evidence.reused += 1
          if (request.st) reusedFor.add(request.st)
          if (request.budget) request.budget.spentMs += spentBy(valid.unit)
          got[i] = staleRuns ? staleRun(request, valid.unit) : valid.unit
        } else {
          if (request.budget) running.add(request.budget)
          rest.push({ ...request, i, id })
        }
      })
      for (;;) {
        rest = rest.filter((r) => needed(r, got))
        // A copy whose mutant has no time left is cut by the mutant limit
        // without running (L15); the cut is not stored.
        for (const r of rest)
          if (r.budget && leftOf(r.budget.spentMs) === 0)
            got[r.i] = {
              file: r.file,
              timedOut: true,
              seconds: 0,
              cause: `out of time`,
            }
        rest = rest.filter((r) => got[r.i] === undefined)
        if (rest.length === 0) break
        const batch = await batchIn(slot, rest)
        if (batch.unattributed) {
          for (const r of rest)
            if (needed(r, got)) got[r.i] = await runAlone(slot, r)
          break
        }
        batch.units.forEach((u, k) => {
          if (u === undefined) return
          // A skipped copy keeps its marker, so the caller can run it again.
          got[rest[k].i] = u
          if (u.skipped) return
          if (u.cause === `spin`) evidence.spin += 1
          remember(rest[k].id, u, batch.inputs[k])
          evidence.computed += 1
          // A copy that spun past its call budget is timed out, as `unit`
          // counts it: it did not end without a cut.
          if (hook && !u.timedOut) evidence.ran += 1
        })
        // Per-copy rows for ORACLE_GAPS_PROFILE: each copy's cut or completion,
        // with its file's measured time and its limit, to see what a cut was.
        if (profileFile)
          batch.units.forEach((u, k) => {
            if (u === undefined || u.skipped) return
            copyRow(rest[k], {
              cause: u.cause ?? `completed`,
              durationMs: Math.round(u.seconds * 1000),
            })
          })
        if (batch.timedOutAt === undefined) break
        // A copy cut off by its backstop, for idleness, or for spinning is a
        // cut as it stands: a count or a state decides its built-in verdict, and
        // no clock decides a kill (deterministic cuts).
        const hung = rest[batch.timedOutAt]
        if (profileFile)
          copyRow(hung, { cause: batch.cause, durationMs: batch.cutMs })
        evidence.cut += 1
        if (batch.cause === `no progress`) evidence.idle += 1
        if (batch.cause === `spin`) evidence.spin += 1
        await replace(slot)
        // A count or state cut (a spin, or no progress) is a built-in kill for its
        // copy alone; only a wall-clock cut ends the mutant's copies (cutByTime).
        settle(
          hung,
          {
            file: hung.file,
            timedOut: true,
            // The limit it was cut at (plan.mjs `spentBy`).
            seconds: (batch.cutLimitMs ?? hung.limitMs) / 1000,
            cause: batch.cause,
            earlyVerdicts: batch.earlyVerdicts,
            ...(batch.builtIn
              ? { builtIn: batch.builtIn, spunBy: batch.spunBy }
              : {}),
          },
          batch.inputs[batch.timedOutAt],
        )
        rest = [
          ...rest.slice(0, batch.timedOutAt).filter((_, k) => !batch.units[k]),
          ...rest.slice(batch.timedOutAt + 1),
        ]
        evidence.rerun += rest.length
      }
      return got
    }
    // A request run alone in the slot's context: a copy that a batch did not
    // judge, or one whose errors outside any test cannot be attributed.
    async function runAlone(slot, r, keep = true) {
      // What is left of its mutant's limit (L15).
      const left = r.budget ? leftOf(r.budget.spentMs) : Infinity
      const u = await unit(slot.context, r.file, r.spec, keep, {
        label: r.label,
        mutant: r.mutant,
        select: r.select,
        stopOnKill: r.stopOnKill,
        ignore: r.ignore,
        limitMs: copyLimitMs(r.limitMs, left),
        callBudget: r.callBudget,
      })
      if (u.timedOut && u.cause === `backstop` && left < r.limitMs) {
        u.cause = `out of time`
        u.seconds = left / 1000
      }
      if (r.budget) r.budget.spentMs += spentBy(u)
      if (u.cause === `spin`) evidence.spin += 1
      if (u.timedOut) await replace(slot)
      return u
    }
    const vitest = contexts[0]
    const fileSpecs = new Map(contextSpecs.get(vitest))
    const relative = (file) => relativeWithin(pkg, file) ?? posix(file)
    const oracleFiles = new Set(declarations.keys())
    const runIdentity = identityOf(
      { ...options, sources },
      authored,
      [...fileSpecs.keys()],
      oracleFiles.size,
    )
    const fileOf = (key) => key.split(` > `)[0]

    // 2. Two unmutated runs of each file, split across the contexts. A file
    // that fails with no mutant active is left out of the report: it cannot
    // detect anything, and it may read source text that instrumentation
    // changes. Each file's unmutated duration sets a mutant run's time limit.
    const fileSeconds = new Map()
    // The most mutation-helper calls a file's unmutated tests made (filled once
    // the baseline has run, below): the call budget is a hundred times this.
    let mostCalls = new Map()
    const callBudgetFor = (file) => callBudget(mostCalls.get(file))
    // A copy's wall-clock backstop reports a gap and never decides a kill (M
    // 2026-11-23, "Backstops are fine, set high"). Its limit is the base,
    // `--hang-limit` (args.mjs BACKSTOP_BASE_MS, 60 s), plus 300 times the file's
    // unmutated seconds: the file's time at a scale of 100, the call budget over
    // the most calls (C 2026-11-30, "The backstop's margin is 3x over the legal
    // maximum"). The budget is 100 times the most calls, or the floor (plan.mjs CALL_FLOOR) when that is
    // larger. At 1,000 calls or more, a legal copy makes at most 100 times the
    // file's calls, so it takes about 100 times the file's call time if its calls
    // cost what they did unmutated, which 300 times the file's time covers. Below
    // 1,000 calls the floor lets a legal copy make up to 100,000 calls, more than
    // 100 times the file's: a file under about 333 calls can have a legal copy past
    // this backstop. No finite limit avoids such a band, since the call budget
    // counts calls and not the time between them, so the band is accepted (M
    // 2026-12-02, "The backstop band is accepted"): a copy past the backstop is cut
    // as a gap, never a kill. Scaling by the budget over the most calls, uncapped,
    // gave a 0.1 s file with one call a 30,060 s backstop. Mutant copies have this
    // one backstop. Vitest's per-test limit is separate and stays at its 65 s
    // default (M 2026-11-30): a copy whose test passes it is cut by Vitest and is a
    // gap, never a kill.
    const limitFor = (file) =>
      backstopMs(options.hangLimit, fileSeconds.get(file))
    // A mutant's work budget (maintainer disposition G1, option A): the larger of
    // the floor (plan.mjs WORK_FLOOR) and ten times its owner files' unmutated work, in site
    // evaluations, each file counted by its most-working unmutated test.
    const workBudgetOf = (files) =>
      workBudget(files.map((file) => mostCalls.get(file)))
    // A run cut off is still running, so its context is replaced; closing
    // it stops the worker.
    const replace = async (slot) => {
      const started = Date.now()
      await closeWithin(slot.context, `slot ${slot.index}`)
      const replaced = slot.context
      // The daemon's test-only hold before the replacement warms: a slow
      // config load mid-phase, released by the test, never by time.
      await pause(`daemon-replace`)
      const next = await warmContext(settings, slot.index)
      const specs = await specsOf(next)
      // One synchronous step: the replaced context leaves every map keyed by it and the new one joins them,
      // with the contexts array, so no reader (and no measurement) sees the registry and the array disagree.
      indexOf.delete(replaced)
      contextSpecs.delete(replaced)
      indexOf.set(next, slot.index)
      contextSpecs.set(next, specs)
      contexts[slot.index] = next
      slot.context = next
      hook?.joined(next)
      span(`replace context`, started, { slot: slot.index })
      stopIfGone()
    }
    // Each context's share of a phase, at once. The phase goes on only once
    // every share has ended, even when one throws (a check whose caller has
    // gone), so no share of this check still runs beside the daemon's next.
    const eachSlot = async (share) => {
      const ends = await Promise.allSettled(contexts.map(share))
      for (const end of ends) if (end.status === `rejected`) throw end.reason
      return ends.map((end) => end.value)
    }
    // Each file's last measured run time, in seconds, from the first pass.
    const lastSeconds = new Map()
    // What an item of a pass is expected to take, for the order of the work
    // only (schedule.mjs): the file's run time in the first pass, else its
    // newest stored run's, else unknown; a file's selection checks, that time
    // for each of them.
    const expectedSeconds = (pass) => (item) => {
      const seconds =
        lastSeconds.get(item.file) ??
        store.get(idOf(item.file, `unmutated:${pass}`))?.variants[0]?.unit
          ?.seconds
      return seconds
    }
    // One pass over the contexts: each file run unmutated. A free context
    // takes the next file, so none waits while work does; the results keep
    // the files' order (runPacked).
    const runAcross = async (files, pass) => {
      const done = await runPacked(
        files.map((file) => ({ file })),
        contexts.map((_, index) => index),
        // A check whose caller has gone starts no more work: each item
        // still queued ends at once, and the pass rejects.
        (item, index) => {
          stopIfGone()
          return unit(contexts[index], item.file, `unmutated:${pass}`, true)
        },
        expectedSeconds(pass),
      )
      const { units, rows, failed, failing, passing } = passOf([
        done.slice(0, files.length),
      ])
      for (const u of units) {
        fileSeconds.set(
          u.file,
          Math.max(fileSeconds.get(u.file) ?? 0, u.duration ?? 0),
        )
        lastSeconds.set(u.file, u.seconds)
      }
      return {
        rows,
        units,
        failed,
        failing,
        passing,
        seconds: Math.max(0, ...units.map((u) => u.seconds)),
      }
    }
    const ownershipOf = (mutant) => owned.at(mutant.source, mutant.position)
    const ownersOf = (mutant) => ownershipOf(mutant).owners
    // Keys are numbered over every mutant before the selection (report.mjs).
    let queue = keyAndSelect(mutants, { ...options, sources })
    // Each authored mutant the run selects (every one without --only), with
    // its patched copy, or none where its edit does not apply.
    let chosen = authored
      .filter(
        (mutant) =>
          !options.only ||
          options.only.has(`authored:${mutant.id}`) ||
          options.only.has(authoredKey(mutant.source, mutant.id)),
      )
      .map((mutant) => {
        const path = realpathSync(join(pkg, mutant.source))
        return {
          mutant,
          path,
          patched: applyAuthored(readFileSync(path, `utf8`), mutant),
        }
      })
    // With --diff-base, the run judges only the mutants, operator and
    // authored, on lines changed since its commit, and says how many of the
    // run's mutants those are; the baseline is the run's without it.
    const diffs = new Map()
    // A mutant is on a changed line when any line from its first to its last
    // is in the diff (law 16).
    const inDiff = (source, line, endLine = line) => {
      if (!options.diffBase) return undefined
      if (!diffs.has(source))
        diffs.set(source, diffLines(pkg, options.diffBase, source))
      const changed = diffs.get(source)
      for (let at = line; at <= endLine; at += 1)
        if (changed.has(at)) return true
      return false
    }
    // With --no-mutants the oracles run once and no mutant is judged: an
    // option that selects mutants changes nothing, the baseline included
    // (decision by Kyle Mathews, 2026-12-17).
    if (options.noMutants) {
      queue = []
      chosen = []
    }
    const selecting = !options.noMutants
    // A selection says what it selected: `--gaps-of` the earlier check's
    // gaps, and any name that is no mutant of this run (a mistyped key, or a
    // gap whose code the fix removed), so a run that judges fewer than were
    // named says so.
    if (selecting && options.gapsOf)
      log(
        streamLine(
          `note`,
          `--gaps-of ${escapeControls(options.gapsOf.dir)}: that check reported ${options.gapsOf.count} gaps, and this run selects them by their keys`,
        ),
      )
    if (selecting && options.only) {
      const known = new Set([
        ...mutants.flatMap((mutant) => [mutant.id, mutant.key]),
        ...authored.flatMap((mutant) => [
          `authored:${mutant.id}`,
          authoredKey(mutant.source, mutant.id),
        ]),
      ])
      const unknown = [...options.only].filter((name) => !known.has(name))
      if (unknown.length > 0)
        log(
          streamLine(
            `note`,
            `${unknown.length} of the selected names are no mutant of this run, so it does not judge them: ${unknown
              .slice(0, 10)
              .map((name) => escapeControls(name))
              .join(
                `, `,
              )}${unknown.length > 10 ? `, and ${unknown.length - 10} more` : ``}`,
          ),
        )
    }
    // The first pass runs the owners of the code the run judges, and of the
    // mutants it selects, operator and authored (plan.mjs `firstPassOwners`),
    // before `--diff-base` narrows them: that option judges fewer mutants on
    // the same baseline (law 16).
    const owners = firstPassOwners({
      oracleFiles,
      sourced: options.sources !== undefined,
      only: selecting && options.only !== undefined,
      sourceOwners: sourceOwnersOf(snapshot, sources),
      mutantOwners: new Set([
        ...queue.flatMap((mutant) => [...ownersOf(mutant)]),
        ...chosen.flatMap(({ mutant, patched }) =>
          patched ? [...owned.at(mutant.source, patched.position).owners] : [],
        ),
      ]),
    })
    let judgedOnly
    if (selecting && options.diffBase) {
      for (const mutant of queue)
        mutant.inDiff = inDiff(mutant.source, mutant.line, mutant.endLine)
      const all = queue.length + chosen.length
      queue = queue.filter((mutant) => mutant.inDiff)
      // An authored mutant that does not apply has no line, and every run
      // reports it (law 16: it runs nothing, and it is a gap under law 5).
      chosen = chosen.filter(
        ({ mutant, patched }) =>
          patched === undefined ||
          inDiff(mutant.source, patched.line, patched.endLine),
      )
      judgedOnly = diffNote(
        options.diffBase,
        queue.length +
          chosen.filter(({ patched }) => patched !== undefined).length,
        all,
      )
      log(streamLine(`note`, judgedOnly))
    }
    // The ordinary files run only with --ordinary (plan.mjs `firstPassFiles`).
    const firstFiles = firstPassFiles({
      testFiles: [...fileSpecs.keys()],
      oracleFiles,
      owners,
      ordinary: Boolean(options.ordinary),
    })
    // The note of --no-mutants leads the summary too (`judgedOnly`), so a
    // report with no gaps does not read as a full check.
    if (options.noMutants) {
      judgedOnly = `--no-mutants: the oracles run once, and no mutant tests their coverage`
      log(streamLine(`note`, judgedOnly))
    }
    const first = await runAcross(firstFiles, 1)
    endPhase(`unmutated pass 1`, { files: firstFiles.length })
    if (profileFile)
      for (const [key, row] of first.rows)
        if (row.histories)
          span(`baseline histories`, Date.now(), {
            key,
            histories: row.histories,
            sites: row.siteHistories,
          })
    // The baseline first: each test file's result, a failing test's error,
    // law, and counterexample, and its replay; then each failing law of an
    // oracle file, or the file when it failed outside its tests, with the
    // step that unblocks it (G13).
    const outsideTests = (file) => first.failing.get(file)?.[0] === file
    const baselineFiles = firstFiles.map((file) => {
      const tests = first.units.find((u) => u.file === file)?.tests ?? []
      // Its failing laws, by file and test names: none for a broken file.
      const laws = outsideTests(file)
        ? []
        : (first.failing.get(file) ?? []).map((key) => {
            const t = tests.find((x) => x.key === key)
            return [relative(file), ...(t.names ?? [t.fullName])].join(` > `)
          })
      return {
        file: relative(file),
        ordinary: !oracleFiles.has(file),
        // A failing oracle file replays only when it owns a function (law 3).
        replays: !oracleFiles.has(file) || owned.ownsFunction(file),
        failure: first.failed.get(file),
        ...(first.failed.has(file) ? { laws } : {}),
        tests,
      }
    })
    for (const line of [
      ...baselineLines(baselineFiles, options.config),
      verdictLine(baselineFiles),
      ...blockedLines(baselineFiles),
    ])
      log(line)
    for (const line of typecheck.notes) log(line)
    // A failing law judges nothing, so it is left out per test, as a
    // nondeterministic test is, and its file's passing tests still judge the
    // mutants the file owns; a mutant with no passing owner test is blocked,
    // and the report is provisional (maintainer decision "Block per law",
    // 2026-11-18, which replaces the file-level block of disposition G5 and
    // of the v20 freeze's decision 2; Vitest's model: a failing baseline does
    // not stop the run). An oracle file that failed outside its tests, and a
    // failing ordinary file, are left out and do not run again; an ordinary
    // file runs again only with --ordinary.
    const provisional = [...first.failed.keys()].some((file) =>
      oracleFiles.has(file),
    )
    const excluded = [...first.failed.keys()].filter(
      (file) => !oracleFiles.has(file),
    )
    if (excluded.length > 0)
      log(
        streamLine(
          `note`,
          `left out, failing with no mutant active: ${excluded.join(`, `)}`,
        ),
      )
    const files = judgingFiles({
      files: firstFiles,
      oracleFiles,
      failed: new Set(first.failed.keys()),
      broken: new Set(firstFiles.filter(outsideTests)),
      ordinary: Boolean(options.ordinary),
    })
    for (const file of firstFiles)
      if (!files.includes(file)) {
        fileSpecs.delete(file)
        for (const key of [...first.rows.keys()])
          if (fileOf(key) === file) first.rows.delete(key)
      }
    // A mutant's copies of an owner file run only the tests that reached its
    // site in the first pass, named histories before generated units and the
    // fastest first, in chunks (plan.mjs `judgeSequence`; L3 and the order,
    // decisions by Kyle Mathews, 2026-12-17). A kill by a chunk stands only
    // when the chunk, run with no mutant active, reproduces what its tests
    // recorded when the whole file ran: a test can depend on state that a
    // left-out test set. Otherwise the mutant runs again by the earlier
    // rule: every test from the first one that reached its site, when those
    // reproduce, or else the whole file.
    const selectionOf = (file, keys) => {
      if (keys.some((k) => k === `${file} > (background)`)) return null
      const all = [...first.rows.keys()].filter(
        (k) => fileOf(k) === file && !first.rows.get(k).background,
      )
      const reaching = new Set(keys)
      const at = all.findIndex((k) => reaching.has(k))
      return at <= 0 ? null : all.slice(at)
    }
    const selectionId = (file, selection) => `${file}\0${selection.join(`\0`)}`
    const reproduces = (selection, run) => {
      const rows = new Map(run.rows ?? [])
      return (
        !run.timedOut &&
        // A failing law in the selection fails as it did with no mutant
        // active, and judges nothing.
        outcomeOf([run], new Set([...first.failing.values()].flat()))
          .outcome === `survived` &&
        // Its work too, which a work bound judges (classify.mjs): a skipped
        // test that warmed a cache leaves a later test more to do.
        selection.every(
          (k) =>
            rows.get(k)?.hash === first.rows.get(k)?.hash &&
            rows.get(k)?.observed === first.rows.get(k)?.observed &&
            rows.get(k)?.calls === first.rows.get(k)?.calls,
        )
      )
    }
    const selectionRuns = new Map()
    // A selection of a file run once with no mutant active, however many
    // mutants ask.
    const selectionRun = (slot, file, selection) => {
      const id = selectionId(file, selection)
      if (!selectionRuns.has(id))
        selectionRuns.set(
          id,
          (async () => {
            const run = await unit(slot.context, file, `selected`, true, {
              select: selection,
              limitMs: limitFor(file),
            })
            if (run.timedOut) await replace(slot)
            return run
          })(),
        )
      return selectionRuns.get(id)
    }
    // Whether the earlier rule's selection reproduces its first-pass records:
    // it judges survivors too, whose work and observations it compares.
    const checkedSelection = async (slot, file, selection) =>
      reproduces(selection, await selectionRun(slot, file, selection))
    // Whether a chunk's kill stands: the chunk's tests pass, run alone with
    // no mutant active, so the kill is the mutant's and not a left-out
    // test's missing setup (decision by Kyle Mathews, 2026-12-17). Their
    // work may differ from the full run's (a cache that an earlier test warmed),
    // which judges no kill here.
    const confirmsKill = async (slot, file, selection) => {
      const run = await selectionRun(slot, file, selection)
      return (
        !run.timedOut &&
        outcomeOf([run], new Set([...first.failing.values()].flat()))
          .outcome === `survived`
      )
    }
    // Each file's tests in file order, with their unmutated times.
    const testsIn = new Map()
    for (const [key, row] of first.rows)
      if (!row.background) {
        const file = fileOf(key)
        if (!testsIn.has(file)) testsIn.set(file, [])
        testsIn.get(file).push({ key, ms: row.ms ?? 0 })
      }
    // A mutant's copies of one file: its reaching tests in chunks, or the
    // whole file (a null selection) when the file's load reached its site.
    const sequenceOf = (file, keys) =>
      judgeSequence({
        tests: testsIn.get(file) ?? [],
        reaching: keys.filter((key) => fileOf(key) === file),
        background: keys.includes(`${file} > (background)`),
      }) ?? [null]
    // With --no-mutants there is nothing to judge, so no second observation.
    const second = options.noMutants
      ? { ...first, seconds: 0 }
      : await runAcross(files, 2)
    endPhase(`unmutated pass 2`, { files: files.length })
    const baseline = baselineOf(
      first.rows,
      second.rows,
      [...first.failing.values()].flat(),
    )
    const { nondeterministic } = baseline
    // A nondeterministic test and a failing law judge nothing, so their
    // verdicts must not stop a run at its first kill: a later test of the
    // file may decide.
    const ignoredIn = (file) =>
      [...baseline.leftOut].filter((key) => fileOf(key) === file).sort()
    // The mutants that change a value somewhere in each file's unmutated
    // runs (both passes), at load or in a test (capture-setup.mjs). A mutant
    // that changes no value in any of its owners' runs runs exactly as the
    // unmutated code does, as long as no nondeterministic test reaches it,
    // so its units are the unmutated ones and it needs no run of its own.
    const valueChanges = valueChangesOf([first.rows, second.rows])
    const unmutatedUnits = new Map(first.units.map((u) => [u.file, u]))
    // Test-only (ORACLE_GAPS_TEST_STALE_RUNS=1 with --audit-reuse 1, README
    // "Test hooks"): a stored run of an operator mutant in an oracle file is
    // read as its file's unmutated run, a stored run that gives another
    // outcome, as an input the store missed would leave it, so the e2e oracle
    // sees the reuse audit find it. Unset in normal use.
    function staleRun(request, unit) {
      return request.spec.startsWith(`mutant:`) &&
        !request.st?.ordinary &&
        unmutatedUnits.has(request.file)
        ? { ...unmutatedUnits.get(request.file) }
        : unit
    }
    // Each file's call budget: a hundred times the most mutation-helper calls
    // any of its unmutated tests made, in either run, and at least plan.mjs's CALL_FLOOR
    // (G6). Every test counts, a clocked one too: a budget that left one out
    // would cut its copies at the floor. A copy past it is spinning
    // (capture-setup.mjs), which fails bounded work only by a count that
    // cannot follow the clock (`countOnly`).
    mostCalls = mostCallsOf([first.rows, second.rows])
    // A count or state cut that a failing law caused blocks the mutant by that
    // law, and no later copy runs (plan.mjs `lawCut`).
    const failingLaws = new Set([...first.failing.values()].flat())
    log(
      `oracle-gaps: progress unmutated: ${[...first.rows.values()].filter((r) => !r.background).length} tests in ${first.seconds.toFixed(1)}s${options.noMutants ? `` : ` and ${second.seconds.toFixed(1)}s`}; nondeterministic: ${nondeterministic.size}`,
    )

    // 3–5. Mutants.
    const results = []
    const started = Date.now()
    // Results are appended as they finish, so a stopped survey keeps them.
    const partial = join(options.out, `results.jsonl`)
    rmSync(partial, { force: true })
    // The earlier rule's selection of a file, when it reproduces (the
    // fallback of a kill whose chunk does not).
    const selectionFor = async (slot, file, keys) => {
      const selection = selectionOf(file, keys)
      if (!selection) return null
      return (await checkedSelection(slot, file, selection)) ? selection : null
    }
    // Mutants run in groups per context, all in one batch: each undecided
    // mutant's owner files, file by file, so every mutant's first file runs
    // before any mutant's second. A copy whose mutant an earlier copy killed
    // skips its tests, and a file after a kill is not run at all. A mutant's
    // units are those of its files in order, up to and including the first
    // that kills it, however they were found (run, reused, or rerun after a
    // hang), so a result never depends on how its evidence was produced. The
    // ordinary tier, when asked for, runs the same way afterwards.
    const GROUP = 4
    // A copy that a batch skipped, or cut off by a count or a state, has no
    // verdicts of its own yet.
    const kills = (u) =>
      !u.skipped &&
      !u.cut &&
      // A mutant's copies run in their owner files' order: the kill check reads
      // a copy's built-in verdict only as a count that the clock cannot reach
      // (`countOnly`). A failing law's copy is left out (`leftOut`).
      outcomeOf([countOnly(u, baseline.work)], baseline.leftOut).outcome ===
        `killed`
    const runOwners = async (slot, states, filesOf, keysOf) => {
      const active = states.filter((st) => !st.done)
      // Each mutant's copies in order: for each of its files, its chunks
      // (`sequenceOf`), or after a kill its chunk did not confirm, one copy
      // of each file by the earlier rule (`selectionFor`). A mutant's copies
      // share its limit (L15), one for each tier.
      const steps = new Map()
      for (const st of active) {
        st.budget ??= { spentMs: 0 }
        const keys = keysOf(st)
        const mine = []
        for (const file of filesOf(st))
          if (st.legacy)
            mine.push({ file, select: await selectionFor(slot, file, keys) })
          else
            for (const select of sequenceOf(file, keys))
              mine.push({ file, select })
        steps.set(st, mine)
      }
      const requests = []
      const depth = Math.max(0, ...active.map((st) => steps.get(st).length))
      for (let position = 0; position < depth; position += 1)
        for (const st of active) {
          const step = steps.get(st)[position]
          if (step === undefined) continue
          const { file, select } = step
          requests.push({
            st,
            label: st.mutant.id,
            position,
            file,
            spec: `mutant:${st.mutant.number}`,
            mutant: st.mutant.number,
            select,
            budget: st.budget,
            limitMs: limitFor(file),
            // Idle by state, per copy: the test's own I/O keeps it busy.
            idleMs: IDLE_MS,
            // A loop that spins on instrumented code is cut by count.
            callBudget: callBudgetFor(file),
            // Timers due after the full limit do not keep a copy busy.
            idleHorizonMs: limitFor(file),
            stopOnKill: true,
            ignore: ignoredIn(file),
            fresh: st.fresh === true,
          })
        }
      // A request is needed until one of its mutant's earlier copies kills
      // or is cut by a clock, which ends its copies (plan.mjs `cutByTime`).
      const killedBefore = (request, got) =>
        requests.some(
          (other, i) =>
            other.st === request.st &&
            other.position < request.position &&
            got[i] !== undefined &&
            (kills(got[i]) || cutByTime(got[i])),
        )
      const got = await unitsBatch(
        slot,
        requests,
        (request, found) => !killedBefore(request, found),
      )
      // Each mutant's copies that count, in its files' order (plan.mjs
      // `countedCopies`): a copy its batch skipped runs again here.
      const again = []
      for (const st of active) {
        const mine = requests.flatMap((request, i) =>
          request.st === st ? [i] : [],
        )
        const counted = await countedCopies(
          mine.map((i) => ({ file: requests[i].file, unit: got[i] })),
          {
            budget: workBudgetOf(filesOf(st)),
            work: baseline.work,
            failingLaws,
            kills,
            rerun: async (index) =>
              (await unitsBatch(slot, [requests[mine[index]]], () => true))[0],
          },
        )
        if (counted.missing !== undefined)
          throw new Error(
            `${st.mutant.id}: ${relative(requests[mine[counted.missing]].file)} has no unit and no earlier kill`,
          )
        if (counted.overBudget) evidence.budget += 1
        const last = counted.units.length - 1
        const ending = last < 0 ? undefined : requests[mine[last]]
        // A chunk's kill stands when the chunk reproduces with no mutant
        // active; otherwise the mutant runs again by the earlier rule.
        if (
          !counted.overBudget &&
          ending?.select &&
          !st.legacy &&
          kills(counted.units[last]) &&
          !(await confirmsKill(slot, ending.file, ending.select))
        ) {
          st.legacy = true
          again.push(st)
          continue
        }
        // A mutant its limit cut: how many of its reaching tests the copies
        // before the cut ran, and the first test of the copy it cut.
        if (counted.units[last]?.cause === `out of time`) {
          const reaching = keysOf(st).filter(
            (key) => !key.endsWith(` > (background)`),
          )
          const ran = mine
            .slice(0, last)
            .reduce(
              (sum, i) =>
                sum +
                (requests[i].select?.length ??
                  (testsIn.get(requests[i].file) ?? []).length),
              0,
            )
          const next = ending.select?.[0] ?? testsIn.get(ending.file)?.[0]?.key
          // The next test's file and names, which summary.md's command
          // replays with no mutant, to time it (decision by Kyle Mathews,
          // 2026-12-18). A name that holds ` > ` splits in two, and the
          // replay pattern still selects it: it joins names by either join.
          const names =
            next === undefined
              ? undefined
              : next.slice(fileOf(next).length + ` > `.length).split(` > `)
          st.cut = {
            ran: Math.min(ran, reaching.length),
            of: reaching.length,
            next:
              next === undefined
                ? relative(ending.file)
                : `${relative(fileOf(next))} > ${names.join(` > `)}`,
            ...(next === undefined
              ? {}
              : { file: relative(fileOf(next)), names }),
          }
        }
        st.units.push(...counted.units)
        st.done = true
      }
      if (again.length > 0) await runOwners(slot, again, filesOf, keysOf)
    }
    async function evaluateGroup(group, slot) {
      const evaluated = Date.now()
      const states = group.map((mutant) => {
        const owners = ownersOf(mutant)
        const listed = ownershipOf(mutant).listed
        const targets = targetsOf(mutant, baseline, owners, oracleFiles)
        const decided = owners.size === 0 || targets.oracleTargets.length === 0
        const unchanged =
          !decided &&
          changesNothing(mutant.number, targets, {
            unmutated: unmutatedUnits,
            valueChanges,
            nondeterministic,
          })
        if (unchanged) evidence.unchanged += 1
        return {
          mutant,
          owners,
          listed,
          targets,
          units: unchanged
            ? targets.oracleTargets.map((file) => ({
                ...unmutatedUnits.get(file),
                seconds: 0,
              }))
            : [],
          done: decided || unchanged,
        }
      })
      await runOwners(
        slot,
        states,
        (st) => st.targets.oracleTargets,
        (st) => st.targets.oracleKeys,
      )
      // A mutant's result from its units.
      const resultOf = (st) => ({
        ...st.mutant,
        oracleFiles: st.targets.oracleTargets,
        ordinaryFiles: st.targets.testTargets,
        // A mutant its limit cut (L15): how far its copies got.
        ...(st.cut ? { cut: st.cut } : {}),
        ...blockedOr(
          judgeMutant(st.mutant, {
            owners: st.owners,
            listed: st.listed,
            targets: st.targets,
            units: st.units,
            baseline,
            mutants,
          }),
          blockersOf(st.owners, first, st.targets, baseline, st.units),
        ),
      })
      for (const st of states) st.result = resultOf(st)
      // The reuse audit (`--audit-reuse`): a share of the mutants that a
      // stored run judged are judged again from fresh runs, which look up
      // nothing. A mutant whose fresh outcome differs from its stored one is
      // named; the report gives the fresh result, as a cold run would.
      const audited =
        options.auditReuse === undefined
          ? []
          : states.filter(
              (st) =>
                reusedFor.has(st) &&
                (options.auditReuse >= 1 || Math.random() < options.auditReuse),
            )
      if (audited.length > 0) {
        const fresh = audited.map((st) => ({
          ...st,
          units: [],
          done: false,
          fresh: true,
          stored: st,
          // Its own limit, and the chunks again.
          budget: undefined,
          legacy: false,
          cut: undefined,
        }))
        await runOwners(
          slot,
          fresh,
          (st) => st.targets.oracleTargets,
          (st) => st.targets.oracleKeys,
        )
        for (const st of fresh) {
          const result = resultOf(st)
          const stored = st.stored.result.class ?? st.stored.result.outcome
          const computed = result.class ?? result.outcome
          evidence.audited += 1
          if (stored !== computed)
            evidence.differed.push({ id: st.mutant.id, stored, computed })
          st.stored.result = result
          st.stored.units = st.units
        }
      }
      const ordinary = []
      for (const st of states)
        if (needsOrdinary(st.result, st.targets))
          // The ordinary tier has its own limit (L15, decision by Kyle
          // Mathews, 2026-12-17).
          ordinary.push({
            ...st,
            units: [],
            done: false,
            ordinary: true,
            budget: undefined,
            legacy: false,
            cut: undefined,
          })
      await runOwners(
        slot,
        ordinary,
        (st) => st.targets.testTargets,
        (st) => st.targets.testKeys,
      )
      for (const st of ordinary)
        states.find((x) => x.mutant === st.mutant).result.testOutcome =
          judgeOrdinary(st.units)
      for (const st of states) {
        results.push(st.result)
        span(`mutant`, evaluated, {
          id: st.mutant.id,
          slot: slot.index,
          outcome: st.result.class ?? st.result.outcome,
          files: st.units.length,
          targets: st.targets.oracleTargets.length,
        })
        appendFileSync(partial, `${JSON.stringify(st.result)}\n`)
        judged += 1
        if (gapsOf([st.result]).length > 0) {
          gaps += 1
          log(gapLine(st.result))
        }
        if (judged % 25 === 0) log(progressLine({ judged, total, gaps }))
      }
    }
    // The streamed progress: each gap as its mutant is judged, and a count
    // every 25 mutants.
    const total = queue.length
    let judged = 0
    let gaps = 0
    await eachSlot(async (context, index) => {
      const slot = { context, index }
      for (
        let group = queue.splice(0, GROUP);
        group.length > 0;
        group = queue.splice(0, GROUP)
      )
        await evaluateGroup(group, slot)
    })
    results.sort(
      (a, b) => a.number - b.number || a.source.localeCompare(b.source),
    )
    endPhase(`operator mutants`, { mutants: results.length })
    // The reuse audit's finding, on the stream: how many mutants it judged
    // again, and each whose stored runs gave another outcome than its fresh
    // runs, which means the evidence store missed an input.
    if (evidence.audited !== undefined) {
      const { audited, differed } = evidence
      log(
        streamLine(
          `note`,
          `the reuse audit judged ${audited} ${audited === 1 ? `mutant` : `mutants`} again from fresh runs; ${
            differed.length === 0
              ? `each had the outcome its stored runs gave`
              : `${differed.length} had another outcome than its stored runs gave, so the store missed an input of theirs: ${differed
                  .slice(0, 10)
                  .map(
                    ({ id, stored, computed }) =>
                      `${escapeControls(id)} (stored ${stored}, fresh ${computed})`,
                  )
                  .join(
                    `, `,
                  )}${differed.length > 10 ? `, and ${differed.length - 10} more` : ``}`
          }`,
        ),
      )
    }

    // 6. Authored mutants, spread across the contexts. Each serves a patched
    // copy of its source only to the context that runs it. An authored mutant
    // runs against every owner of the function its edit lands in, whole
    // files, still stopping at its first kill. The patched copy is
    // instrumented with no site active, under site numbers past every
    // operator mutant's, only so that it counts calls: a copy that spins past
    // its call budget is cut by count, as an operator copy is (v21.2 R50, G6;
    // issue #167), and its probe sites count nothing (R53).
    const authoredJobs = []
    let authoredSites = mutants.length
    for (const { mutant, path, patched } of chosen) {
      const id = `authored:${mutant.id}`
      const result = {
        id,
        authored: true,
        authoredId: mutant.id,
        source: mutant.source,
        key: authoredKey(mutant.source, mutant.id),
        operator: `authored`,
        function: `authored mutants`,
        intent: mutant.intent,
        author: mutant.author,
        original: mutant.find,
        replacement: mutant.replace,
        line: patched?.line,
        inDiff: inDiff(mutant.source, patched?.line, patched?.endLine),
      }
      results.push(result)
      if (!patched) {
        result.outcome = `does-not-apply`
        continue
      }
      const { name, owners, listed } = owned.at(mutant.source, patched.position)
      result.function = name
      if (owners.size === 0) {
        result.outcome = `uncovered`
        continue
      }
      const counted = instrument(
        ts,
        path,
        patched.text,
        mutant.source,
        authoredSites,
      )
      authoredChildSources.set(counted.code, counted.childSource)
      authoredSites += counted.mutants.length
      probeSites.push(
        ...counted.mutants.filter((m) => m.probeGuard).map((m) => m.number),
      )
      authoredJobs.push({
        id,
        path,
        patched,
        counted: counted.code,
        result,
        owners,
        listed,
        // Sorted by path, the order the copies are judged in (as operator
        // mutants' owners are).
        targets: [...owners].filter((file) => fileSpecs.has(file)).sort(),
      })
    }
    // Each owner file of each authored mutant is its own item, taken by any
    // free context, which serves the patch only to itself. A hang in one
    // owner then waits beside the others, not before them; a kill in any
    // owner decides the mutant (a kill outranks a timeout).
    const authoredItems = authoredJobs.flatMap((job) =>
      job.targets.map((file, index) => ({ job, file, index })),
    )
    for (const job of authoredJobs) job.units = []
    await eachSlot(async (context, index) => {
      const slot = { context, index }
      const serve = globalThis.__oracleGapsServe
      for (
        let item = authoredItems.shift();
        item;
        item = authoredItems.shift()
      ) {
        const { job, file, index: target } = item
        serve[slot.index] = new Map([[job.path, job.counted]])
        invalidateChanged([job.path], slot.context)
        const [got] = await unitsBatch(slot, [
          {
            file,
            label: job.id,
            spec: job.id,
            mutant: -1,
            select: null,
            limitMs: limitFor(file),
            // An authored copy makes no progress, and spins, as an operator
            // copy does (v21.2 R50): it is idle by state and cut by count.
            idleMs: IDLE_MS,
            callBudget: callBudgetFor(file),
            idleHorizonMs: limitFor(file),
            stopOnKill: true,
            ignore: ignoredIn(file),
          },
        ])
        // Kept in the owner files' order, so that a failing law's cut is met
        // before a later owner's kill (judged below). The classification lists
        // the tests and laws in report order (classify.mjs `inReportOrder`), so
        // they are listed alike in every run (law 9). A spin judges only by a
        // count that cannot follow the clock.
        job.units[target] = countOnly(got, baseline.work)
        serve[slot.index] = undefined
        invalidateChanged([job.path], slot.context)
      }
    })
    for (const job of authoredJobs) {
      // A failing law's cut ends the copies after it, as it does an operator
      // mutant's (C 2026-11-23, "Count-cut label precedence", step 1): a kill
      // in a later owner's copy does not decide, while one before it did.
      const cut = job.units.findIndex((u) => lawCut(u, failingLaws))
      const units = cut < 0 ? job.units : job.units.slice(0, cut + 1)
      Object.assign(
        job.result,
        blockedOr(
          judgeAuthored(units, baseline, job.listed),
          blockersOf(job.owners, first, undefined, baseline, units),
        ),
      )
    }
    endPhase(`authored mutants`, { mutants: authored.length })
    // Every authored gap is streamed once, judged or not (a stale `find` is
    // judged by nothing). Keys were numbered by keyAndSelect (operator
    // mutants) and authoredKey (authored ones), before any selection.
    for (const result of results)
      if (result.authored && gapsOf([result]).length > 0) log(gapLine(result))
    const mutantSeconds = (Date.now() - started) / 1000
    log(
      streamLine(
        `progress`,
        `mutant phase: ${results.length} mutants in ${mutantSeconds.toFixed(1)}s`,
      ),
    )
    // The store is a cache (D5, 2026-12-04): a flush that fails loses reuse,
    // never a result, so the check reports and says so once. Only a daemon's
    // store throws here, and it keeps the units for its next write, which the
    // daemon makes before it replies, so the note says the first write failed,
    // not that the evidence is lost (review CR-1 of #364). The error's text is
    // escaped to keep the note one line (CR-8).
    try {
      await store.flush?.()
    } catch (error) {
      log(
        streamLine(
          `note`,
          `the evidence store's first write of this check's evidence failed, and the store keeps it for its next write: ${escapeControls(String(error?.message ?? error))}`,
        ),
      )
    }
    writeFileSync(
      join(options.out, `results.json`),
      JSON.stringify(
        {
          run: runIdentity,
          // The judged sources, every owned file with no --source.
          options: {
            ...options,
            sources,
            only: options.only && [...options.only],
          },
          // A report with a failing oracle file is provisional: its failing
          // laws judge nothing (Block per law). Each test file's baseline, as
          // the report leads with it.
          provisional,
          baseline: baselineFiles.map(({ tests, ...file }) => ({
            ...file,
            passed: tests.filter((t) => t.state === `passed`).length,
            failed: tests.filter((t) => t.state === `failed`).length,
            skipped: tests.filter((t) => t.state === `skipped`).length,
          })),
          excluded,
          nondeterministic: [...nondeterministic],
          ...(typecheck.found
            ? {
                typecheck: {
                  config: typecheck.config,
                  checked: typecheck.checked,
                  uncovered: typecheck.uncovered,
                  skipped: typecheck.skipped,
                  diagnostics: typecheck.diagnostics,
                },
              }
            : {}),
          mutantSeconds,
          // How the result was produced: units reused from the evidence
          // store and units run in this check, runs cut off at their time
          // limit, and items rerun after a cut-off batch.
          evidence,
          results,
        },
        null,
        1,
      ),
    )
    span(`check`, checkStarted, { evidence })
    writeFileSync(
      join(options.out, `summary.md`),
      renderReport({
        results,
        run: runIdentity,
        excluded: excluded.map(relative),
        baseline: baselineFiles,
        config: options.config,
        typecheck,
        judgedOnly,
      }),
    )
    if (existsSync(testOutput) && statSync(testOutput).size > 0)
      log(
        streamLine(
          `note`,
          `test output in ${escapeControls(posix(testOutput))}`,
        ),
      )
    return renderStdout({
      results,
      run: runIdentity,
      excluded: excluded.map(relative),
      pkg,
      baseline: baselineFiles,
      config: options.config,
      typecheck,
      paths: {
        report: escapeControls(posix(join(options.out, `summary.md`))),
        results: join(options.out, `results.json`),
        out: options.out,
      },
    })
  }

  async function close() {
    // The analysis thread ends even when a context's close fails (its 60 s
    // backstop), so no worker and no pending analysis outlive the session.
    try {
      await closeContexts()
    } finally {
      await analysis.close()
    }
    process.off(`exit`, removeHome)
    removeHome()
    try {
      process.chdir(callerCwd)
    } catch {
      // The caller's directory was removed meanwhile: there is none to return to.
    }
  }

  /**
   * Whether a file the session read (warmReads, hookReads) or wrote
   * (written) holds other text now: a
   * daemon then serves no more checks, since a plugin or a module may keep
   * what it read (daemon.mjs).
   */
  // The keys whose text changed since the session read or wrote them (the
  // restart reason names them, daemon.mjs `restartReason`).
  // The session's input state now: how many tracked inputs it compares, which
  // changed (their keys), and each gate input's stored and current hash (a key
  // that names a gate, for the daemon's log).
  const inputState = () => {
    const changed = []
    const gates = []
    let compared = 0
    for (const [key, hash] of [...warmReads, ...hookReads, ...written]) {
      if (key.startsWith(`env:`)) continue
      compared += 1
      const now = inputHash(key)
      if (now !== hash) changed.push(key)
      if (key.includes(`gate`)) gates.push({ key, stored: hash, now })
    }
    return { compared, changed, gates }
  }
  return { check, close, inputState }
}

/**
 * The run's identity: a hash of everything that decides its outcome (the
 * sources, every test file, the authored mutants, the options that change a
 * result, and this CLI's own code and the framework it reads), so a count
 * can be traced to the run that produced it and reproduced by running it
 * again. Where the report is written and whether the daemon produced it do
 * not change the result, so they are not part of it.
 */
function identityOf(options, authored, testFiles, oracleCount) {
  const hash = createHash(`sha1`)
  // Files are named relative to the package or to this CLI, and taken in
  // the order of those names, so the same inputs in another checkout, or
  // the same CLI in another directory, have the same identity.
  const name = (file) =>
    relativeWithin(options.pkg, file) ??
    `cli:${posix(relativePath(here, file))}`
  const files = [
    ...options.sources.map((file) => join(options.pkg, file)),
    ...testFiles,
    ...ownFiles,
  ].sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0))
  for (const file of files)
    if (existsSync(file))
      hash.update(`${name(file)}\0${readFileSync(file, `utf8`)}\0`)
  hash.update(JSON.stringify(authored))
  // The store's choice (`noStore`, D2) changes how a result is produced, never
  // the result, so it is not part of the identity (law 9: a run's identity is
  // the same for a cold run and its reference).
  // `--gaps-of` names where its selection came from; the selection itself is
  // `only`.
  // The reuse audit (`auditReuse`) judges some mutants again from fresh runs,
  // and the report gives the fresh outcome, which a run without it gives too.
  const {
    out,
    daemon,
    noStore,
    pkg,
    mutants,
    gapsOf,
    auditReuse,
    ...decisive
  } = options
  hash.update(JSON.stringify({ ...decisive, only: [...(options.only ?? [])] }))
  return {
    id: hash.digest(`hex`).slice(0, 12),
    inputs: `${options.sources.length} source files, ${oracleCount} oracle files, ${testFiles.length - oracleCount} ordinary test files, ${authored.length} authored mutants, seed ${options.seed ?? `(none)`}, pool ${options.pool}${options.only || options.sample !== undefined || options.diffBase ? `; a partial run (--only, --sample, or --diff-base)` : ``}`,
  }
}

/**
 * The lines of `source` changed since the commit that `--diff-base` names
 * (`diffBase.commit`, args.mjs): every line of a file that git does not
 * track, since `git diff` leaves such a file out, and otherwise each line
 * that `git diff` shows the working tree's file adding or changing. Paths
 * are literal, so a name with `*` or `:` names one file.
 */
function diffLines(pkg, diffBase, source) {
  const git = (...args) => {
    const child = spawnSync(`git`, [`--literal-pathspecs`, ...args], {
      cwd: pkg,
      encoding: `utf8`,
      maxBuffer: 64 * 1024 * 1024,
    })
    if (child.status !== 0)
      throw new Error(`git ${args.join(` `)} failed: ${child.stderr}`)
    return child.stdout
  }
  const lines = new Set()
  if (git(`ls-files`, `-z`, `--`, source) === ``) {
    const count = readFileSync(join(pkg, source), `utf8`).split(`\n`).length
    for (let line = 1; line <= count; line += 1) lines.add(line)
    return lines
  }
  for (const match of git(
    `diff`,
    `--no-color`,
    `--no-ext-diff`,
    `--no-textconv`,
    `--text`,
    `-U0`,
    // A repository's diff.interHunkContext would join two near hunks across
    // the unchanged lines between them, which -U0 alone does not undo.
    `--inter-hunk-context=0`,
    diffBase.commit,
    `--`,
    source,
  ).matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1])
    for (let line = start; line < start + Number(match[2] ?? 1); line += 1)
      lines.add(line)
  }
  return lines
}
