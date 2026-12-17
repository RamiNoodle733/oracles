// The static half of a check: what the report owes before any test runs
// (check.mjs). It instruments each source file (schemata.mjs), reads every
// oracle file's `owns` declaration and refuses a broken one, resolves each
// function's owners through the type checker (owners.mjs), and names the
// function each mutant belongs to. It reads only files, so the CLI's own
// oracle checks it in-process.
import { createHash } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { packagePath } from './args.mjs'
import { isWithin, posix, relativeWithin } from './paths.mjs'
import { declarationsOf } from './declarations.mjs'
import { Refusal } from './ending.mjs'
import { ownership, splitEntry } from './owners.mjs'
import { judgedSources } from './plan.mjs'
import { instrument } from './schemata.mjs'

// The TypeScript the analysis reads with (declarations.mjs).
export { cliTypeScript } from './declarations.mjs'

/**
 * Whether a path is a runner copy of a test file (check.mjs, runBatch), this
 * process's or one that a check which died left behind. Discovery skips
 * copies: a copy is never a test file.
 */
export const isRunnerCopy = (path) => basename(path).startsWith(`.oracle-gaps-`)

// One compiler host per TypeScript copy, and the last analysis of each
// package. The host keeps every file it parsed, the declarations under
// node_modules (the standard library's, a dependency's) and the package's
// own files alike, until its text changes or a program no longer holds it;
// every read is an input, a dependency's too (register M-10). A later
// program then reuses the parsed and bound file instead of parsing it
// again, which makes each later program several times faster to build;
// through the daemon, a check after an edit parses only the files the edit
// touched. The last analysis keeps the package's program, which its
// ownership closes over, and the ownership read from it, with the key of
// what it was read from: the `owns` declarations, the text of every file in
// the program, and the package's manifest and lockfile. Resolving the reference trees through the
// type checker is the analysis's cost (3.3 s on TanStack DB's `db` package,
// where the program itself builds in 0.24 s and binds in 0.11 s), and an edit to a test file
// changes none of those inputs. The ownership closes over its program, so
// one program stays in memory: the last package's, never two, and a process
// that analyzes many packages in turn keeps only the latest.
const hosts = new WeakMap()
const analyses = new WeakMap()
const compilerOptions = (ts) => ({
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
})
const inDependencies = (name) => name.includes(`/node_modules/`)
function hostFor(ts) {
  if (!hosts.has(ts)) {
    const base = ts.createCompilerHost(compilerOptions(ts))
    const kept = new Map()
    const host = {
      ...base,
      kept,
      getSourceFile(name, language, onError, fresh) {
        // Each file read for a program is the analysis moving on, so a
        // program over many files beats as it builds (issue #173).
        host.progress()
        // A file is parsed again only when its text changed, a dependency's
        // declaration file too: an edit under node_modules with no lockfile
        // change is an input as any other (review of #314, F7).
        const text = base.readFile(name)
        const known = kept.get(name)
        // A file that is gone reads as undefined, which no kept text equals
        // unless it was already gone: a deleted file is not served.
        if (known && known.text === text) return known.file
        const file = base.getSourceFile(name, language, onError, fresh)
        // The text the tree was parsed from, should the file change between
        // the two reads, and its hash once the key asks for it.
        kept.set(name, { text: file?.text ?? text, file, hash: undefined })
        return file
      },
    }
    hosts.set(ts, host)
  }
  return hosts.get(ts)
}
/** The lockfile that pins the package's dependencies, if any. */
function lockfileOf(pkg) {
  for (let dir = pkg; ; dir = dirname(dir)) {
    for (const name of [`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`])
      if (existsSync(join(dir, name))) return join(dir, name)
    if (dirname(dir) === dir) return undefined
  }
}
const textOf = (path) => {
  try {
    return readFileSync(path, `utf8`)
  } catch {
    return ``
  }
}
/** The manifests that scope a file: each package.json from its directory up to the package's. */
function manifestsOf(pkg, file) {
  const found = []
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = join(dir, `package.json`)
    if (existsSync(manifest)) found.push(manifest)
    if (dir === pkg || dirname(dir) === dir) return found
  }
}
/**
 * The program over `roots` and the ownership read from it and
 * `declarations`, or the package's last ownership when it was read from the
 * same declarations, the same text of every program file (a dependency's
 * declarations included; their hashes are kept with the parsed file), and
 * the same resolution inputs: the lockfile and every manifest that scopes a
 * program file, whose `imports` and `exports` decide which file an import
 * reaches. A changed resolution input also drops the
 * host's kept dependency files. Every program is built afresh, never from
 * the last one: TypeScript would reuse the last program's module
 * resolutions for an unchanged file (this host has no invalidation hook),
 * so a new file that changes what an import reaches would go unseen. The
 * build itself costs little (0.3 s on TanStack DB's `db` package) once the
 * host has the parsed files.
 */
