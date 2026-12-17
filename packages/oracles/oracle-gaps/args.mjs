// The CLI's arguments, shared by the CLI (index.mjs) and the daemon
// (daemon.mjs), which parses each request's arguments the same way.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { loadAuthored } from './authored.mjs'
import { stateDirOf } from './evidence.mjs'
import { posix, realPathOf } from './paths.mjs'
import { Refusal } from './ending.mjs'
import { gapsOf } from './report.mjs'

const flags = new Set([
  `daemon`,
  `stop-daemon`,
  `ordinary`,
  `help`,
  `no-store`,
  `no-mutants`,
])
// The backstop base of a copy, in ms: the production default, and the e2e
// driver's base. Its derivation is at check.mjs `limitFor` (B2, M 2026-11-23).
const BACKSTOP_BASE_MS = 60000
// The options that take a positive whole number.
const counts = [
  `contexts`,
  `sample`,
  `test-timeout`,
  `hang-limit`,
  `first-limit`,
  `mutant-limit`,
]
// Every option that takes a value. Any other option refuses the run, so a
// misspelled option is not silently ignored.
const valued = new Set([
  ...counts,
  `package`,
  `source`,
  `env-prefix`,
  `seed`,
  `mutants`,
  `out`,
  `only`,
  `gaps-of`,
  `diff-base`,
  `pool`,
  `config`,
  `tsconfig`,
  `audit-reuse`,
])
// The usage text `--help` prints (index.mjs).
export const usage = `Usage: oracle-gaps --package <dir> [--source <src/x.ts,...>] [--no-mutants]
  [--env-prefix <name>] [--daemon] [--no-store] [--ordinary] [--seed <n>] [--mutants <dir>]
  [--out <dir>] [--only <id,id>] [--gaps-of <dir>] [--diff-base <rev>]
  [--test-timeout <ms>]
  [--sample <n>] [--contexts <n>] [--pool threads|forks] [--config <file>]
  [--tsconfig <file>] [--hang-limit <ms>] [--first-limit <ms>]
  [--mutant-limit <ms>] [--audit-reuse <fraction>]
  oracle-gaps --stop-daemon --package <dir>
  oracle-gaps start --package <dir> --source <src/x.ts,...> [check options]
  oracle-gaps watch --log <path> [--pid <n>] [--from-line <n>]
  oracle-gaps stop --pid <n> [--log <path>]
  oracle-gaps --help

Defaults: --env-prefix ORACLE; --test-timeout 65000 (Vitest's per-test limit,
in ms; a mutant copy whose test runs past it is a gap, never a kill, so a heavy
test should raise it); --hang-limit 60000 (the base of each copy's backstop, in
ms, plus three times the most time a legal copy can take, from the file's
unmutated time and its call budget); --contexts the machine's parallelism
minus 2, at most 16; --pool threads (forks when a package has a native
addon); --sample, --only and --gaps-of off; --out a directory under the
package's state.
The check runs the oracles, then tests their coverage: it injects mutants
into the code they own and reports each mutant no oracle catches, a gap.
Without --source it runs every oracle file and injects mutants into every
file an owns entry names; --source <files> runs only the oracle files that
own those files and injects mutants only there. --no-mutants runs the oracles
once and does not test their coverage, so --only, --gaps-of, --sample,
--diff-base and --mutants select nothing. Ordinary test files run only with --ordinary.
--only names mutants by a comma list of ids (x.ts:M3, authored:<id>) or by
one key (the report's Key); a repeated --only adds its values. --gaps-of <dir> runs
the gaps of the completed check whose output directory is <dir>, by their
keys, with any --only; each is a partial run, like --sample and --diff-base.
--audit-reuse <fraction> judges that fraction of the mutants whose runs came
from the evidence store again, from fresh runs, and reports any whose outcome
differs (1 judges every such mutant); the report gives the fresh outcome.
Retired: --first-limit and --mutant-limit are checked and print a note, and
change nothing. A copy has no first budget, and a mutant's work budget bounds it.

Background runs (start, watch, stop): start runs the same check detached from
the caller's shell, with its stderr in a log of its own (every line of the
run's stream is written there once), and prints one line, \`oracle-gaps:
started pid=<n> log=<path>\` once the run runs. A run through the daemon
(\`--daemon\`) writes its lines only when the daemon replies, so its watch
reports everything at once. stop ends that run and every process it started,
on every platform, by the pid start printed or by the log it printed (a pid
file beside the log records the run, and a pid given beside a log that names
another run refuses), and waits for the tree to end; a pid that runs but
cannot be signalled fails. watch blocks until the log holds
a line to act on — a failing oracle of the baseline (\`baseline fail\`), the
baseline's decisive failing line (\`baseline <k> of <n> oracle file(s)
failed\`), \`blocked\`, a \`gap\`, or \`done\` — at or after the line the
log's cursor file (\`<log>.cursor\`) names or \`--from-line\` gives (the
cursor still moves past what the call returns), prints each with its line
number, and keeps the next line in the cursor file; it never returns for
\`progress\` or \`busy\` heartbeats, and when the run (\`--pid\`, the pid
start printed) ends without writing \`done\`, it says so on stderr and
exits 1.

The paths in --source, --config, and --tsconfig are relative to --package.
Without --config, the run loads the Vitest config that Vitest discovers for
the package: in its directory, or else in the nearest parent directory that
has one. Run the CLI from any directory.
Every line the CLI writes for a check starts with \`oracle-gaps: \` and its
kind (config, note, baseline, blocked, progress, gap, busy, done), on
stdout and stderr alike, so \`grep '^oracle-gaps: '\` finds them. Before any
mutant runs, one line says whether the baseline passed:
\`oracle-gaps: baseline all <n> oracle files pass\`, or
\`oracle-gaps: baseline <k> of <n> oracle files failed (provisional)\`.
The last line is \`oracle-gaps: done <status>\`.
Exit codes: 0 the check completed, whatever its gaps: its last line is
\`oracle-gaps: done completed, <n> gaps, report <path>\`; 2 refused, with
the fix on stderr and \`oracle-gaps: done refused\` last; 3 an internal
error of oracle-gaps (\`oracle-gaps: done error, log <path>\`); 130 or 143
stopped by SIGINT or SIGTERM (\`oracle-gaps: done stopped (<signal>)\`),
once every process the run started has ended.`
const help = `as \`oracle-gaps --help\` shows`
// The mutants one `--only` value names: one key (it holds `#`, and a key's
// statement text can hold a comma), or a comma list of ids.
const namesIn = (value) => (value.includes(`#`) ? [value] : value.split(`,`))
/**
 * The options in `argv`. Paths are resolved against `cwd`, the caller's
 * working directory, which the daemon receives with each request. Arguments
 * that break the usage text refuse the run, naming the option or path; a
 * refusal carries the `--out` directory as `out` when the arguments name
 * one, so it is written there (ending.mjs).
 */