function analysisOf(ts, pkg, roots, declarations, progress) {
  const host = hostFor(ts)
  // The host serves this analysis: the files it reads are its progress.
  host.progress = progress
  // One package's analysis: a daemon serves one package, and a process that
  // analyzes many (the CLI's own oracle) must not keep a program for each.
  const last = analyses.get(ts)?.pkg === pkg ? analyses.get(ts) : undefined
  // The program's files are known only once it is built, so the manifests
  // that scope them come from the last program's files and the roots; a new
  // file's manifest is read at the check after the one that adds it, which
  // the file's own text already invalidates.
  const scoped = new Set([join(pkg, `package.json`)])
  for (const file of [
    ...roots,
    ...(last?.program.getSourceFiles().map((f) => f.fileName) ?? []),
  ])
    if (!inDependencies(file) && isWithin(pkg, file))
      for (const manifest of manifestsOf(pkg, file)) scoped.add(manifest)
  const lockfile = lockfileOf(pkg)
  const dependencies = createHash(`sha1`)
  for (const manifest of [...scoped].sort())
    dependencies.update(`\0${manifest}\0`).update(textOf(manifest))
  dependencies.update(`\0lockfile\0`).update(lockfile ? textOf(lockfile) : ``)
  const resolution = dependencies.digest(`hex`)
  const sameResolution = last?.dependencies === resolution
  if (last && !sameResolution)
    for (const name of host.kept.keys())
      if (inDependencies(name)) host.kept.delete(name)
  const program = ts.createProgram(roots, compilerOptions(ts), host)
  // A package file the program no longer holds (renamed, deleted) leaves
  // the host's memory.
  const held = new Set(program.getSourceFiles().map((file) => file.fileName))
  for (const name of host.kept.keys())
    if (!inDependencies(name) && !held.has(name)) host.kept.delete(name)
  const hash = createHash(`sha1`)
  hash.update(resolution)
  hash.update(JSON.stringify([...declarations].sort()))
  // Each file's text (a dependency's through the hash kept with its parsed
  // file, so an unchanged declaration costs no second pass over its text),
  // and for a package file, the file each of its imports reaches: a
  // manifest outside the scoped ones (a directory import's own, whose
  // `main` points elsewhere) can change that with every text unchanged.
  const textHashOf = (file) => {
    const entry = host.kept.get(file.fileName)
    if (entry?.file !== file)
      return createHash(`sha1`).update(file.text).digest(`hex`)
    entry.hash ??= createHash(`sha1`).update(file.text).digest(`hex`)
    return entry.hash
  }
  for (const file of [...program.getSourceFiles()].sort((a, b) =>
    a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0,
  )) {
    hash.update(`\0${file.fileName}\0`)
    if (inDependencies(file.fileName)) hash.update(textHashOf(file))
    else {
      hash.update(file.text)
      for (const usage of file.imports ?? []) {
        const resolved = program.getResolvedModule?.(
          file,
          usage.text,
          ts.getModeForUsageLocation?.(file, usage, compilerOptions(ts)),
        )
        hash.update(
          `\0${usage.text}\0${resolved?.resolvedModule?.resolvedFileName ?? ``}`,
        )
      }
    }
  }
  const key = hash.digest(`hex`)
  const owned =
    last?.key === key
      ? last.owned
      : ownership(ts, program, pkg, declarations, progress)
  analyses.set(ts, { pkg, program, owned, key, dependencies: resolution })
  return owned
}