export function parseArgs(argv, cwd = process.cwd()) {
  const args = {}
  // The first option that is unknown or has no value, refused once `--out`
  // is read.
  let problem
  for (let i = 0; i < argv.length; i += 1) {
    const [key, inline] = argv[i].replace(/^--/, ``).split(`=`)
    if (!flags.has(key) && !valued.has(key))
      problem ??= [`unknown option ${argv[i]}`, `Use only the options ${help}.`]
    else if (key === `only`) {
      // Each `--only` adds its values (#353): a repeated flag is the common
      // form, and keeping only the last would judge fewer mutants unnoticed.
      const value = inline ?? argv[++i]
      if (value === undefined)
        problem ??= [`--only has no value`, `Give --only a value, ${help}.`]
      else (args.only ??= []).push(...namesIn(value))
    } else args[key] = flags.has(key) ? true : (inline ?? argv[++i])
    if (valued.has(key) && args[key] === undefined)
      problem ??= [`--${key} has no value`, `Give --${key} a value, ${help}.`]
  }
  if (args.daemon === true && args[`no-store`] === true)
    problem ??= [
      `--no-store with --daemon: the daemon keeps the evidence store it reads and writes`,
      `Drop --no-store, or drop --daemon.`,
    ]
  try {
    if (problem) throw new Refusal(...problem)
    return optionsOf(args, cwd)
  } catch (error) {
    // Every refusal is written to its run's output directory (law 12): the one
    // the arguments name, or the default one the run would have used.
    if (error instanceof Refusal) error.out = outDirOf(args, cwd)
    throw error
  }
}

/**
 * The keys of the gaps that the completed check in `dir` reported (its
 * results.json), for `--gaps-of`. A directory with no report, a refused run's
 * report, or a report of another package refuses the run.
 */
function gapsIn(dir, named, pkg) {
  let report
  try {
    report = JSON.parse(readFileSync(join(dir, `results.json`), `utf8`))
  } catch {
    throw new Refusal(
      `--gaps-of ${named} has no readable results.json`,
      `Pass --gaps-of the output directory of a completed check, which holds its results.json.`,
    )
  }
  if (!Array.isArray(report?.results))
    throw new Refusal(
      `--gaps-of ${named} holds no completed check's results`,
      `Pass --gaps-of the output directory of a check that completed, not one that was refused or stopped.`,
    )
  // A check with --no-mutants judged no mutant, so its report has no gaps
  // to run again (decision by Kyle Mathews, 2026-12-16: refuse it).
  if (report.options?.noMutants === true)
    throw new Refusal(
      `--gaps-of ${named} is a check with --no-mutants, which judged no mutant`,
      `Pass --gaps-of the output directory of a check that judged mutants, a run without --no-mutants.`,
    )
  // The report names its package as its run resolved it. The two are compared
  // by their real paths, so two spellings of one directory (on win32, a short
  // 8.3 name and its long one) are one package; a path that no longer exists
  // is another.
  const theirs = report.options?.pkg
  let same = theirs === undefined
  try {
    same ||= realPathOf(theirs) === pkg
  } catch {
    // No such directory now: not this package.
  }
  if (!same)
    throw new Refusal(
      `--gaps-of ${named} is a check of ${report.options.pkg}, not of ${pkg}`,
      `Pass --gaps-of the output directory of a check of this --package.`,
    )
  return { dir, keys: gapsOf(report.results).map((result) => result.key) }
}

/**
 * The output directory a run with `args` writes to: the `--out` it names, or,
 * when it names none, the default directory of its package (optionsOf). A refusal
 * that comes before the package is known has none.
 */
function outDirOf(args, cwd) {
  if (args.out) return resolve(cwd, args.out)
  if (!args.package || !existsSync(resolve(cwd, args.package))) return undefined
  const pkg = realPathOf(resolve(cwd, args.package))
  return resolve(cwd, join(stateDirOf(pkg), `out`, runName()))
}
/**
 * The options of parsed arguments `args`, or the refusal of the first that
 * breaks the usage text.
 */