/**
 * Test-only (README "Test hooks"): the analysis's pause point. With
 * ORACLE_GAPS_TEST_PAUSE_AT=daemon-analysis, the first analysis after the
 * arm file (ORACLE_GAPS_TEST_PAUSE_ARM) exists writes its process id to the
 * mark (ORACLE_GAPS_TEST_PAUSE_MARK), whole, and holds its thread,
 * synchronously, as a large package's type checking does (issue #173),
 * until the release file (ORACLE_GAPS_TEST_PAUSE_RELEASE) exists: released
 * by the test, never by time. While it holds it moves on, as a long healthy
 * analysis does (`progress`); at `daemon-analysis-stuck` it does not, as an
 * analysis stuck in one step would. At `daemon-analysis-exit` the thread
 * exits with code 7 once it has written the mark, as a thread that dies of
 * something other than memory would. The mark keeps it from holding again.
 * A hold that no test releases within 120 s throws, so a test that forgets
 * fails rather than hangs.
 */
function holdAnalysis(progress) {
  const {
    ORACLE_GAPS_TEST_PAUSE_AT: at,
    ORACLE_GAPS_TEST_PAUSE_MARK: mark,
    ORACLE_GAPS_TEST_PAUSE_RELEASE: release,
    ORACLE_GAPS_TEST_PAUSE_ARM: arm,
  } = process.env
  if (
    ![
      `daemon-analysis`,
      `daemon-analysis-stuck`,
      `daemon-analysis-exit`,
    ].includes(at) ||
    mark === undefined ||
    release === undefined ||
    (arm !== undefined && !existsSync(arm)) ||
    existsSync(mark)
  )
    return
  writeFileSync(`${mark}.tmp`, `${process.pid}`)
  renameSync(`${mark}.tmp`, mark)
  if (at === `daemon-analysis-exit`) process.exit(7)
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (const began = Date.now(); !existsSync(release);) {
    if (Date.now() - began > 120_000)
      throw new Error(`the analysis's test-only hold was never released`)
    Atomics.wait(wait, 0, 0, 50)
    if (at === `daemon-analysis`) progress()
  }
}

/**
 * The judged sources (`given`, the --source files, or with none every file
 * an owns entry names), their instrumented code, the mutants (each with its
 * function), the oracle files' declarations, and the ownership. `testFiles` are the
 * absolute paths of every test file the package's config includes. A
 * declaration that names nothing, a list that is not a literal, or an entry
 * that names a missing file or function throws, because it would hide gaps.
 * A run with no oracle file, or in which no function of a selected source
 * has an owner through the call trees, throws too. `progress` is called each
 * time the analysis moves on: a test file read, a source instrumented, a
 * file parsed for the program, a function walked for its owners
 * (analysis-thread.mjs beats on it). A `holdable` analysis may hold at the
 * test-only pause point (holdAnalysis); the session's analysis thread is
 * holdable only in the daemon, so the cold check of a CLI that fell back
 * never takes the hold.
 */