function optionsOf(args, cwd) {
  if (args.help) return { help: true }
  if (!args.package)
    throw new Refusal(
      `--package is required`,
      `Pass --package <dir>, the package whose sources to check.`,
    )
  const at = resolve(cwd, args.package)
  if (!existsSync(at))
    throw new Refusal(
      `--package ${args.package} does not exist`,
      `Pass --package the directory of an existing package.`,
    )
  // Test reports name files by their real path (on macOS, /tmp is
  // /private/tmp), so the package path is resolved the same way.
  const pkg = realPathOf(at)
  if (args[`stop-daemon`]) return { stop: true, pkg }
  // A package is a directory with a manifest: every check reads it.
  if (!existsSync(join(pkg, `package.json`)))
    throw new Refusal(
      `--package ${args.package} has no package.json`,
      `Pass --package the directory of a package, which has a package.json.`,
    )
  // The prefix of the framework's environment variables (`${envPrefix}_SEED`
  // and the rest), as the project passes it to configureOracles. The CLI sets
  // the seed under this name, so it must match the project's.
  const envPrefix = args[`env-prefix`] ?? `ORACLE`
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envPrefix))
    throw new Refusal(
      `--env-prefix must be an environment variable prefix, not ${envPrefix}`,
      `Pass --env-prefix the prefix your project gives configureOracles, such as ORACLE.`,
    )
  // The framework reads the seed as an integer (oracle-environment.ts).
  if (
    args.seed !== undefined &&
    (args.seed.trim() === `` || !Number.isSafeInteger(Number(args.seed)))
  )
    throw new Refusal(
      `--seed must be an integer, not "${args.seed}"`,
      `Pass --seed a whole number, such as --seed 1.`,
    )
  for (const name of counts)
    if (args[name] !== undefined && !/^[1-9]\d*$/.test(args[name]))
      throw new Refusal(
        `--${name} must be a positive whole number, not "${args[name]}"`,
        `Pass --${name} a positive whole number, ${help}.`,
      )
  // A fraction above 0 and at most 1, as a decimal number.
  if (
    args[`audit-reuse`] !== undefined &&
    !(
      /^(?:0?\.\d*[1-9]\d*|1(?:\.0*)?)$/.test(args[`audit-reuse`]) &&
      Number(args[`audit-reuse`]) > 0
    )
  )
    throw new Refusal(
      `--audit-reuse must be a fraction above 0 and at most 1, not "${args[`audit-reuse`]}"`,
      `Pass --audit-reuse a fraction, such as --audit-reuse 0.1, or 1 to audit every reused mutant.`,
    )
  if (args.pool !== undefined && ![`threads`, `forks`].includes(args.pool))
    throw new Refusal(
      `--pool must be threads or forks, not "${args.pool}"`,
      `Pass --pool threads, or --pool forks for a package with a native addon.`,
    )
  // The Vitest config the run loads, a file of the package (`--config`); by
  // default the one Vitest discovers there (check.mjs).
  const config =
    args.config === undefined ? undefined : packagePath(pkg, args.config)
  if (
    config !== undefined &&
    !statSync(join(pkg, config), { throwIfNoEntry: false })?.isFile()
  )
    throw new Refusal(
      `--config ${args.config} is not a file of the package`,
      `Pass --config the package's Vitest config file, relative to --package.`,
    )
  // The TypeScript config used to check oracle files (`--tsconfig`); by
  // default tsconfig.json in the package when present (typecheck.mjs).
  const tsconfig =
    args.tsconfig === undefined ? undefined : packagePath(pkg, args.tsconfig)
  if (
    tsconfig !== undefined &&
    !statSync(join(pkg, tsconfig), { throwIfNoEntry: false })?.isFile()
  )
    throw new Refusal(
      `--tsconfig ${args.tsconfig} is not a file of the package`,
      `Pass --tsconfig the package's TypeScript config file, relative to --package.`,
    )
  const mutants = args.mutants && resolve(cwd, args.mutants)
  if (mutants && !statSync(mutants, { throwIfNoEntry: false })?.isDirectory())
    throw new Refusal(
      `--mutants ${args.mutants} is not a directory`,
      `Pass --mutants the directory that holds the authored mutants' JSON files.`,
    )
  // Authored mutants are the author's files: one that cannot be read
  // refuses the run before any work.
  if (mutants) loadAuthored(mutants)
  // The commit `--diff-base` names, resolved once: the run marks lines
  // changed since that commit, and a name git does not know would mark none.
  const diffBase =
    args[`diff-base`] === undefined
      ? undefined
      : commitOf(pkg, `diff-base`, args[`diff-base`])
  // Each source as the package names it (packagePath), a file of the
  // package. With no --source the run takes every file an owns entry names
  // (plan.mjs `judgedSources`), with --gaps-of too: that option only selects
  // the earlier check's gaps (decision by Kyle Mathews, 2026-12-17).
  const sources = args.source?.split(`,`).map((source) => {
    const named = packagePath(pkg, source)
    if (!statSync(join(pkg, named), { throwIfNoEntry: false })?.isFile())
      throw new Refusal(
        `--source ${source} is not a file of the package`,
        `Pass --source files that exist under --package, relative to it.`,
      )
    return named
  })
  // The gaps of an earlier check (`--gaps-of`), by their keys, which do not
  // move when a mutant before them is added or removed, as ids do.
  const gaps =
    args[`gaps-of`] === undefined
      ? undefined
      : gapsIn(resolve(cwd, args[`gaps-of`]), args[`gaps-of`], pkg)
  return {
    pkg,
    envPrefix,
    daemon: args.daemon === true,
    // A cold run that computes every unit and keeps no store (D2, 2026-12-04):
    // the reference of incremental equals cold. Refused with --daemon, whose
    // store is its purpose (parseArgs).
    noStore: args[`no-store`] === true,
    // Ordinary (non-oracle) test files run only when asked: they never close
    // a gap, and only report whether they would have caught a survivor.
    ordinary: args.ordinary === true,
    // The oracles run once, and no mutant tests their coverage.
    noMutants: args[`no-mutants`] === true,
    // Each warm context runs one mutant at a time with one worker. Measured on
    // offline-transactions' FIFO executor (163 mutants, 18 cores): 8 contexts
    // 124 s, 16 contexts 91 s, with identical classes.
    contexts: Number(
      args.contexts ?? Math.min(16, Math.max(2, availableParallelism() - 2)),
    ),
    sources,
    seed: args.seed,
    diffBase,
    // Each run's output is a directory of its own under the package's state
    // in the OS temp directory (`stateDirOf`), so runs of one package and of
    // two packages never collide (maintainer decision, 2026-11-10:
    // namespacing), and nothing is left in the repository (2026-11-11).
    out: resolve(cwd, args.out ?? join(stateDirOf(pkg), `out`, runName())),
    only:
      args.only || gaps
        ? new Set([...(args.only ?? []), ...(gaps?.keys ?? [])])
        : undefined,
    // The earlier check whose gaps the run selects, for its note.
    gapsOf: gaps && { dir: gaps.dir, count: gaps.keys.length },
    // A fixed-seed random sample of this many mutants per source file, for
    // surveys across many modules.
    sample: args.sample ? Number(args.sample) : undefined,
    // The fraction of the mutants judged from stored runs that the check
    // judges again from fresh runs (`--audit-reuse`), to find a stored run
    // that gives another outcome; undefined when off.
    auditReuse:
      args[`audit-reuse`] === undefined
        ? undefined
        : Number(args[`audit-reuse`]),
    // A mutant can make a test hang. Oracles that run in milliseconds do not
    // need Vitest's default limits, which would make each hang cost seconds.
    // Vitest's per-test limit stays at its default (M 2026-11-30): a copy whose
    // test runs past it is cut by Vitest and is a gap, never a kill.
    testTimeout: Number(args[`test-timeout`] ?? 65_000),
    // The base of each mutant run's backstop time limit, in milliseconds; the
    // limit adds three times the file's unmutated duration (see limitFor). A
    // backstop reports a gap and never decides a kill (deterministic cuts,
    // option A, 2026-11-14).
    hangLimit: Number(args[`hang-limit`] ?? BACKSTOP_BASE_MS),
    // The `--first-limit` option is retired (option A): it is validated and
    // noted, and changes nothing.
    retiredFirstLimit: args[`first-limit`] !== undefined,
    // `--mutant-limit` is retired too (deterministic cuts, option A): the work
    // budget bounds a mutant, so it is validated and noted, and changes nothing.
    retiredMutantLimit: args[`mutant-limit`] !== undefined,
    // Vitest's worker pool. Threads start much faster than child processes;
    // a package with a native addon in its tree runs with `forks`.
    pool: args.pool ?? defaultPool(pkg),
    // A directory of authored mutants (see loadAuthored).
    mutants,
    config,
    tsconfig,
  }
}

/**
 * A file of the package as the package names it, so every spelling of it
 * (`./src/x.ts`, `src/../src/x.ts`, an absolute path, one through a
 * symbolic link) names the same file in `--source`, in owns entries, in
 * keys, and in the report: its real path relative to the package's real
 * path (`pkg`). A file that does not exist keeps its resolved path, so its
 * absence is reported where it is named. A file outside the package
 * refuses the run: the report would call its code uncovered.
 */
export function packagePath(pkg, path) {
  const absolute = resolve(pkg, path)
  // The native real path, which also gives each name its letter case on a
  // filesystem that ignores case.
  const named = relative(
    pkg,
    existsSync(absolute) ? realPathOf(absolute) : absolute,
  )
  if (isOutside(named))
    throw new Refusal(
      `${path} is outside the package`,
      `Name a file inside the package, relative to --package.`,
    )
  return posix(named)
}

/**
 * The commit that `rev`, the value of `--<option>`, names in the git
 * repository that holds `pkg`, as `{ rev, commit }`. Anything else refuses
 * the run: a name git does not know, a range, a blob, an option, an empty
 * value, or a package in no repository.
 */
function commitOf(pkg, option, rev) {
  const parsed = spawnSync(
    `git`,
    [`rev-parse`, `--verify`, `--quiet`, `--end-of-options`, `${rev}^{commit}`],
    { cwd: pkg, encoding: `utf8` },
  )
  if (parsed.status !== 0)
    throw new Refusal(
      `--${option} ${JSON.stringify(rev)} names no commit of the git repository that holds the package`,
      `Pass --${option} a commit, branch, or tag of the package's git repository, such as HEAD.`,
    )
  return { rev, commit: parsed.stdout.trim() }
}

/** A run's directory name: its start time, then random bytes, unique per run. */
function runName() {
  return `${new Date().toISOString().replace(/[:.]/g, `-`)}-${randomBytes(4).toString(`hex`)}`
}

/**
 * Whether a path relative to the package leaves it: its first segment is
 * `..` (a name such as `..gen` is inside), or it is absolute.
 */