export function analyze(
  ts,
  pkg,
  given,
  testFiles,
  progress = () => {},
  { holdable = false } = {},
) {
  if (holdable) holdAnalysis(progress)
  const relative = (file) => relativeWithin(pkg, file) ?? posix(file)
  // An oracle file is a test file that calls `oracleProperty`, or passes an
  // object with an `owns` key to a call outside an assertion's arguments,
  // such as a wrapper's (declarations.mjs).
  const declarations = new Map()
  for (const file of testFiles) {
    const declared = declarationsOf(posix(file), readFileSync(file, `utf8`), ts)
    progress()
    if (!declared.oracleFile) continue
    if (declared.problem)
      throw new Refusal(
        `${relative(file)}: ${declared.problem}`,
        `Write the owns list as a literal array of strings, such as owns: ['src/x.ts#run'].`,
      )
    // Each entry's file as the package names it, as `--source` is.
    const entries = declared.entries.map((entry) => {
      const [source, fn] = splitEntry(entry)
      let named
      try {
        named = packagePath(pkg, source)
      } catch (error) {
        throw new Refusal(
          `${relative(file)}: owns entry ${entry}: ${error.message}`,
          `Name a file inside the package in this owns entry.`,
        )
      }
      // A path that cannot be inspected (a cyclic link throws ELOOP) is
      // missing, as `existsSync` read it before the directory check.
      const found = (() => {
        try {
          return statSync(join(pkg, named), { throwIfNoEntry: false })
        } catch {
          return undefined
        }
      })()
      if (!found)
        throw new Refusal(
          `${relative(file)}: owns entry ${entry} names a missing file, ${source}`,
          `Correct the file in this owns entry, relative to the package.`,
        )
      // An entry names a file, or a function of one (decision by Kyle
      // Mathews, 2026-12-15: a directory entry is refused).
      if (!found.isFile())
        throw new Refusal(
          `${relative(file)}: owns entry ${entry} names a directory, ${source}`,
          `Name a file in this owns entry, or a function of one, such as src/x.ts#run.`,
        )
      return fn === undefined ? named : `${named}#${fn}`
    })
    declarations.set(file, entries)
  }
  // A run that owns nothing would read every mutant as uncovered, so it is
  // refused here, once (maintainer decision, 2026-11-10).
  if (declarations.size === 0)
    throw new Refusal(
      `no oracle file: no test file calls oracleProperty, so no file owns any selected source`,
      `Declare owns: ['src/x.ts#fn'] in the oracleProperty call of the oracle that judges these sources.`,
    )
  // With no --source, the run judges every file an owns entry names.
  const sources = judgedSources(
    given,
    [...declarations.values()].flat().map((entry) => splitEntry(entry)[0]),
  )
  const instrumented = new Map()
  const childInstrumented = new Map()
  const mutants = []
  for (const source of sources) {
    const path = realpathSync(join(pkg, source))
    const result = instrument(
      ts,
      path,
      readFileSync(path, `utf8`),
      source,
      mutants.length,
    )
    instrumented.set(path, result.code)
    childInstrumented.set(path, result.childSource)
    mutants.push(...result.mutants)
    progress()
  }
  // A function's owners are the oracle files whose `owns` reference trees
  // contain it; only their tests judge its mutants. The type checker reads
  // the package from the sources and the files owns names.
  const owned = analysisOf(
    ts,
    pkg,
    [
      ...new Set([
        ...sources,
        ...[...declarations.values()]
          .flat()
          .map((entry) => splitEntry(entry)[0]),
      ]),
    ].map((source) => posix(join(pkg, source))),
    declarations,
    progress,
  )
  // A bad entry is named before the run's lack of an owner, which it can
  // cause: the entry is what the author must fix.
  for (const [file, entries] of declarations)
    for (const entry of entries) {
      const [source, fn] = splitEntry(entry)
      if (fn !== undefined && !owned.has(source, fn))
        throw new Refusal(
          `${relative(file)}: owns entry ${entry} names no function in ${source}`,
          `Name a function or module-level variable that ${source} defines in this owns entry, such as ${source}#run, ${source}#Class.method, or ${source}#TABLE.`,
        )
    }
  // Owned through the call trees, which may reach a selected source from an
  // entry in another file.
  if (!sources.some((source) => owned.ownsAny(source)))
    throw new Refusal(
      `no file owns any selected source: no function of a --source file has an owner`,
      `Add an owns entry for a function of a --source file to the oracle that judges it.`,
    )
  // Each mutant belongs to the innermost unit (a function or module data)
  // whose text holds its site; its key reads that unit's name, and its
  // owners are that unit's.
  for (const mutant of mutants)
    mutant.function = owned.at(mutant.source, mutant.position).name
  return {
    sources,
    instrumented,
    childInstrumented,
    mutants,
    declarations,
    owned,
  }
}