export function isOutside(path) {
  // On POSIX only `/` separates, so `..\\x` is a name, not a parent (review F5).
  const separator = process.platform === `win32` ? `[\\\\/]` : `/`
  return (
    path === `..` ||
    new RegExp(`^\\.\\.${separator}`).test(path) ||
    isAbsolute(path)
  )
}

/**
 * Threads, unless a native addon is in the package's dependency tree: an
 * addon can crash the whole process from a worker thread, which takes the
 * CLI with it, so such a package runs its tests in child processes. The
 * tree is the package's dependencies, devDependencies, and peer
 * dependencies, and theirs in turn (dependencies and peers), resolved as
 * Node resolves them from each package's real directory. An addon is a
 * package with a `binding.gyp` beside its manifest, as better-sqlite3 has,
 * or a prebuilt `.node` file in its own directory, `build/Release`, or
 * `prebuilds/<platform>`. Optional dependencies are not followed: they hold
 * the platform binaries of bundlers and file watchers (rollup, fsevents),
 * which run in the runner's own process, and following them would send
 * nearly every package to child processes.
 */
// The last decision for each package, with the modification times of what
// it read: each manifest and node_modules it looked through, and each
// dependency's directory, build/Release, and prebuilds. The daemon
// parses every request's arguments; while those times are unchanged, the
// walk's answer stands, and an install or a new addon file changes one.
const pools = new Map()
const stampOf = (path) => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return undefined
  }
}
function defaultPool(pkg) {
  const known = pools.get(pkg)
  if (known?.stamps.every(([path, stamp]) => stampOf(path) === stamp))
    return known.pool
  const decided = walkPool(pkg)
  pools.set(pkg, decided)
  return decided.pool
}
function walkPool(pkg) {
  const seen = new Set()
  const queue = [pkg]
  const stamps = []
  const decided = (pool) => ({ pool, stamps })
  for (let next = 0; next < queue.length; next += 1) {
    const dir = queue[next]
    if (seen.has(dir)) continue
    seen.add(dir)
    // What decides the walk here: the manifest and node_modules, and, for a
    // dependency, the directories an addon would appear in. The package's
    // own directory is left out: a check writes its session directory
    // (`.oracle-gaps-<pid>`) there.
    const prebuilds = join(dir, `prebuilds`)
    for (const path of [
      join(dir, `package.json`),
      join(dir, `node_modules`),
      ...(dir === pkg
        ? []
        : [
            dir,
            join(dir, `build`, `Release`),
            prebuilds,
            ...(existsSync(prebuilds)
              ? readdirSync(prebuilds).map((platform) =>
                  join(prebuilds, platform),
                )
              : []),
          ]),
    ])
      stamps.push([path, stampOf(path)])
    if (dir !== pkg && isAddon(dir)) return decided(`forks`)
    let manifest
    try {
      manifest = JSON.parse(readFileSync(join(dir, `package.json`), `utf8`))
    } catch {
      continue
    }
    for (const name of Object.keys({
      ...manifest.dependencies,
      ...manifest.peerDependencies,
      ...(dir === pkg ? manifest.devDependencies : {}),
    })) {
      const found = locate(dir, name, stamps)
      if (found) queue.push(found)
    }
  }
  return decided(`threads`)
}

/** Where Node finds package `name` from directory `from`, by its real path. */
function locate(from, name, stamps) {
  // A scoped package installed into a scope directory that exists changes
  // only that directory.
  const scope = name.startsWith(`@`) ? [name.split(`/`)[0]] : []
  for (let dir = from; ; dir = dirname(dir)) {
    // A package installed later into any node_modules looked through.
    for (const path of [
      join(dir, `node_modules`),
      ...scope.map((s) => join(dir, `node_modules`, s)),
    ])
      stamps.push([path, stampOf(path)])
    const candidate = join(dir, `node_modules`, name)
    if (existsSync(join(candidate, `package.json`)))
      return realPathOf(candidate)
    if (dirname(dir) === dir) return undefined
  }
}

const holdsAddon = (dir) => {
  try {
    return readdirSync(dir).some((file) => file.endsWith(`.node`))
  } catch {
    return false
  }
}
const isAddon = (dir) =>
  existsSync(join(dir, `binding.gyp`)) ||
  holdsAddon(dir) ||
  holdsAddon(join(dir, `build`, `Release`)) ||
  (existsSync(join(dir, `prebuilds`)) &&
    readdirSync(join(dir, `prebuilds`)).some((platform) =>
      holdsAddon(join(dir, `prebuilds`, platform)),
    ))
