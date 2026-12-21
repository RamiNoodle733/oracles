/**
 * # The gap report's static laws, checked in-process
 *
 * Laws 1, 2, 3 (its static part), 6, and 8 (its key part) of the gap report
 * (gap-report-oracle.property.test.mjs states them in full) decide what the
 * report owes before any test runs: which operator mutants exist, which are
 * probe-only code, which oracle files own each function's call tree, which
 * declarations refuse the run, and each mutant's key. The CLI computes all of
 * them in `analyze` (analysis.mjs) and `keyAndSelect` (report.mjs), from files
 * alone. This oracle writes each generated fixture to a scratch package and
 * calls those functions directly, without Vitest or a child process, so a
 * history costs tens of milliseconds and a campaign a few seconds. The
 * end-to-end oracle keeps the laws that need real test runs.
 *
 * ```ts
 * analyze(ts, pkg, sources, testFiles) // → the operator mutants, the probe-only code, and each function's owners
 * analyze(ts, pkg, sources, [fileWithANonLiteralOwnsList]) // → refuses the run
 * keyAndSelect(mutants, { only, sample, sources }) // → each mutant's stable key
 * parseArgs([`--package`, dir, `--source`, `src/x.ts`]) // → the run's options
 * ```
 *
 * Laws, checked in this order:
 *
 * - **Refusal.** An owns entry that names no function, an entry that names a
 *   missing file, and an owns list that is not a literal each refuse, naming
 *   the cause. A declaration fault is named even when the run also owns no
 *   selected source: the fault is the cause the author must fix first. An owner whose tests fail, and a Vitest config with
 *   `test.projects`, are runtime refusals, so here they must not refuse.
 * - **Rune placement.** Instrumenting a source does not change whether it
 *   compiles. In a Svelte module, every rune call stays where Svelte allows
 *   it: `$state` and `$derived` (and `.raw`, `.by`) as a variable's
 *   initializer, `$effect` (and `.pre`) as a statement. The judge is
 *   Svelte's placement rule (the compiler's `state_invalid_placement` and
 *   `effect_invalid_placement` errors), restated over the instrumented text.
 * - **Enumeration.** The mutant set is the model's: each site by its source,
 *   function, line, operator, and order on the line.
 * - **Probe-only code.** Each mutant is marked as probe code exactly when the
 *   model says its site is probe-only code.
 * - **Ownership.** A mutant's function has reachable owners exactly when the
 *   model's call trees contain it, and listing owners exactly when an entry
 *   names that function, an enclosing function whose text defines it, or its
 *   whole file. A snapshot round trip preserves both sets. Module-level data is a unit of its own, named
 *   by its variable: owned through the functions that read it, by an owns
 *   entry that names it, or by a whole-file entry, and what its initializer
 *   holds is in its tree (F10). An `owns` key inside an assertion's
 *   arguments (`expect(x).toEqual({ owns: [...] })`, `assert.deepEqual`,
 *   `chai.expect`, `expectTypeOf`, and the other forms of ASSERTION_FORMS)
 *   is data that the test compares: it makes no oracle file and refuses
 *   nothing, literal or not (review of remove/declare-oracle, 2026-11-11).
 * - **Keys.** Each mutant's key is the model's anchor.
 * - **Selected keys.** A run that selects mutants (`--only`, `--sample`)
 *   keys each selected mutant as the full run does: keys are numbered over
 *   the whole mutant list before any selection, so a partial run and a full
 *   run agree on every key they share.
 * - **Help.** `index.mjs --help` prints the usage text (args.mjs) for any
 *   package directory, with no `--package`, and exits 0. The usage text is
 *   plain, with no `oracle-gaps:` prefix and no done line: `--help` is an
 *   exempt line of P10 (the register's M entry "`--help` is exempt",
 *   2026-11-16), so this law owes exactly that text on stdout.
 * - **Report-shaped ending** (law 12 of the end-to-end oracle, stated in
 *   gap-report-model-oracle.mjs). Bad arguments refuse the run through the
 *   real CLI, with or without `--daemon`: it exits 2 and prints a
 *   `refused:` block that names the bad option or path and a `fix:` line
 *   that offers no way around the fix, with no stack frames.
 * - **Key stability.** After the history's stability edit, every mutant
 *   that existed before keeps its key, its probe mark, and its ownership.
 *
 * Authority: as for the end-to-end oracle (the maintainer's gap-check
 * decisions in design runs v11, v14, and v19). The split itself follows the
 * frozen design's plan for the checker's oracle (v19 P10, F4: an oracle over
 * the checker's pure core, beside its process shell) and the maintainer's
 * budget of a few seconds for an incremental test run (2026-11-05).
 *
 * Each `--source` path comes from the history in one of its spellings
 * (`src/x.ts`, `./src/x.ts`, `src/../src/x.ts`, an absolute path through a
 * symbolic link to the package, and, only where the filesystem ignores
 * letter case, `src/X.ts`; a source may sit under `..gen/`, a directory of
 * the package whose name starts with `..`) through the CLI's own
 * argument parser, and the model names every source by its path in the
 * package whatever the spelling. Beside the end-to-end grammar, the witness
 * module here also holds functions that share a name in one file (a class
 * method and an object-literal method named alike, two nested helpers named
 * alike), a getter and setter pair, and a class-field arrow, and the
 * history may hold a Svelte module of rune statements (`src/state.svelte.ts`)
 * and a library call to a function named `$derived`, which outside Svelte is
 * an ordinary name.
 *
 * Limits: the grammar and model are the end-to-end oracle's
 * (gap-report-model-oracle.mjs), with its limits. Whether a mutant is
 * killed, and anything else that needs a test run, is the end-to-end
 * oracle's. A function defined inside an owned function is owned with it,
 * called or not (`w_dead`, `w_closure`; maintainer decision, 2026-11-08).
 * The same-line witness `w_pair` is uncovered and judges names only. No test
 * calls the same-named functions, accessors, or field
 * arrows, so their outcomes beyond ownership are not judged. The rune
 * judge restates Svelte's rule; the Svelte compiler itself is not installed
 * here, so a rune placement the rule does not name (`$props`, `$bindable`,
 * `$inspect`, a class field's rune, a rune in a `.svelte` component) is not
 * generated. An owns entry that names two functions of one name owns both,
 * but only the getter and setter pair is generated as such an entry's
 * target. An authored mutant's `source` field is used as written.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../src/oracle-property.ts'
import { analyze, isRunnerCopy } from './analysis.mjs'
import { Refusal } from './ending.mjs'
import { ownershipView } from './owners.mjs'
import {
  ASSERTION_FORMS,
  DERIVED,
  DERIVED_INPUTS,
  LIB,
  RUNES,
  SOURCE,
  derivedExpected,
  edited,
  endingOf,
  fixtureFiles,
  histories,
  interpret,
  model,
  MODULE_DATA,
  EXPORT_FORMS,
  DOTGEN,
  ownersOf,
  ownsNothing,
  probeHelpers,
  refusalBreach,
  resolveHistory,
  removePath,
  outsideOf,
  ownedFilesOf,
  sourceArgument,
  caseless,
  writeFixture,
  written,
} from './gap-report-model-oracle.mjs'
import { parseArgs, usage } from './args.mjs'
import { posix } from './paths.mjs'
import { keyAndSelect } from './report.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ts = createRequire(join(here, `../package.json`))(
  `typescript-for-tanstack-oracles`,
)

// ## Production driver
//
// The driver writes the fixture as the end-to-end driver does, lists the
// test files the fixture's Vitest config includes (`tests/**/*.test.ts`)
// less the runner copies, as the CLI's discovery does (`isRunnerCopy`; the
// end-to-end oracle checks that discovery), reads the source files from a
// `--source` argument in the history's spelling as the CLI does
// (`parseArgs`), and calls `analyze` and `keyAndSelect`. It records a
// refusal's message, or each mutant's site, probe mark, ownership, and key,
// and the instrumented text of the Svelte module, if there is one. For a
// stability history it rewrites the source and records the same again.
// The same fixture's analysis with no --source and with --no-mutants
// (decisions by Kyle Mathews, 2026-12-15): the options it parses, the files
// it judges, and each mutant's file, key, and owners, or its refusal.
// A fixture's oracle file as the package names it: its path under tests/.
const packaged = (file) => {
  const at = posix(file).lastIndexOf(`tests/`)
  return at < 0 ? posix(file) : posix(file).slice(at)
}

// The files a --gaps-of run with no --source judges: as any run with no
// --source, every file an owns entry names, so its options give none; the
// earlier check's files do not set them (decision by Kyle Mathews,
// 2026-12-17: --gaps-of only selects that check's gaps). The check judged
// the main source, a file that is gone, and a file outside the package.
function replaySourcesOf(dir) {
  const earlier = join(dir, `earlier-check`)
  const outside = `${dir}-outside.ts`
  mkdirSync(earlier, { recursive: true })
  writeFileSync(outside, `export const outside = 1\n`)
  writeFileSync(
    join(earlier, `results.json`),
    JSON.stringify({
      options: {
        sources: [SOURCE, `src/gone.ts`, `../${basename(outside)}`],
      },
      results: [],
    }),
  )
  try {
    return (
      parseArgs([`--package`, dir, `--gaps-of`, earlier], dir).sources ?? null
    )
  } catch (error) {
    return String(error?.message ?? error)
      .replaceAll(posix(dir), `<package>`)
      .replaceAll(dir, `<package>`)
  } finally {
    rmSync(earlier, { recursive: true, force: true })
    rmSync(outside, { force: true })
  }
}

// --no-mutants with options that select mutants: it is a setting of its
// own, and they change nothing (decision by Kyle Mathews, 2026-12-17), so
// the arguments parse, with --no-mutants on. Their options, or the refusal.
function selectedNoMutantsOf(dir) {
  try {
    const options = parseArgs(
      [`--package`, dir, `--no-mutants`, `--only`, `x.ts:M1`, `--sample`, `1`],
      dir,
    )
    return { noMutants: options.noMutants }
  } catch (error) {
    return {
      refusal: String(error?.message ?? error)
        .replaceAll(posix(dir), `<package>`)
        .replaceAll(dir, `<package>`),
    }
  }
}

function unsourcedOf(dir, tests) {
  try {
    const options = parseArgs([`--package`, dir, `--no-mutants`], dir)
    const { sources, mutants, owned } = analyze(ts, dir, options.sources, tests)
    return {
      given: options.sources ?? null,
      noMutants: options.noMutants,
      sources,
      mutants: keyAndSelect(mutants, { sources }).map((m) => ({
        source: m.source,
        key: m.key,
        // Each owner relative to the package, so two runs of one history
        // record one trace.
        owners: [...owned.at(m.source, m.position).owners].map(packaged).sort(),
      })),
    }
  } catch (error) {
    return {
      refusal: String(error?.message ?? error)
        .replaceAll(posix(dir), `<package>`)
        .replaceAll(dir, `<package>`),
    }
  }
}

function analyzeFixture(dir, files, plan) {
  writeFixture(dir, files)
  const tests = readdirSync(join(dir, `tests`))
    .filter((name) => name.endsWith(`.test.ts`) && !isRunnerCopy(name))
    .map((name) => join(dir, `tests`, name))
  // `--help` names no package; the CLI itself must print the usage text.
  const help = helpOf(dir)
  try {
    // Without --no-mutants the option is off: it is read only when given.
    const { sources, noMutants } = parseArgs(
      [`--package`, dir, `--source`, sourceArgument(plan, `${dir}.link`)],
      dir,
    )
    const outputs = defaultOutputsOf(dir, sources)
    const { mutants, owned, instrumented } = analyze(ts, dir, sources, tests)
    const crossed = ownershipView(owned.snapshot(sources, tests))
    // Owners are test files, recorded relative to the package: the scratch
    // package's absolute path differs between two runs of one history.
    const ownerFiles = (files) =>
      [...files].map((file) => posix(relative(dir, file))).sort()
    // A run's keys come from the whole mutant list, whatever its selection
    // (--only, --sample). The full run's keys are the reference, read before
    // any selection runs; a selected run must key each mutant it selects the
    // same way.
    const full = keyAndSelect(mutants, { sources }).map((m) => ({
      id: m.id,
      source: m.source,
      function: m.function,
      line: m.line,
      operator: m.operator,
      probe: m.probeGuard === true,
      owned: owned.at(m.source, m.position).owners.size > 0,
      listed: owned.at(m.source, m.position).listed.size > 0,
      owners: ownerFiles(owned.at(m.source, m.position).owners),
      listings: ownerFiles(owned.at(m.source, m.position).listed),
      crossedOwners: ownerFiles(crossed.at(m.source, m.position).owners),
      crossedListings: ownerFiles(crossed.at(m.source, m.position).listed),
      key: m.key,
    }))
    const only = new Set(mutants.filter((_, i) => i % 2 === 0).map((m) => m.id))
    const keyed = (selected) => selected.map((m) => ({ id: m.id, key: m.key }))
    return {
      unsourced: unsourcedOf(dir, tests),
      replaySources: replaySourcesOf(dir),
      selectedNoMutants: selectedNoMutantsOf(dir),
      noMutants,
      outputs,
      help,
      selection: {
        only: keyed(keyAndSelect(mutants, { only, sources })),
        sample: keyed(keyAndSelect(mutants, { sample: 1, sources })),
      },
      mutants: full,
      runes: plan.runesSource
        ? instrumented.get(realpathSync(join(dir, RUNES)))
        : undefined,
      derived: plan.derived
        ? {
            code: instrumented.get(realpathSync(join(dir, DERIVED))),
            numbers: mutants
              .filter((m) => m.source === DERIVED)
              .map((m) => m.number),
          }
        : undefined,
    }
  } catch (error) {
    return {
      help,
      // A refusal (exit 2), or another error the analysis threw, which the
      // CLI reports as an internal error (exit 3).
      refused: error instanceof Refusal,
      // Keep an absolute spelling visibly absolute without keeping the
      // scratch package's random identity in the repeatability trace.
      refusal: String(error?.message ?? error)
        .replaceAll(posix(dir), `<package>`)
        .replaceAll(dir, `<package>`),
    }
  }
}

// The default output of three runs, two of this package and one of another
// package (a sibling, made for the run). The driver records relations, not
// the paths: whether each output is a directory under its own package's
// state, and which pairs of outputs are the same directory.
function defaultOutputsOf(dir, sources) {
  const other = realpathSync(mkdtempSync(join(here, `.scratch-`)))
  writeFileSync(
    join(other, `package.json`),
    `{"name":"other","private":true}\n`,
  )
  // The other package holds the same source files, which --source must name.
  for (const source of sources) {
    mkdirSync(dirname(join(other, source)), { recursive: true })
    writeFileSync(join(other, source), ``)
  }
  try {
    const run = (pkg) =>
      parseArgs([`--package`, pkg, `--source`, sources.join(`,`)], pkg).out
    const outs = [run(dir), run(dir), run(other)]
    // The OS temporary directory by its native real path (the realpath rule):
    // a JavaScript realpath keeps an 8.3 name such as RUNNER~1 on Windows.
    const temp = realpathSync.native(tmpdir()) + sep
    return {
      // Under the OS temp directory, which the OS cleans, and never in the
      // package (maintainer decision, 2026-11-11).
      contained: outs.map(
        (out, i) =>
          out.startsWith(temp) && !out.startsWith([dir, dir, other][i] + sep),
      ),
      // Each package's outputs lie in a directory of their own, which is not
      // the temp directory itself or a shared `oracle-gaps` directory.
      keyed: [
        dirname(dirname(outs[0])) === dirname(dirname(outs[1])),
        dirname(dirname(outs[0])) !== dirname(dirname(outs[2])),
        ![`oracle-gaps`, ``].includes(
          dirname(dirname(outs[0])).slice(temp.length),
        ),
      ],
      // Pairs: the two runs of one package, then each with the other package.
      same: [outs[0] === outs[1], outs[0] === outs[2], outs[1] === outs[2]],
    }
  } finally {
    rmSync(outsideOf(other), { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
}

// Each run's default output is a directory of its own under its package's
// state in the OS temp directory, keyed by the package (the freeze's
// namespacing decision of 2026-11-10: never a shared /tmp/oracle-gaps; the
// maintainer's decision of 2026-11-11: nothing in the repository), so runs
// of one package and of two packages never collide.
function outputNamespace({ contained, same, keyed }) {
  if (!contained.every(Boolean))
    return violation(
      `static`,
      `a run's default output is not under the OS temp directory, or is in its package`,
      `output namespace`,
    )
  if (!keyed.every(Boolean))
    return violation(
      `static`,
      `the default outputs of two packages share one state directory, or one package's runs do not`,
      `output namespace`,
    )
  if (same.some(Boolean))
    return violation(
      `static`,
      `two runs share one default output directory`,
      `output namespace`,
    )
  return undefined
}

/** What `index.mjs --help` prints when run in a directory, and its status. */
function helpOf(dir) {
  const run = spawnSync(process.execPath, [join(here, `index.mjs`), `--help`], {
    cwd: dir,
    encoding: `utf8`,
  })
  return { status: run.status, printed: run.stdout.trimEnd() }
}

// ## Argument refusals (law 12)
//
// The CLI's arguments are its documented interface (the usage text in
// args.mjs): `--package <dir>` is required, `--source <src/x.ts,...>` is
// optional (decision by Kyle Mathews, 2026-12-15: with none, the run judges
// every file an owns entry names), each source is a file that exists inside
// the package, `--env-prefix`
// names an environment variable prefix, `--seed` is an integer (the
// framework's `${prefix}_SEED` rule), the counts and limits (`--contexts`,
// `--sample`, `--test-timeout`, `--hang-limit`, `--first-limit`) are
// positive integers, `--pool` is `threads` or `forks`, `--config` names a
// file of the package (relative to `--package`; maintainer finding F12,
// 2026-11-10), `--diff-base` names a commit of the git repository that
// holds the package (a branch, a tag, or a commit id that exists; not a
// range, a blob, an option, or nothing), `--mutants` names a
// directory that exists and holds valid authored mutants (authored.mjs: JSON,
// every field, ids of their own), an option that takes a value has one, and
// no other option exists. Arguments that break one of these refuse the run
// (law 12, gap-report-model-oracle.mjs), and the cause names what the author
// wrote wrong: the option, the path, or the mutant file. Each history
// carries one such fault, made from its own fixture's valid arguments, and
// the driver runs the real CLI (index.mjs) with it, with `--daemon` or
// without: a daemon run parses its arguments in the CLI before it sends
// them, so both refuse alike. With `--out`, the run knows its output
// directory even though the rest of its arguments do not parse, so the
// refusal is written there; the driver first leaves an earlier run's
// results.json and error.log in it, and the refusal must replace the one and
// remove the other. Without `--out`, the law judges the block alone.
const countOptions = [
  `--contexts`,
  `--sample`,
  `--test-timeout`,
  `--hang-limit`,
  `--first-limit`,
]
const argumentKinds = [
  `noPackage`,
  `missingPackage`,
  `envPrefix`,
  `outsideSource`,
  `seed`,
  `count`,
  `pool`,
  `noValue`,
  `unknown`,
  `missingMutants`,
  `absentSource`,
  `directorySource`,
  `missingConfig`,
  `directoryConfig`,
  `badMutantJson`,
  `mutantLacksField`,
  `repeatedMutantIds`,
  `unknownDiffBase`,
  // --gaps-of names a check that ran with --no-mutants, which judged no
  // mutant (decision by Kyle Mathews, 2026-12-16: refuse it, exit 2).
  `gapsOfNoMutants`,
]
const argumentStates = [
  ...argumentKinds.map((kind) => `refused arguments: ${kind}`),
  `refused arguments through --daemon`,
  `a refusal longer than a pipe's buffer`,
  `a refusal written over an earlier run's output`,
]
const badArguments = fc.record({
  kind: fc.constantFrom(...argumentKinds),
  option: fc.constantFrom(...countOptions),
  value: fc.constantFrom(`0`, `-3`, `1.5`, `x`, ``),
  daemon: fc.boolean(),
  // An unknown option whose name runs past a pipe's buffer (64 KB on
  // macOS), so its refusal reaches the reader only if the CLI exits after
  // its output is written.
  long: fc.boolean(),
  // Whether the arguments name an output directory (`--out`).
  out: fc.boolean(),
  // A `--diff-base` that names no commit of the fixture's repository (the
  // repository that holds this file): a name git does not know, a commit id
  // of the right shape that no object has, a range, a blob, an option of
  // `git diff`, and an empty value. Drawn last, so the fields above draw as
  // before.
  rev: fc.constantFrom(
    `no-such-rev`,
    `0000000000000000000000000000000000000000`,
    `HEAD..HEAD`,
    `HEAD:package.json`,
    `--cached`,
    ``,
  ),
})
// An `owns` key in an assertion's arguments in the ordinary test file, such
// as `expect(x).toEqual({ owns: [...] })`: none, or an assertion form of
// ASSERTION_FORMS with a literal list or a list that is not a literal. It
// declares no ownership, so the model ignores it.
const assertionForms = Object.keys(ASSERTION_FORMS)
const matcherOwns = fc.oneof(
  { weight: 2, arbitrary: fc.constant(`none`) },
  {
    weight: 1,
    arbitrary: fc.record({
      form: fc.constantFrom(...assertionForms),
      list: fc.constantFrom(`literal`, `nonLiteral`),
    }),
  },
)
// Each history of the shared grammar, with its argument fault and its
// matcher's `owns`.
// The end-to-end dimensions the static oracle does not draw: `logBlocked`
// (a stream log the run cannot write) and `overlap` (a second run on a live
// output directory). The static run creates no stream log and starts no
// second CLI process, so these are off for it by deliberate scope; the
// end-to-end oracle (gap-report-oracle) owns both (F3 and F4 of the review of
// #57).
const staticResolve = (history) =>
  resolveHistory({ ...history, logBlocked: false, overlap: false })
const argumentHistories = fc.tuple(histories, badArguments, matcherOwns).map(
  ([history, bad, matcher]) => ({
    ...history,
    badArguments: bad,
    matcherOwns: matcher,
  }),
  (value) => {
    const { badArguments: bad, matcherOwns: matcher, ...history } = value
    return [history, bad, matcher]
  },
)
// An authored mutant with every field (authored.mjs).
const authoredMutant = (id) => ({
  id,
  source: SOURCE,
  find: `return`,
  replace: `return`,
  intent: `none`,
  author: `the static oracle`,
})
// The model: each fault's arguments, built from the fixture's valid ones
// (`--package <dir> --source <sources>`), the files a fault's `--mutants`
// directory holds, and what its cause must name.
function argumentFault(bad, dir, sources) {
  const valid = [`--package`, dir, `--source`, sources]
  const mutantsDir = join(dir, `bad-mutants`)
  const withMutants = [...valid, `--mutants`, mutantsDir]
  const mutantFiles = {
    badMutantJson: { 'broken.json': `{ "id": ` },
    mutantLacksField: {
      'short.json': JSON.stringify({ id: `m-short`, source: SOURCE }),
    },
    repeatedMutantIds: {
      'one.json': JSON.stringify(authoredMutant(`m-twice`)),
      'two.json': JSON.stringify(authoredMutant(`m-twice`)),
    },
    // A completed check with --no-mutants: its results hold no mutant.
    gapsOfNoMutants: {
      'results.json': JSON.stringify({
        options: { noMutants: true },
        results: [],
      }),
    },
  }[bad.kind]
  const fault = {
    noPackage: [[`--source`, sources], `--package`],
    missingPackage: [
      [`--package`, join(dir, `missing`), `--source`, sources],
      `missing`,
    ],
    envPrefix: [[...valid, `--env-prefix`, `1-x`], `--env-prefix`],
    outsideSource: [
      [`--package`, dir, `--source`, `../outside.ts`],
      `outside the package`,
    ],
    seed: [
      [...valid, `--seed`, bad.value === `` ? `` : `x${bad.value}`],
      `--seed`,
    ],
    count: [[...valid, bad.option, bad.value], bad.option],
    pool: [[...valid, `--pool`, `fibers`], `--pool`],
    // An option that takes a value, given last with none.
    noValue: [[...valid, bad.option], bad.option],
    unknown: [
      // Windows caps a command line at 32,767 characters, and a longer one never
      // starts (its status is null): there the long argument is 30,000 (a
      // narrowing recorded in the PR; the POSIX runs keep 100,000).
      [
        ...valid,
        `--sources${bad.long ? `x`.repeat(process.platform === `win32` ? 30_000 : 100_000) : ``}`,
        sources,
      ],
      `--sources`,
    ],
    missingMutants: [
      [...valid, `--mutants`, join(dir, `no-mutants`)],
      `--mutants`,
    ],
    absentSource: [
      [`--package`, dir, `--source`, `src/absent.ts`],
      `src/absent.ts`,
    ],
    // A directory of the package, not a file.
    directorySource: [[`--package`, dir, `--source`, `tests`], `tests`],
    // A --config that names no file of the package, or a directory.
    missingConfig: [
      [...valid, `--config`, `missing.config.mjs`],
      `missing.config.mjs`,
    ],
    directoryConfig: [[...valid, `--config`, `tests`], `--config tests`],
    badMutantJson: [withMutants, `broken.json`],
    mutantLacksField: [withMutants, `m-short`],
    repeatedMutantIds: [withMutants, `m-twice`],
    // The cause names the option and the value as written.
    unknownDiffBase: [
      [...valid, `--diff-base`, bad.rev],
      `--diff-base ${JSON.stringify(bad.rev)}`,
    ],
    gapsOfNoMutants: [[...valid, `--gaps-of`, mutantsDir], `--no-mutants`],
  }[bad.kind]
  return {
    argv: [
      ...(bad.daemon ? [`--daemon`] : []),
      ...(bad.out ? [`--out`, join(dir, `given-out`)] : []),
      ...fault[0],
    ],
    cause: fault[1],
    mutantsDir,
    mutantFiles,
  }
}

/** How the real CLI ends on a history's bad arguments, run in its package. */
function argumentsRunOf(dir, plan) {
  const bad = plan.history.badArguments
  // The history's sources without its declaration fault's outside source:
  // each bad argument is judged alone, and the CLI reads --source before
  // --gaps-of, so that source would refuse first (args.mjs).
  const { argv, mutantsDir, mutantFiles } = argumentFault(
    bad,
    dir,
    sourceArgument({ ...plan, fault: `none` }, `${dir}.link`),
  )
  if (mutantFiles) {
    mkdirSync(mutantsDir, { recursive: true })
    for (const [name, text] of Object.entries(mutantFiles))
      writeFileSync(join(mutantsDir, name), text)
  }
  // An earlier run's ending, which this run's refusal must replace.
  const out = bad.out ? join(dir, `given-out`) : undefined
  if (out) {
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, `results.json`), `{"status":"earlier"}`)
    writeFileSync(join(out, `error.log`), `an earlier run's stack\n`)
  }
  const run = spawnSync(process.execPath, [join(here, `index.mjs`), ...argv], {
    cwd: dir,
    encoding: `utf8`,
    timeout: 120_000,
  })
  return {
    ...endingOf(
      run.status,
      run.stderr,
      out,
      // The CLI names its paths in forward slashes (the Windows paths rule), so
      // the package is named in both spellings. A default output directory's
      // name is random (a run name), so it is normalized as the package's
      // directory is.
      (text) =>
        text
          .replaceAll(posix(dir), `<package>`)
          .replaceAll(dir, `<package>`)
          .replaceAll(
            /\S*oracle-gaps-[^/\s]+\/out\/([^/\s]+)/g,
            (_path, name) => {
              // Normalize the varying values separately: a missing or wrong
              // component must stay visible even when another is random.
              const shape = name
                .replace(
                  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?=-|$)/,
                  `<start>`,
                )
                .replace(/-[0-9a-f]{8}$/, `-<random>`)
              return shape === `<start>-<random>`
                ? `<default out>`
                : `<default out:${shape}>`
            },
          ),
      run.stdout,
    ),
    // A refusal of the arguments, or before a check starts, writes no stream
    // log (F8, the coordinator's review of #57). Judged where the run names
    // its output directory; a default one lives in the OS temp directory.
    streamLog: out !== undefined && existsSync(join(out, `stream.log`)),
  }
}

// ## The derived class, run
//
// The derived file's text runs as a CommonJS module, first as written and then
// instrumented, for each input, and under each of the instrumented copy's
// mutants. A run uses the switch the instrumented copy calls: `m` is true for
// the active mutant's site, and each forced form (`cmp`, `not`, `b`, `cond`)
// takes the mutant's rewrite. This restates the switch's contract, the one
// schemata.mjs states per operator. A run returns what the constructor pushed,
// the fields it set, or the error it threw.
const opposite = {
  '<': '<=',
  '<=': '<',
  '>': '>=',
  '>=': '>',
  '===': '!==',
  '!==': '===',
}
const holdsFor = (a, op, b) =>
  op === '<'
    ? a < b
    : op === '<='
      ? a <= b
      : op === '>'
        ? a > b
        : op === '>='
          ? a >= b
          : op === '==='
            ? a === b
            : a !== b
function switchFor(active) {
  return {
    m: (id) => id === active,
    v: (value) => value,
    cmp: (id, a, b, op) => holdsFor(a, id === active ? opposite[op] : op, b),
    not: (id, value) => (id === active ? value : !value),
    b: (id, value) => (id === active ? !value : value),
    cond: (ifTrue, ifFalse, value) =>
      active === ifTrue ? true : active === ifFalse ? false : value,
  }
}
function runDerived(ts, code, active, x) {
  const js = ts.transpileModule(code, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText
  const exported = {}
  const previous = globalThis.__oracleGaps
  globalThis.__oracleGaps = switchFor(active)
  try {
    new Function(`exports`, js)(exported)
    const out = []
    const made = exported.derivedMake(x, out)
    return { labels: out, tag: made.tag, n: made.n, count: made.count }
  } catch (error) {
    // A derived constructor that reads `this` before `super`, or returns
    // without it, throws a ReferenceError: that is the run's outcome. Any
    // other error is the harness's, and is not a result.
    if (!(error instanceof ReferenceError)) throw error
    return { error: error.message }
  } finally {
    globalThis.__oracleGaps = previous
  }
}
// The form of the instrumented copy's super call, read from its syntax:
// `and` and `or` for a logical operand, `arrow` for a call inside an arrow,
// and `plain` for a statement.
function superFormOf(ts, code) {
  const file = ts.createSourceFile(
    `derived.ts`,
    code,
    ts.ScriptTarget.Latest,
    true,
  )
  let form
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.SuperKeyword
    ) {
      const { parent } = node
      if (ts.isBinaryExpression(parent))
        form =
          parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
            ? `and`
            : `or`
      else if (ts.isArrowFunction(parent)) form = `arrow`
      else form ??= `plain`
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return form
}
function observeDerived(ts, source, code, numbers) {
  const runs = (text, active) =>
    DERIVED_INPUTS.map((x) => runDerived(ts, text, active, x))
  return {
    source: runs(source, null),
    instrumented: runs(code, null),
    form: superFormOf(ts, code),
    mutants: numbers.map((number) => ({ number, runs: runs(code, number) })),
  }
}
// The derived class's reach states, read from its observed runs: what the
// source's runs pushed and set, and the form its instrumented copy keeps.
const derivedStates = {
  constructed: `a derived class constructed`,
  property: `a derived class with a parameter property`,
  plain: `a derived class with a plain parameter`,
  field: `a derived class with a field initializer`,
  early: `a derived class returned early before super`,
  before: `a derived class ran a push before super`,
  conditionalBefore: `a derived class ran a conditional push before super`,
  after: `a derived class ran a push after super`,
  conditionalAfter: `a derived class ran a conditional push after super`,
  tag: `a derived class read this after super`,
  formPlain: `a derived class calls super as a statement`,
  arrow: `a derived class calls super in an arrow`,
  and: `a derived class calls super after &&`,
  or: `a derived class calls super after ||`,
}
function derivedReach(observed) {
  const runs = observed.source
  const labels = runs.flatMap((run) => run.labels ?? [])
  const states = new Set()
  if (runs.every((run) => run.error === undefined))
    states.add(derivedStates.constructed)
  if (runs.some((run) => run.n !== undefined))
    states.add(derivedStates.property)
  if (runs.some((run) => run.tag !== undefined && run.n === undefined))
    states.add(derivedStates.plain)
  if (runs.some((run) => run.count !== undefined))
    states.add(derivedStates.field)
  if (runs.some((run) => run.tag === undefined && run.error === undefined))
    states.add(derivedStates.early)
  if (labels.some((label) => /^b\d/.test(label)))
    states.add(derivedStates.before)
  if (labels.some((label) => /^c\d/.test(label)))
    states.add(derivedStates.conditionalBefore)
  if (labels.some((label) => /^a\d/.test(label)))
    states.add(derivedStates.after)
  if (labels.some((label) => /^d\d/.test(label)))
    states.add(derivedStates.conditionalAfter)
  if (labels.includes(`a`)) states.add(derivedStates.tag)
  const form = {
    plain: derivedStates.formPlain,
    arrow: derivedStates.arrow,
    and: derivedStates.and,
    or: derivedStates.or,
  }[observed.form]
  if (form) states.add(form)
  return states
}

const ownedStates = {
  w_leaf: `owned through a call chain`,
  'W0.step': `method owned through this`,
  wg0: `owned across files`,
  wg1: `owned through an aliased import`,
  w_valued: `owned through a value`,
  'W3.run': `owned through a field`,
  'W5.step': `owned through bind`,
  'W7.constructor': `constructor owned through new`,
  'W6.step': `a class passed as a value brings its methods`,
  w_overloaded: `overloaded function owned`,
}
// Functions that share a name, accessors, and a class-field arrow, by the
// model's own id, which the driver finds from the mutant's line. Each says
// whether its mutants must be owned to reach the state.
const namedStates = {
  'W8.run': [true, `a class method beside a same-named literal method owned`],
  'W8.other>run': [
    false,
    `a literal method named like a class method kept apart`,
  ],
  'w_nest0>next': [true, `a nested helper owned through its caller`],
  'w_nest1>next': [false, `a same-named nested helper kept apart`],
  'W9.status#get': [true, `a getter owned through a property read`],
  'W9.status#set': [true, `a setter owned through a property read`],
  'W9.handle': [true, `a class-field arrow owned through this`],
  'W10.#helper': [true, `a private method owned through this`],
  'w_dead>unused': [
    true,
    `an uncalled function inside an owned function owned`,
  ],
  'w_closure>later': [
    true,
    `a returned function inside an owned function owned`,
  ],
  'W10.#named': [true, `a private method named in an owns entry`],
}

// Module-level data (F10), by how its declaration is owned: through the
// functions that read it alone, by one owned and one uncovered reader, by an
// owns entry that names it, or by a whole-file entry alone; and left uncovered
// when only uncovered functions read it. Whether an owner reads it is the
// plan's, through the model's call trees.
const dataStates = (plan, datum, m) => {
  const owners = ownersOf({ ...plan, wholeFile: `none` })
  const readers = plan.functions.filter((fn) =>
    fn.body.some((s) => s.kind === `readData` && s.shape === datum.shape),
  )
  const owned = readers.filter((fn) => owners(fn.id).size > 0)
  const states = []
  const direct = datum.owners.length > 0
  if (m.owned && !direct && plan.wholeFile === `none` && owned.length > 0) {
    states.push(`module ${datum.shape} data owned through its reader`)
    if (owned.length < readers.length)
      states.push(
        `module data read by an owned and an uncovered function owned`,
      )
  }
  if (!m.owned && readers.length > 0)
    states.push(`module data read only by uncovered functions uncovered`)
  if (m.owned && direct && readers.length === 0 && plan.wholeFile === `none`)
    states.push(`module data named in an owns entry owned`)
  if (m.owned && !direct && plan.wholeFile !== `none` && owned.length === 0)
    states.push(`module data owned by a whole-file entry`)
  return states
}
const exportStates = Object.fromEntries(
  EXPORT_FORMS.map(({ exportForm, file, name }) => [
    exportForm,
    `an unnamed export owned through its entry ${file}#${name}`,
  ]),
)
// The shapes with sites of their own (a declaration of methods has none).
const dataShapes = MODULE_DATA.filter((d) => d.shape !== `methods`)
const importStates = Object.fromEntries(
  EXPORT_FORMS.filter((form) => form.imported).map(({ exportForm }) => [
    exportForm,
    `an unnamed export's helper owned through an import: ${exportForm}`,
  ]),
)
const dataReach = [
  ...dataShapes.map((d) => `module ${d.shape} data owned through its reader`),
  `module data read by an owned and an uncovered function owned`,
  `module data read only by uncovered functions uncovered`,
  `module data named in an owns entry owned`,
  `module data owned by a whole-file entry`,
  `a function that module data holds owned through it`,
  `a method of module data owned through its call`,
  `a method of read module data that nothing calls uncovered`,
  `a method of module data that an entry names uncovered`,
]

async function driver(plan, observe) {
  // A package whose config is in its parent directory is a directory `pkg`
  // of the scratch directory, which holds that config, as in the end-to-end
  // driver.
  const scratch = realpathSync(mkdtempSync(join(here, `.scratch-`)))
  // A config, or a test root, in the directory above the package puts the
  // package in a directory `pkg` of the scratch, as the end-to-end driver
  // does: the root's node_modules (`testRoots.parent.environments`) is then
  // the scratch's, and nothing is written outside it.
  const dir =
    plan.configPlace === `parent` || plan.testRoot === `parent`
      ? join(scratch, `pkg`)
      : scratch
  mkdirSync(dir, { recursive: true })
  // Every package has a manifest, which the CLI refuses without (args.mjs);
  // the fixture's content is unchanged, so its histories are too.
  writeFileSync(
    join(dir, `package.json`),
    `{"name":"fixture","private":true}\n`,
  )
  try {
    // A symbolic link to the package, for sources spelled through it.
    symlinkSync(dir, `${dir}.link`, `dir`)
    const files = fixtureFiles(plan)
    const before = analyzeFixture(dir, files, plan)
    observe(`static`, before)
    const derived = before.derived
      ? observeDerived(
          ts,
          plan.derived.source,
          before.derived.code,
          before.derived.numbers,
        )
      : undefined
    if (derived) observe(`derived`, derived)
    const states = new Set(derived ? derivedReach(derived) : [])
    const bad = plan.history.badArguments
    const argumentsRun = argumentsRunOf(dir, plan)
    observe(`arguments`, argumentsRun)
    if (argumentsRun.exit !== 0) {
      states.add(`refused arguments: ${bad.kind}`)
      if (bad.daemon) states.add(`refused arguments through --daemon`)
      if (bad.kind === `unknown` && bad.long)
        states.add(`a refusal longer than a pipe's buffer`)
      if (bad.out) states.add(`a refusal written over an earlier run's output`)
    }
    if (before.refusal && faults.includes(plan.fault))
      states.add(`refused ${plan.fault}`)
    if (
      before.refusal &&
      plan.fault === `missingSource` &&
      plan.missingAs === `directory`
    )
      states.add(`refused directoryEntry`)
    if (before.refusal && plan.declaration === `neither`)
      states.add(`refused without an oracle file`)
    // A bad entry in a run that owns no selected source: two refusals apply,
    // and the declaration's own fault is the one to name, since fixing it is
    // what the author must do first.
    if (before.refusal && plan.fault === `badEntry` && ownsNothing(plan))
      states.add(`refused badEntry with no owner`)
    // A runtime fault does not refuse here, so a refusal in its run is the
    // run's lack of an owner.
    if (
      before.refusal &&
      !faults.includes(plan.fault) &&
      plan.declaration !== `neither`
    )
      states.add(`refused without an owner`)
    if (!before.refusal && plan.declaration === `oracleProperty`)
      states.add(`owns read from oracleProperty`)
    if (!before.refusal && plan.declaration === `wrapper`)
      states.add(`owns read from a wrapper call`)
    if (!before.refusal && plan.declaration === `both`)
      states.add(`owns read from both declarations`)
    // The assertion that the ordinary file holds, read from the file on disk
    // that the analysis read, not from the plan.
    for (const state of assertionStates(
      readFileSync(join(dir, `tests/c.test.ts`), `utf8`),
    ))
      states.add(state)
    // The statement whose lines hold a mutant, by the model's layout.
    const statementAt = (m) =>
      plan.functions
        .flatMap((fn) => fn.body.map((stmt) => ({ fn, stmt })))
        .find(
          ({ fn, stmt }) =>
            fn.file === m.source &&
            stmt.line <= m.line &&
            m.line < stmt.line + stmt.lines.length,
        )
    const nearStates = {
      former: `a former-form probe judged`,
      name: `a guard under another name judged`,
      let: `a let guard judged`,
      init: `a guard of another initializer judged`,
      outer: `a probe under an outer function's guard judged`,
    }
    for (const m of before.mutants ?? []) {
      const at = statementAt(m)
      if (at?.stmt.kind === `nearProbe` && !m.probe)
        states.add(nearStates[at.stmt.variant])
      if (
        m.probe &&
        plan.functions.some(
          (fn) => fn.file === m.source && fn.guardLine === m.line,
        )
      )
        states.add(`a probe guard declaration left out`)
      if (m.probe) {
        if (m.function === `w_probeonly`) states.add(`derived probe helper`)
        if (m.function === `w_callschain`)
          states.add(`derived probe helper chain`)
        continue
      }
      if (m.owned && ownedStates[m.function])
        states.add(ownedStates[m.function])
      if (!m.owned) states.add(`uncovered`)
      if (m.function === `W4.step` && !m.owned)
        states.add(`a constructed class brings only what is referenced`)
      if (m.source === LIB && !m.owned) states.add(`uncovered in another file`)
      if (m.function === `reportAndPush`) states.add(`mixed helper judged`)
      // An unnamed export, owned through the entry that names it `default`
      // (or its CommonJS export's name).
      const exported = plan.functions.find(
        (fn) => fn.exportForm !== undefined && fn.file === m.source,
      )
      if (exported && m.owned) states.add(exportStates[exported.exportForm])
      // Its helper, owned through the importer's call alone.
      if (
        exported &&
        m.function === `help` &&
        m.owned &&
        exported.owners.length === 0 &&
        importStates[exported.exportForm]
      )
        states.add(importStates[exported.exportForm])
      const datum = plan.data.find((d) => d.id === m.function)
      if (datum)
        for (const state of dataStates(plan, datum, m)) states.add(state)
      // `devBuild`, owned only because the array data holds it: no owned
      // function calls it, and no entry names a whole file.
      if (
        m.function === `devBuild` &&
        m.owned &&
        plan.wholeFile === `none` &&
        plan.functions.every(
          (fn) =>
            ownersOf(plan)(fn.id).size === 0 ||
            fn.body.every((s) => s.kind !== `oldProbe`),
        )
      )
        states.add(`a function that module data holds owned through it`)
      // A method of module data is a unit of its own: owned through a call
      // of it, and not through the declaration whose text holds it.
      // A top-level loop's variable is no unit.
      if (m.source === DOTGEN && m.function === `<module>`)
        states.add(`a top-level loop's code is the module's`)
      const methods = plan.data.find((d) => d.shape === `methods`)
      if (methods && plan.wholeFile === `none`) {
        if (m.function === `used` && m.owned && methods.owners.length === 0)
          states.add(`a method of module data owned through its call`)
        if (
          m.function === `spare` &&
          !m.owned &&
          plan.functions.some((fn) =>
            fn.body.some((x) => x.kind === `readData` && x.shape === `methods`),
          )
        )
          states.add(
            `a method of read module data that nothing calls uncovered`,
          )
        if (!m.owned && methods.owners.length > 0)
          states.add(`a method of module data that an entry names uncovered`)
      }
      const generated = plan.functions.find(
        (fn) => fn.generated && fn.id === m.function,
      )
      if (
        generated?.owners.length === 0 &&
        plan.wholeFile !== `none` &&
        m.owned
      )
        states.add(`owned by a whole-file entry`)
      const [fnId, kind] =
        plan.functions
          .flatMap((fn) =>
            fn.body.map((s) => [`${fn.file}:${s.line}`, fn.id, s.kind]),
          )
          .find(([at]) => at === `${m.source}:${m.line}`)
          ?.slice(1) ?? []
      const named = namedStates[fnId]
      if (named && named[0] === m.owned) states.add(named[1])
      if (kind === `dollar`) states.add(`a $-named call outside Svelte judged`)
      if (m.function === `get` && m.line === statementAt(m)?.stmt.line)
        states.add(`the first of two functions on one line named`)
      if (m.function === `set` && m.line === statementAt(m)?.stmt.line)
        states.add(`the second of two functions on one line named`)
      if (m.function === `w_shadow` && !m.probe && m.operator === `delete-call`)
        states.add(
          `a call to a nested function named like a probe helper judged`,
        )
      if (kind === `oldProbe`) states.add(`old probe form judged`)
      if (kind === `mixed` && m.operator === `if-true`)
        states.add(`production beside a probe`)
      if (kind === `elseIf` && m.operator === `if-true`)
        states.add(`production else judged`)
    }
    if (!before.refusal) {
      if (plan.sourceSpelling === `dot`) states.add(`a source spelled with ./`)
      if (plan.sourceSpelling === `redundant`)
        states.add(`a source spelled through a redundant segment`)
      if (plan.runesSource) states.add(`a Svelte module instrumented`)
      if (plan.sourceSpelling === `linked`)
        states.add(`a source spelled through a link to the package`)
      if (plan.ownsSpelling !== `plain`)
        states.add(`an owns entry spelled another way`)
      if (plan.dotGenSource) states.add(`a source under a ..-named directory`)
      if (plan.sourceSpelling === `cased`)
        states.add(`a source spelled in another letter case`)
    }
    if (plan.stability !== `none` && !before.refusal) {
      observe(
        `stability`,
        analyzeFixture(dir, { ...files, [SOURCE]: edited(plan) }, plan),
      )
      states.add(`stability rerun`)
    }
    for (const state of states) observe(`reach`, state)
  } finally {
    written.delete(dir)
    removePath(`${dir}.link`)
    rmSync(outsideOf(dir), { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}

// ## Comparison
//
// Mutants are matched to the model's by source, function, line, operator,
// and order on the line, then each law is checked in turn.
const siteOf = (m) =>
  `${m.source}:${m.function}:${m.line}:${m.operator}#${m.ordinal}`
const withOrdinals = (mutants) => {
  const seen = new Map()
  return mutants.map((m) => {
    const at = `${m.source} ${m.line} ${m.operator}`
    const ordinal = seen.get(at) ?? 0
    seen.set(at, ordinal + 1)
    return { ...m, ordinal }
  })
}

// Svelte's placement rule for runes, the judge of the instrumented Svelte
// module: `$state` and `$derived` (and `.raw`, `.by`) only as a variable's
// initializer, `$effect` (and `.pre`) only as a statement. The compiler
// refuses any other place (`state_invalid_placement`,
// `effect_invalid_placement`), so a module whose instrumented text breaks
// the rule no longer compiles. Returns the rune calls and the misplaced
// ones, by their text.
function runePlacement(code) {
  const file = ts.createSourceFile(
    `state.svelte.ts`,
    code,
    ts.ScriptTarget.Latest,
    true,
  )
  const calls = []
  const misplaced = []
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(file)
      const initializer = /^\$(state|derived)(\.(raw|by))?$/.test(callee)
      const statement = /^\$effect(\.pre)?$/.test(callee)
      if (initializer || statement) {
        calls.push(callee)
        const placed = initializer
          ? ts.isVariableDeclaration(node.parent) &&
            node.parent.initializer === node
          : ts.isExpressionStatement(node.parent)
        if (!placed) misplaced.push(node.getText(file).slice(0, 80))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return { calls, misplaced }
}

// The derived class's laws, in order. Its source runs as the model says; its
// instrumented copy with no mutant active runs as its source does; and under
// every mutant the constructor still completes, with its base class's tag,
// so no mutant has made `super(...)` conditional, removed it, or moved it.
function checkDerived(plan, observed) {
  if (!observed)
    return violation(`derived`, `the derived class was not run`, `completion`)
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const owed = DERIVED_INPUTS.map((x) => derivedExpected(plan.derived.spec, x))
  for (const [i, x] of DERIVED_INPUTS.entries())
    if (!same(observed.source[i], owed[i]))
      return violation(
        `derived`,
        `the source run for ${x} is ${JSON.stringify(observed.source[i])}, owed ${JSON.stringify(owed[i])}`,
        `source behavior`,
      )
  for (const [i, x] of DERIVED_INPUTS.entries())
    if (!same(observed.instrumented[i], observed.source[i]))
      return violation(
        `derived`,
        `with no mutant active, the instrumented class for ${x} is ${JSON.stringify(observed.instrumented[i])}, the source's ${JSON.stringify(observed.source[i])}`,
        `no-mutant behavior`,
        { actual: observed.instrumented[i], expected: observed.source[i] },
      )
  for (const mutant of observed.mutants)
    for (const [i, x] of DERIVED_INPUTS.entries()) {
      const run = mutant.runs[i]
      if (run.error !== undefined || run.tag !== owed[i].tag)
        return violation(
          `derived`,
          `under mutant ${mutant.number} the class for ${x} ${run.error ?? `has tag ${JSON.stringify(run.tag)}`}`,
          `super unconditional`,
        )
    }
  return undefined
}

function check(plan, observations, expected) {
  const got = observations.find((o) => o.checkpoint === `static`)?.value
  if (!got) return violation(`static`, `no analysis was observed`, `completion`)
  if (got.outputs) {
    const namespace = outputNamespace(got.outputs)
    if (namespace) return namespace
  }
  if (got.help?.status !== 0 || got.help?.printed !== usage.trimEnd())
    return violation(
      `static`,
      `--help exited ${got.help?.status} and printed ${JSON.stringify(got.help?.printed)}, not the usage text`,
      `help`,
    )
  // Law 12: the history's bad arguments refuse the run, naming their cause.
  const bad = plan.history.badArguments
  const argumentsRun = observations.find(
    (o) => o.checkpoint === `arguments`,
  )?.value
  if (!argumentsRun)
    return violation(
      `arguments`,
      `no run with bad arguments was observed`,
      `completion`,
    )
  const breach = refusalBreach(argumentsRun, {
    cause: argumentFault(bad, `<package>`, SOURCE).cause,
    outKnown: bad.out,
  })
  if (breach)
    return violation(
      `arguments`,
      `with ${bad.kind} arguments${bad.daemon ? ` and --daemon` : ``}, ${breach}`,
      `report-shaped ending`,
    )
  if (argumentsRun.streamLog)
    return violation(
      `arguments`,
      `with ${bad.kind} arguments${bad.daemon ? ` and --daemon` : ``}, the refusal wrote a stream log`,
      `greppable stream`,
    )
  // An owner that fails, and a config the runner cannot load or honor, are
  // found only when the runner starts, so the analysis must not refuse for
  // them: it refuses as it would for the same plan without the fault.
  const refused = expected.refused?.runtime
    ? model({ ...plan, fault: `none` }).refused
    : expected.refused
  if (refused) {
    if (!got.refusal)
      return violation(
        `static`,
        `the analysis did not refuse ${refused.cause}`,
        `refusal`,
      )
    if (!got.refusal.includes(refused.cause))
      return violation(
        `static`,
        `the refusal does not name ${refused.cause}: ${got.refusal}`,
        `refusal`,
      )
    // A crash that names the cause is not a refusal: the CLI exits 3.
    if (!got.refused)
      return violation(
        `static`,
        `the analysis threw an error, not a refusal: ${got.refusal}`,
        `refusal`,
      )
    return pass
  }
  if (got.refusal)
    return violation(
      `static`,
      `the analysis refused: ${got.refusal}`,
      `refusal`,
    )
  if (plan.runesSource) {
    // Every rune statement of the module holds exactly one rune call.
    const owed = plan.functions
      .filter((fn) => fn.file === RUNES)
      .flatMap((fn) => fn.body).length
    const { calls, misplaced } = runePlacement(got.runes ?? ``)
    if (calls.length !== owed || misplaced.length > 0)
      return violation(
        `static`,
        `the instrumented Svelte module ${misplaced.length > 0 ? `moves a rune from its place: ${misplaced[0]}` : `has ${calls.length} rune calls, owed ${owed}`}`,
        `rune placement`,
      )
  }
  if (plan.derived) {
    const observed = observations.find((o) => o.checkpoint === `derived`)?.value
    const broken = checkDerived(plan, observed)
    if (broken) return broken
  }
  const owedMutants = expected.refused?.runtime
    ? model({ ...plan, fault: `none` }).mutants
    : expected.mutants
  const actual = withOrdinals(got.mutants)
  if (
    actual.map(siteOf).sort().join() !== owedMutants.map(siteOf).sort().join()
  )
    return violation(`static`, `the mutant set differs`, `enumeration`, {
      actual: actual.map(siteOf).sort(),
      expected: owedMutants.map(siteOf).sort(),
    })
  const pairs = owedMutants.map((m) => [
    m,
    actual.find((a) => siteOf(a) === siteOf(m)),
  ])
  for (const [owed, m] of pairs)
    if (owed.probe !== m.probe)
      return violation(
        `static`,
        `${siteOf(m)}: probe code is ${m.probe}, owed ${owed.probe}`,
        `probe-only code`,
      )
  for (const [owed, m] of pairs)
    if (!owed.probe && m.owned !== owed.reachable)
      return violation(
        `static`,
        `${siteOf(m)}: reachable is ${m.owned}, owed ${owed.reachable}`,
        `ownership`,
      )
  const ownerIds = (files) =>
    files.map((file) => basename(file).replace(/\.test\.[^.]+$/, ``)).sort()
  for (const [owed, m] of pairs)
    if (
      !owed.probe &&
      JSON.stringify(ownerIds(m.owners)) !== JSON.stringify(owed.owners)
    )
      return violation(
        `static`,
        `${siteOf(m)}: owners ${JSON.stringify(ownerIds(m.owners))}, owed ${JSON.stringify(owed.owners)}`,
        `ownership`,
      )
  for (const [owed, m] of pairs)
    if (!owed.probe && m.listed !== owed.listed)
      return violation(
        `static`,
        `${siteOf(m)}: listing is ${m.listed}, owed ${owed.listed}`,
        `ownership`,
      )
  for (const [owed, m] of pairs)
    if (
      !owed.probe &&
      JSON.stringify(ownerIds(m.listings)) !== JSON.stringify(owed.listings)
    )
      return violation(
        `static`,
        `${siteOf(m)}: listings ${JSON.stringify(ownerIds(m.listings))}, owed ${JSON.stringify(owed.listings)}`,
        `ownership`,
      )
  for (const [, m] of pairs)
    if (
      JSON.stringify(m.crossedOwners) !== JSON.stringify(m.owners) ||
      JSON.stringify(m.crossedListings) !== JSON.stringify(m.listings)
    )
      return violation(
        `static`,
        `${siteOf(m)}: ownership changed across the worker snapshot`,
        `ownership`,
        {
          actual: {
            owners: m.crossedOwners,
            listed: m.crossedListings,
          },
          expected: { owners: m.owners, listed: m.listings },
        },
      )
  for (const [owed, m] of pairs)
    if (m.key !== owed.key)
      return violation(
        `static`,
        `${siteOf(m)}: key ${JSON.stringify(m.key)}, owed ${JSON.stringify(owed.key)}`,
        `keys`,
      )
  // A selected run's keys are the full run's, for each mutant it selects.
  for (const run of Object.values(got.selection ?? {}))
    for (const selected of run) {
      const full = got.mutants.find((m) => m.id === selected.id)
      if (full?.key !== selected.key)
        return violation(
          `static`,
          `${selected.id}: key ${JSON.stringify(selected.key)} in a selected run, ${JSON.stringify(full?.key)} in the full run`,
          `selection keys`,
        )
    }
  const moved = observations.find((o) => o.checkpoint === `stability`)?.value
  if (moved) {
    if (moved.refusal)
      return violation(
        `stability`,
        `the edited source was refused: ${moved.refusal}`,
        `key stability`,
      )
    const describe = (m) => `${m.key} ${m.probe} ${m.owned}`
    const keys = new Set(got.mutants.map((m) => m.key))
    const before = got.mutants.map(describe).sort()
    const after = moved.mutants
      .filter((m) => keys.has(m.key))
      .map(describe)
      .sort()
    if (before.join(`\n`) !== after.join(`\n`))
      return violation(
        `stability`,
        `the ${plan.stability} edit changed existing keys, probe marks, or ownership`,
        `key stability`,
        { actual: after, expected: before },
      )
  }
  // Last, so a fault that an earlier law owns is named by that law.
  // With no --source the run judges every file an owns entry names, with the
  // mutants, keys, and owners that a run naming them gives; --no-mutants is
  // read as its own option.
  const bare = got.unsourced
  if (bare.refusal)
    return violation(
      `static`,
      `with no --source the analysis refused: ${bare.refusal}`,
      `optional source`,
    )
  if (bare.given !== null || bare.noMutants !== true || got.noMutants !== false)
    return violation(
      `static`,
      `with no --source and --no-mutants the options were sources ${JSON.stringify(bare.given)}, noMutants ${bare.noMutants}; without --no-mutants, noMutants ${got.noMutants}`,
      `optional source`,
    )
  const ownedFiles = ownedFilesOf(plan)
  if (
    !Array.isArray(bare.sources) ||
    bare.sources.join(`\n`) !== ownedFiles.join(`\n`)
  )
    return violation(
      `static`,
      `with no --source the analysis judged ${JSON.stringify(bare.sources)}, owed every file an owns entry names`,
      `optional source`,
      { actual: bare.sources, expected: ownedFiles },
    )
  // A --gaps-of run with no --source gives no sources, as any run with no
  // --source: it judges every file an owns entry names, not the files its
  // check judged.
  if (got.replaySources !== null)
    return violation(
      `static`,
      `a --gaps-of run with no --source gives the sources ${JSON.stringify(got.replaySources)}, owed none, so it judges every file an owns entry names`,
      `optional source`,
    )
  // --no-mutants with options that select mutants parses, with it on.
  if (got.selectedNoMutants.refusal || got.selectedNoMutants.noMutants !== true)
    return violation(
      `static`,
      `--no-mutants with --only and --sample ${got.selectedNoMutants.refusal ? `refused: ${got.selectedNoMutants.refusal}` : `parsed with noMutants ${got.selectedNoMutants.noMutants}`}, owed a run with --no-mutants on`,
      `optional source`,
    )
  // Every mutant is in a judged file.
  const stray = bare.mutants.find((m) => !ownedFiles.includes(m.source))
  if (stray)
    return violation(
      `static`,
      `with no --source the analysis judged a mutant of ${stray.source}, which no owns entry names`,
      `optional source`,
    )
  const both = (m) =>
    ownedFiles.includes(m.source) && plan.sources.includes(m.source)
  const describe = (m) =>
    `${m.source} ${m.key} ${m.owners.map(packaged).sort().join(` `)}`
  const named = got.mutants.filter(both).map(describe).sort()
  const unnamed = bare.mutants.filter(both).map(describe).sort()
  if (named.join(`\n`) !== unnamed.join(`\n`))
    return violation(
      `static`,
      `with no --source the owned files' mutants differ from a run that names them`,
      `optional source`,
      { actual: unnamed, expected: named },
    )
  return pass
}

// ## Calibrations
//
// Each hands the check a wrong analysis.
const corrupt = (checkpoint, change) => (trace) => {
  const index = trace.findIndex((o) => o.checkpoint === checkpoint)
  if (index < 0 || !trace[index].value.mutants?.length) return undefined
  const value = structuredClone(trace[index].value)
  if (change(value) === false) return undefined
  return trace.map((o, i) => (i === index ? { ...o, value } : o))
}
// A wrong ending of the run with bad arguments: the ways a CLI that crashes,
// or half-reports a refusal, would end.
const corruptArguments = (change) => (trace) => {
  const index = trace.findIndex((o) => o.checkpoint === `arguments`)
  if (index < 0) return undefined
  const value = { ...trace[index].value, ...change(trace[index].value) }
  return trace.map((o, i) => (i === index ? { ...o, value } : o))
}
// Each calibration names the history it corrupts (the framework's history
// binding), so it runs that one history instead of searching the campaign's
// histories for one its corruption applies to: a refusal's corruption needs a
// refused run, which the search found only after a dozen other histories,
// and the draws that #133's appended fields shift made that search longer
// (review of #133, F6). The bound histories reach what each corruption needs:
// a refusal, Svelte runes, owned mutants, a stability rerun, a derived class.
// The static observation of a history that completed, changed.
const corruptStatic = (change) => (trace) => {
  const index = trace.findIndex((o) => o.checkpoint === `static`)
  if (index < 0 || trace[index].value.refusal) return undefined
  const value = change(structuredClone(trace[index].value))
  return trace.map((o, i) => (i === index ? { ...o, value } : o))
}
const calibrations = [
  {
    // A crash whose message names the missing file, read as its refusal.
    name: `a crash that names the cause passes as a refusal`,
    history: { constructed: `a declaration fault: missingSource` },
    law: `refusal`,
    corrupt: (trace) => {
      const index = trace.findIndex((o) => o.checkpoint === `static`)
      if (index < 0 || !trace[index].value.refusal) return undefined
      return trace.map((o, i) =>
        i === index ? { ...o, value: { ...o.value, refused: false } } : o,
      )
    },
  },
  {
    // With no --source, a run that judges no owned file.
    name: `with no --source the analysis judges nothing`,
    history: { constructed: `a whole-file owner` },
    law: `optional source`,
    corrupt: corruptStatic((value) => ({
      ...value,
      unsourced: { ...value.unsourced, sources: [], mutants: [] },
    })),
  },
  {
    // With no --source, an analysis that gives no list of judged files.
    name: `with no --source the analysis gives no judged files`,
    history: { constructed: `a whole-file owner` },
    law: `optional source`,
    corrupt: corruptStatic((value) => ({
      ...value,
      unsourced: { ...value.unsourced, sources: undefined },
    })),
  },
  {
    // With no --source, a mutant of a file that no owns entry names.
    name: `with no --source the analysis judges an unowned file`,
    history: { constructed: `a whole-file owner` },
    law: `optional source`,
    corrupt: corruptStatic((value) => ({
      ...value,
      unsourced: {
        ...value.unsourced,
        mutants: [
          ...value.unsourced.mutants,
          { source: `src/unowned.ts`, key: `src/unowned.ts#f:x`, owners: [] },
        ],
      },
    })),
  },
  {
    // A --gaps-of run with no --source that takes the earlier check's files.
    name: `a --gaps-of run with no --source judges its check's files`,
    history: { constructed: `a whole-file owner` },
    law: `optional source`,
    corrupt: corruptStatic((value) => ({
      ...value,
      replaySources: [SOURCE],
    })),
  },
  {
    // --no-mutants with an option that selects mutants refuses the run.
    name: `--no-mutants with --only refuses`,
    history: { constructed: `a whole-file owner` },
    law: `optional source`,
    corrupt: corruptStatic((value) => ({
      ...value,
      selectedNoMutants: {
        refusal: `--no-mutants judges no mutant, so it takes no --only`,
      },
    })),
  },
  {
    // --no-mutants read as no option.
    name: `--no-mutants is not read`,
    history: { constructed: `a whole-file owner` },
    law: `optional source`,
    corrupt: corruptStatic((value) => ({
      ...value,
      unsourced: { ...value.unsourced, noMutants: false },
    })),
  },
  {
    name: `a refusal prints a stack trace, as a crash does`,
    history: { constructed: `bad arguments: noPackage` },
    law: `report-shaped ending`,
    corrupt: corruptArguments(() => ({ stackFrames: true })),
  },
  {
    name: `a refusal exits 1, as a crash does`,
    history: { constructed: `bad arguments: noPackage` },
    law: `report-shaped ending`,
    corrupt: corruptArguments(() => ({ exit: 1 })),
  },
  {
    name: `a refusal gives no fix`,
    history: { constructed: `bad arguments: noPackage` },
    law: `report-shaped ending`,
    corrupt: corruptArguments(() => ({ fix: undefined, cause: undefined })),
  },
  {
    name: `a refusal ends without its done line`,
    history: { constructed: `bad arguments: noPackage` },
    law: `report-shaped ending`,
    corrupt: corruptArguments(() => ({ done: undefined })),
  },
  {
    name: `a refusal's fix offers a way around it`,
    history: { constructed: `bad arguments: noPackage` },
    law: `report-shaped ending`,
    corrupt: corruptArguments((v) => ({
      fix: `${v.fix} Or mark the mutant equivalent.`,
    })),
  },
  {
    name: `a refusal names another cause`,
    history: { constructed: `bad arguments: noPackage` },
    law: `report-shaped ending`,
    corrupt: corruptArguments(() => ({ cause: `something went wrong` })),
  },
  {
    name: `a rune is moved from its place`,
    history: { constructed: `every static state` },
    law: `rune placement`,
    corrupt: corrupt(`static`, (v) => {
      if (!v.runes?.includes(`= $`)) return false
      v.runes = v.runes.replace(`= $`, `= void 0 || $`)
    }),
  },
  {
    name: `a mutant is dropped`,
    history: { constructed: `every static state` },
    law: `enumeration`,
    corrupt: corrupt(`static`, (v) => void v.mutants.shift()),
  },
  {
    name: `production code is marked as probe code`,
    history: { constructed: `every static state` },
    law: `probe-only code`,
    corrupt: corrupt(`static`, (v) => {
      const m = v.mutants.find((x) => !x.probe)
      if (!m) return false
      m.probe = true
    }),
  },
  {
    name: `an owned mutant is reported uncovered`,
    history: { constructed: `every static state` },
    law: `ownership`,
    corrupt: corrupt(`static`, (v) => {
      const m = v.mutants.find((x) => !x.probe && x.owned)
      if (!m) return false
      m.owned = false
    }),
  },
  {
    name: `a listed mutant is reported as reached only`,
    history: { constructed: `every static state` },
    law: `ownership`,
    corrupt: corrupt(`static`, (v) => {
      const m = v.mutants.find((x) => !x.probe && x.listed)
      if (!m) return false
      m.listed = false
    }),
  },
  {
    name: `one of a mutant's owners is omitted from both ownership views`,
    history: { constructed: `every static state` },
    law: `ownership`,
    corrupt: corrupt(`static`, (v) => {
      const m = v.mutants.find((x) => !x.probe && x.owners.length > 1)
      if (!m) return false
      m.owners.shift()
      m.crossedOwners.shift()
    }),
  },
  {
    name: `a derived class's super call is made conditional`,
    history: { constructed: `a plain-parameter derived class` },
    law: `super unconditional`,
    corrupt: corrupt(`derived`, (v) => {
      const run = v.mutants[0]?.runs[0]
      if (!run) return false
      v.mutants[0].runs[0] = {
        error: `Must call super constructor in derived class before accessing 'this'`,
      }
    }),
  },
  {
    name: `the instrumented derived class differs with no mutant active`,
    history: { constructed: `a plain-parameter derived class` },
    law: `no-mutant behavior`,
    corrupt: corrupt(`derived`, (v) => {
      v.instrumented[0] = { error: `Must call super constructor` }
    }),
  },
  {
    name: `a key drops its statement`,
    history: { constructed: `every static state` },
    law: `keys`,
    corrupt: corrupt(`static`, (v) => {
      v.mutants[0].key = v.mutants[0].key.slice(
        0,
        v.mutants[0].key.lastIndexOf(`:`),
      )
    }),
  },
  {
    name: `an edit moves a key`,
    history: { constructed: `every static state` },
    law: `key stability`,
    corrupt: (trace) => {
      const before = trace.find((o) => o.checkpoint === `static`)?.value
      const keys = new Set(before?.mutants?.map((m) => m.key) ?? [])
      return corrupt(`stability`, (v) => {
        const m = v.mutants.find((x) => keys.has(x.key))
        if (!m) return false
        m.key = `${m.key}~moved`
      })(trace)
    },
  },
]

// The states of an `owns` key in an assertion, read from a test file's
// text: the assertion's form, each spelled as ASSERTION_FORMS writes it for
// an object, and whether its list is a literal.
const assertionState = (form) =>
  `an owns in an assertion of form ${form} read as data`
const literalAssertionState = `a literal owns in an assertion read as data`
const computedAssertionState = `an owns that is not a literal in an assertion read as data`
function assertionStates(text) {
  const states = []
  for (const [form, write] of Object.entries(ASSERTION_FORMS)) {
    const [before] = write(`\u0000`).split(`\u0000`)
    for (const line of text.split(`\n`)) {
      const at = line.indexOf(`${before}{ owns: `)
      if (at < 0 || line.slice(0, at).trim() !== ``) continue
      states.push(assertionState(form))
      states.push(
        line.includes(`{ owns: [`)
          ? literalAssertionState
          : computedAssertionState,
      )
    }
  }
  return states
}

const faults = [
  `badEntry`,
  `missingSource`,
  `directoryEntry`,
  `nonLiteral`,
  `outsideSource`,
]
// Each constructed history builds from a generated history whose `owns` is
// on a wrapper's call and whose first function is owned, the form the other
// histories use, unless it names its own: a refusing declaration or an
// ownerless run then reaches only the states that name it, and a run that
// owns nothing is not refused for a state it does not name.
const withDeclaration = (constructed) =>
  constructed.map((item) => ({
    ...item,
    build: (generated) =>
      item.build({
        ...generated,
        declaration: `wrapper`,
        ownerless: false,
        owners: [`a`, ...generated.owners.slice(1)],
      }),
  }))
const required = [
  ...dataReach,
  ...Object.values(exportStates),
  ...Object.values(importStates),
  `a top-level loop's code is the module's`,
  ...Object.values(ownedStates),
  ...Object.values(derivedStates),
  ...Object.values(namedStates).map(([, state]) => state),
  `a $-named call outside Svelte judged`,
  `a Svelte module instrumented`,
  `a probe guard declaration left out`,
  `a former-form probe judged`,
  `a guard under another name judged`,
  `a let guard judged`,
  `a guard of another initializer judged`,
  `a probe under an outer function's guard judged`,
  `a source spelled with ./`,
  `a source spelled through a redundant segment`,
  `a source spelled through a link to the package`,
  `an owns entry spelled another way`,
  `a source under a ..-named directory`,
  // Only where the filesystem ignores letter case.
  ...(caseless ? [`a source spelled in another letter case`] : []),
  `the first of two functions on one line named`,
  `the second of two functions on one line named`,
  `a call to a nested function named like a probe helper judged`,
  `derived probe helper`,
  `derived probe helper chain`,
  `mixed helper judged`,
  `uncovered`,
  `a constructed class brings only what is referenced`,
  `uncovered in another file`,
  `owned by a whole-file entry`,
  `old probe form judged`,
  `production beside a probe`,
  `production else judged`,
  `stability rerun`,
  ...faults.map((fault) => `refused ${fault}`),
  `owns read from oracleProperty`,
  `owns read from a wrapper call`,
  `owns read from both declarations`,
  ...assertionForms.map(assertionState),
  literalAssertionState,
  computedAssertionState,
  `refused without an oracle file`,
  `refused without an owner`,
  `refused badEntry with no owner`,
  ...argumentStates,
]

oracleProperty({
  owns: [
    'oracle-gaps/owners.mjs',
    'oracle-gaps/analysis.mjs#analyze',
    'oracle-gaps/analysis.mjs#isRunnerCopy',
    'oracle-gaps/args.mjs#parseArgs',
    'oracle-gaps/args.mjs#usage',
    'oracle-gaps/report.mjs#keyAndSelect',
  ],
  id: `oracle-gaps.report-static`,
  law: {
    statement: `The gap report's static half keeps every Svelte rune where Svelte allows it, gives each run's default output a directory of its own under its package's state, so runs of one package and of two packages never collide, enumerates the promised operator mutants, marks exactly the probe-only code, refuses broken owns declarations (an entry that names a directory too), reads no owns from an assertion's arguments (an expect chain, Vitest's assert or chai, or expectTypeOf), gives each function the reachable owners whose call trees contain it and the listing owners whose entries name it or its whole file, anchors each mutant's key, keeps keys, probe marks, and ownership stable under unrelated edits, and keeps each derived class's \`super(...)\` call unconditional. With no --source it judges every file an owns entry names (with --gaps-of too, whatever files that check judged), with the mutants, keys, and owners that a run naming those files gives, and it reads --no-mutants as an option of its own, which options that select mutants do not refuse. In a derived constructor, no mutant site lies before the first statement that calls super or inside that statement (an arrow inherits super, so an arrow's call counts), and statements after it keep their sites. So no mutant, when active, prevents or delays the super call. With no mutant active the instrumented class behaves as its source does, and under every mutant the constructor completes with its base class's tag unless an early return ends it first. Bad arguments (a --gaps-of check that ran with --no-mutants, a missing --package, a --package that does not exist, a source outside the package, a bad --env-prefix, --seed, count, or limit, an unknown --pool, a --mutants directory that does not exist, an option with no value, an unknown option, one long past a pipe's buffer included, a --source that is missing or is a directory, a --config that is missing or is a directory, a --mutants file that is not JSON, lacks a field, or repeats an id, and a --diff-base that names no commit of the git repository that holds the package) refuse the real CLI, cold or with --daemon, with exit 2 and a refused: block that names the cause, then one fix: directive that offers no way around the fix, and no stack trace, and a last line oracle-gaps: done refused, which names the refusal's summary.md with --out; with --out, the refusal replaces an earlier run's results.json there and removes its error.log.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a function or whole-file entry creates the listing obligation, while its static call tree earns credit only; a whole-file entry lists every function. The maintainer's earlier gap-check decisions in design runs v11, v14, and v19 (2026-11-04 and 2026-11-05), as for oracle-gaps.report; the frozen design's plan for an oracle over the checker's pure core (v19 P10, F4); the maintainer's few-seconds budget for an incremental test run (2026-11-05); for rune placement, Svelte 5's placement rule for runes (state_invalid_placement, effect_invalid_placement) and the maintainer's report of svelte-db's useLiveQuery.svelte.ts failing to compile under instrumentation (2026-11-08); for derived classes, the gap report's contract that instrumentation with no mutant active does not change behavior and that a mutant is a legal program variant (the operator contract in schemata.mjs), ECMAScript's rule that a derived constructor calls \`super\` before it reads \`this\` and before it returns, the maintainer's report of TanStack DB's subscription.ts failing with no mutant active (G11, 2026-11-09), and the maintainer's decision of 2026-11-09 on the derived constructor's site region (every shape of super, including an early return before it, is covered by the one rule); for the report-shaped ending, the maintainer's decision of 2026-11-10 ("we should never just crash -- the cli should also return something sensible") and the usage text in args.mjs, the CLI's documented interface; for the done line, the maintainer's request for a greppable stream (2026-11-12, relayed by the coordinator); for the scope options, decisions by Kyle Mathews, 2026-12-17: --no-mutants is a setting of its own, which options that select mutants do not change, and --gaps-of only selects its check's gaps, so with no --source it judges every file an owns entry names.`,
    limits: `The grammar and model of oracle-gaps.report, with its limits. Outcomes that need test runs, and the failing-owner refusal, belong to oracle-gaps.report. Same-named functions, accessors, and field arrows are judged for ownership only; runes only as $state, $state.raw, $derived, $derived.by, $effect, and $effect.pre in a .svelte.ts module, judged by a restatement of Svelte's placement rule rather than the compiler. A derived class is judged in this oracle's in-process run and in the end-to-end oracle's static half: the end-to-end oracle instruments its file and judges its sites as uncovered, but no test imports or constructs the class, so no test runs it. The in-process run transpiles the file to CommonJS at ES2022; other downlevel targets and Vitest's own transform are not exercised. The mutant switch (switchFor) is a hand copy of the switch's contract in schemata.mjs, not the capture setup's runtime: the capture setup imports Vitest and installs timers and globals when it loads, so it cannot run in-process. The derived grammar has one derived class per history, with parameter properties, a field, statements before and after super, an early return before it, and the four forms of the super call (a statement, an arrow argument, and the right operand of \`&&\` or \`||\`). It has no super call in a method, a nested class, or a \`super.method()\` call, and no default parameter. Module-level data is four \`const\` declarations of the main source (an object literal, an array that holds \`devBuild\` as a value, a boolean, and an object of two methods), and a top-level loop of the \`..gen/\` file whose variable is no unit, each read in place by generated or witness functions or named by an owns entry; data imported from another file, \`let\` data, enums, and default exports are not generated. A destructured declaration (\`const { a } = obj\`) stays \`<module>\`, and a function made by a call (\`const h = memo(() => …)\`) now belongs to the unit \`h\`; neither is generated. Unnamed exports are seven files of a helper and one exported function each (an ES default function, a default arrow bare and in parentheses, CommonJS \`module.exports\` alone and chained through \`exports\`, \`exports.default\`, and \`exports.run\`), each calling its helper, owned through an owns entry that names them or through an importer that imports and calls each but \`exports.default\` (a default import of a CommonJS module resolves to the module, not its \`default\`, so a reference to \`exports.default\` through an import is not judged). TypeScript's \`export = <function>\` is named \`default\` by the same rule but is not generated, nor is \`export default class {}\` or \`module.exports = { ... }\` (whose methods are named by their properties). A mutant of these forms was keyed \`<module>\` before and is keyed \`default\` (or its export's name) now: a one-time change of saved keys. A method that module data holds references nothing, so whether a method's references stay out of the declaration's tree is not judged. The ending law is judged here only for argument refusals, one fault per history; refusals from the analysis and the runner, and the daemon's own path, are the end-to-end oracle's. No legal history reaches an internal error, so its shape (exit 3, the stack in error.log) is not judged; a calibration shows that the check rejects a stack trace on stderr. \`--help\` prints its usage text with no prefix and no done line, which the register's M entry "\`--help\` is exempt" (2026-11-16) adds to P10's exemptions, and this oracle owes exactly that text; \`--stop-daemon\`, read the same way as a command outside the run protocol (C, pending ratification), prints nothing and exits 0, which no oracle judges here (the end-to-end oracle runs it and does not observe its streams).`,
  },
  histories: {
    arbitrary: argumentHistories,
    states: required,
    runs: 40,
    // Two bases per constructed history: each runs the CLI on a fixture
    // package, and each base adds about 4.5 minutes to the larger fixed-seed
    // shard on CI (3m00s at one base on main, 11m58s at three), so two keep it
    // under the 10-minute limit (#122).
    bases: 2,
    fixedSeeds: [20261105],
    constructed: withDeclaration([
      {
        name: `every static state`,
        enters: required.filter(
          (s) =>
            ![
              `owned by a whole-file entry`,
              `a source spelled through a redundant segment`,
              `a source spelled through a link to the package`,
              `a source spelled in another letter case`,
              // Each other form of the derived class is its own history's.
              derivedStates.plain,
              derivedStates.arrow,
              derivedStates.and,
              derivedStates.or,
              ...faults.map((f) => `refused ${f}`),
              `owns read from oracleProperty`,
              `owns read from both declarations`,
              ...assertionForms.map(assertionState),
              literalAssertionState,
              computedAssertionState,
              `refused without an oracle file`,
              `refused without an owner`,
              `refused badEntry with no owner`,
              ...argumentStates,
              // The witness reads each shape of module data and owns it; the
              // other ways data is owned are the module-data history's.
              ...dataReach.slice(dataShapes.length),
              ...Object.values(importStates),
            ].includes(s),
        ),
        build: (generated) => ({
          ...generated,
          witness: true,
          dataOwners: [],
          // Every unnamed export, each named by an owns entry.
          exportOwners: [`a`, `b`, `a`, `b`, `a`, `b`, `a`],
          importer: `none`,
          wholeFile: `none`,
          fault: `none`,
          stability: `insertGuard`,
          steps: null,
          sourceSpelling: `dot`,
          ownsSpelling: `dot`,
          dotGen: true,
          // A parameter property, a field, statements before `super(...)`
          // (a conditional push, and an early return), the plain form of
          // `super`, and statements after it: a push, `this` read, and a
          // conditional push.
          derived: {
            params: `property`,
            field: true,
            before: [
              { kind: `push` },
              { kind: `if`, op: `>`, k: 4 },
              { kind: `early`, op: `>`, k: 4 },
            ],
            form: `plain`,
            after: [
              { kind: `push` },
              { kind: `tag` },
              { kind: `if`, op: `<`, k: 5 },
            ],
          },
          // A library function that calls the library's `$derived`.
          library: [[{ kind: `dollar` }], ...generated.library].slice(0, 2),
          // Every rune form, in a Svelte module.
          runes: [
            [
              { kind: `runeState`, op: `>`, k: 4 },
              { kind: `runeStateRaw` },
              { kind: `runeDerived` },
              { kind: `runeDerivedBy` },
            ],
            [
              { kind: `runeEffect`, rune: `$effect` },
              { kind: `runeEffect`, rune: `$effect.pre` },
            ],
          ],
        }),
      },
      {
        name: `a whole-file owner`,
        enters: [
          `owned by a whole-file entry`,
          `a source spelled through a redundant segment`,
          `module data owned by a whole-file entry`,
        ],
        build: (generated) => ({
          ...generated,
          functions: [
            [
              { kind: `push`, quote: `'` },
              { kind: `readData`, shape: `array` },
              ...generated.functions[0].slice(0, 3),
            ],
            ...generated.functions.slice(1),
          ],
          owners: [],
          dataOwners: [],
          wholeFile: `a`,
          witness: false,
          fault: `none`,
          stability: `none`,
          steps: null,
          sourceSpelling: `redundant`,
        }),
      },
      {
        // An array that an owned and an uncovered function read, a primitive
        // that only the uncovered one reads, and an object that no function
        // reads and an owns entry names.
        name: `module data owned by readers and by name`,
        enters: [
          `module data read by an owned and an uncovered function owned`,
          `module data read only by uncovered functions uncovered`,
          `module data named in an owns entry owned`,
          `a function that module data holds owned through it`,
          `a method of module data owned through its call`,
          `a method of read module data that nothing calls uncovered`,
        ],
        build: (generated) => ({
          ...generated,
          functions: [
            [
              { kind: `readData`, shape: `array` },
              { kind: `readData`, shape: `methods` },
            ],
            [
              { kind: `readData`, shape: `array` },
              { kind: `readData`, shape: `primitive` },
            ],
          ],
          containers: [`free`, `free`],
          owners: [`a`, `none`],
          dataOwners: [`a`],
          witness: false,
          wholeFile: `none`,
          fault: `none`,
          stability: `none`,
          steps: null,
        }),
      },
      {
        // A declaration of methods that an entry names and nothing reads.
        name: `module data named by an entry leaves its methods to their callers`,
        enters: [`a method of module data that an entry names uncovered`],
        build: (generated) => ({
          ...generated,
          functions: [[{ kind: `push`, quote: `'` }]],
          containers: [`free`],
          owners: [`a`],
          dataOwners: [`none`, `none`, `none`, `a`],
          witness: false,
          wholeFile: `none`,
          fault: `none`,
          stability: `none`,
          steps: null,
        }),
      },
      {
        // No entry names an export; the importer's tree holds each, and
        // each one's helper.
        name: `unnamed exports owned through an import`,
        enters: Object.values(importStates),
        build: (generated) => ({
          ...generated,
          exportOwners: EXPORT_FORMS.map(() => `none`),
          importer: `a`,
          witness: false,
          wholeFile: `none`,
          fault: `none`,
          stability: `none`,
          steps: null,
        }),
      },
      {
        name: `a plain-parameter derived class`,
        enters: [derivedStates.plain],
        build: (generated) => ({
          ...generated,
          witness: false,
          wholeFile: `none`,
          fault: `none`,
          stability: `none`,
          steps: null,
          derived: {
            params: `plain`,
            field: false,
            before: [],
            form: `plain`,
            after: [{ kind: `push` }],
          },
        }),
      },
      // Each form of `super(...)` that is not a statement, with the
      // statements around it: the arrow argument, and each logical operand.
      ...[`arrow`, `and`, `or`].map((form) => ({
        name: `a derived class calling super ${form === `arrow` ? `in an arrow` : form === `and` ? `after &&` : `after ||`}`,
        enters: [derivedStates[form]],
        build: (generated) => ({
          ...generated,
          witness: false,
          wholeFile: `none`,
          fault: `none`,
          stability: `none`,
          steps: null,
          derived: {
            params: `plain`,
            field: false,
            before: [],
            form,
            after: [{ kind: `push` }],
          },
        }),
      })),
      ...(caseless
        ? [
            {
              name: `a source in another letter case`,
              enters: [`a source spelled in another letter case`],
              build: (generated) => ({
                ...generated,
                sourceSpelling: `cased`,
                witness: false,
                fault: `none`,
                steps: null,
              }),
            },
          ]
        : []),
      {
        name: `a source through a link to the package`,
        enters: [`a source spelled through a link to the package`],
        build: (generated) => ({
          ...generated,
          sourceSpelling: `linked`,
          witness: false,
          fault: `none`,
          steps: null,
        }),
      },
      ...faults.map((fault) => ({
        name: `a declaration fault: ${fault}`,
        enters: [`refused ${fault}`],
        // A directory entry is the missing entry's other form (`missingAs`).
        build: (generated) =>
          fault === `directoryEntry`
            ? {
                ...generated,
                fault: `missingSource`,
                missingAs: `directory`,
                steps: null,
              }
            : { ...generated, fault, steps: null },
      })),
      {
        name: `owns read from oracleProperty`,
        enters: [`owns read from oracleProperty`],
        build: (generated) => ({
          ...generated,
          declaration: `oracleProperty`,
          fault: `none`,
          steps: null,
        }),
      },
      {
        name: `owns read from both declarations`,
        enters: [`owns read from both declarations`],
        build: (generated) => ({
          ...generated,
          declaration: `both`,
          fault: `none`,
          steps: null,
        }),
      },
      {
        name: `no oracle file refuses the run`,
        enters: [`refused without an oracle file`],
        build: (generated) => ({
          ...generated,
          declaration: `neither`,
          fault: `none`,
          steps: null,
        }),
      },
      {
        name: `no owns entry refuses the run`,
        enters: [`refused without an owner`],
        build: (generated) => ({
          ...generated,
          declaration: `wrapper`,
          fault: `none`,
          ownerless: true,
          wholeFile: `none`,
          steps: null,
        }),
      },
      // Each argument fault, every other one through --daemon.
      ...argumentKinds.map((kind, i) => ({
        name: `bad arguments: ${kind}`,
        enters: [
          `refused arguments: ${kind}`,
          ...(i % 2 === 1 ? [`refused arguments through --daemon`] : []),
          ...(kind === `unknown`
            ? [`a refusal longer than a pipe's buffer`]
            : []),
          ...(i % 3 === 0
            ? [`a refusal written over an earlier run's output`]
            : []),
        ],
        build: (generated) => ({
          ...generated,
          badArguments: {
            ...generated.badArguments,
            kind,
            daemon: i % 2 === 1,
            long: kind === `unknown`,
            out: i % 3 === 0,
          },
          steps: null,
        }),
      })),
      // An assertion's `owns` makes no oracle file: with no other
      // declaration the run refuses for want of one, and a list that is not
      // a literal refuses nothing. One history for each assertion form.
      {
        name: `a literal owns in an assertion makes no oracle file`,
        enters: [
          assertionState(`expect`),
          literalAssertionState,
          `refused without an oracle file`,
        ],
        build: (generated) => ({
          ...generated,
          declaration: `neither`,
          fault: `none`,
          matcherOwns: { form: `expect`, list: `literal` },
          steps: null,
        }),
      },
      ...assertionForms.map((form) => ({
        name: `an owns that is not a literal in a ${form} assertion refuses nothing`,
        enters: [assertionState(form), computedAssertionState],
        build: (generated) => ({
          ...generated,
          fault: `none`,
          matcherOwns: { form, list: `nonLiteral` },
          steps: null,
        }),
      })),
      {
        name: `a bad entry in a run with no owner names the bad entry`,
        enters: [`refused badEntry with no owner`],
        build: (generated) => ({
          ...generated,
          declaration: `wrapper`,
          fault: `badEntry`,
          ownerless: true,
          wholeFile: `none`,
          steps: null,
        }),
      },
    ]),
  },
  resolve: staticResolve,
  model,
  driver,
  check,
  calibrations,
  // Each unit's wall-clock backstop: a test that runs past it fails loudly,
  // and it decides no outcome of the CLI's (it is not a run budget). The
  // generated units sat near 120 s on the CI runner (#144, #133, and #99's
  // drawn `heavy`), so the backstop is 240 s (C ruling, 2026-11-17); cutting
  // the generated unit's cost is #163.
  timeout: 240_000,
})

// ## Mutant anchors stay inside their declaration
//
// This oracle owns the anchor that the gap report gives each mutant of a
// source: the tokens of the innermost statement or declaration that holds the
// mutant's site. The anchor is part of the mutant's key (report.mjs
// `assignKeys`), so an anchor that spans the whole file makes the key change
// with every edit to the file. The static analysis (analysis.mjs `analyze`)
// computes the anchors. TypeScript's statement range does not cover a default
// parameter, a property declaration, an enum member, a decorator, or a heritage
// clause, so a walk up from one of their sites that stops at a statement
// reaches the file, and the anchor becomes the whole file's tokens.
//
// The contract at a glance, one generated source each:
//
//   `export function p(a = 100 > 1) {}`  // → its `>` anchors to `a = 100 > 1`
//   `export enum E { M = 101 > 1 }`      // → its `>` anchors to `M = 101 > 1`
//   `export class C { x = 102 > 1 }`     // → its `>` anchors to `x = 102 > 1`
//   `export function s(q: number) { return q > 103 }` // → `return q > 103`
//
// No mutant outside a statement anchors to the whole file (decision by the
// maintainers on PR #196, 2026-11-23: a mutant outside a statement anchors to
// its nearest declaration, never the whole file; the one-time change of gap
// keys that follows is accepted and disclosed in its changeset).
//
// The history grammar writes one declaration per line, each with a distinct
// number so that no two anchors match, and records the tokens that the
// declaration spans, as TypeScript's parser would split them. The model
// reads those tokens, never the production scanner, so its expected anchor is
// the declared spelling. The driver writes the rendered file to a scratch
// package, runs the static analysis, and observes each mutant's line and
// anchor. The check compares each mutant's anchor with its line's declared
// anchor, rejects an anchor equal to the whole file's tokens, and rejects a
// declaration with no mutant, so a check that finds nothing cannot pass.
//
// Limits: one declaration per line, with no nested declarations, so the walk
// is tested at its first level only. Operators are `>` comparisons only. The
// generated kinds are the walk's reachable branches: a parameter, a property,
// an enum member, a decorator, a heritage clause, a class or object computed
// name (method, property, object method, object getter), an export default
// expression, and a statement. Static blocks and accessors are not generated:
// no site can anchor to them, because their parts are statements, parameters,
// decorators, or computed names that the walk meets first (their branches were
// deleted as unreachable). A computed name in an object-literal property
// (`{ [k]: v }`) is not generated. The constructed histories' `build` ignores
// the generated base, so their five bases are the same fixture, and the
// generated campaigns are the only variety. Reach is counted from the plan:
// the driver reports each kind the plan holds, and the per-line check that
// a mutant was generated for each declaration is what ties that to production.
// The `~n` suffix of a repeated anchor, the function part of a key, and
// ownership are not judged here.

const anchorKinds = [
  `parameter`,
  `property`,
  `enumMember`,
  `decorator`,
  `heritage`,
  `statement`,
  `computedMethod`,
  `computedProperty`,
  `computedObjectMethod`,
  `computedGetter`,
  `exportDefault`,
]
const anchorSite = fc.record({
  kind: fc.constantFrom(...anchorKinds),
  typed: fc.boolean(),
  isStatic: fc.boolean(),
})
const anchorHistories = fc.record({
  sites: fc.array(anchorSite, { minLength: 1, maxLength: anchorKinds.length }),
})

// The history grammar: the rendered file, each line's declared tokens, and
// the tokens of the whole file. A declaration's tokens are its spelling.
const anchorPrelude = [
  [`declare`, `function`, `dec`, `(`, `v`, `:`, `any`, `)`, `:`, `any`],
  [`export`, `class`, `B`, `{`, `}`],
  [`export`, `class`, `B2`, `{`, `}`],
]
function anchorDeclaration({ kind, typed, isStatic }, n) {
  const constant = `${100 + n}`
  switch (kind) {
    case `parameter`:
      return {
        text: `export function p${n}(a${n}${typed ? ` : number` : ``} = ${constant} > 1) {}`,
        tokens: [
          `a${n}`,
          ...(typed ? [`:`, `number`] : []),
          `=`,
          constant,
          `>`,
          `1`,
        ],
      }
    case `property`:
      return {
        text: `export class C${n} { ${isStatic ? `static ` : ``}x${n}${typed ? ` : number` : ``} = ${constant} > 1 }`,
        tokens: [
          ...(isStatic ? [`static`] : []),
          `x${n}`,
          ...(typed ? [`:`, `number`] : []),
          `=`,
          constant,
          `>`,
          `1`,
        ],
      }
    case `enumMember`:
      return {
        text: `export enum E${n} { M${n} = ${constant} > 1 }`,
        tokens: [`M${n}`, `=`, constant, `>`, `1`],
      }
    case `decorator`:
      return {
        text: `export class D${n} { @dec(${constant} > 1) m${n}() {} }`,
        tokens: [`@`, `dec`, `(`, constant, `>`, `1`, `)`],
      }
    case `heritage`:
      return {
        text: `export class H${n} extends (${constant} > 1 ? B : B2) {}`,
        tokens: [`extends`, `(`, constant, `>`, `1`, `?`, `B`, `:`, `B2`, `)`],
      }
    case `statement`:
      return {
        text: `export function s${n}(q${n}: number) { return q${n} > ${constant} }`,
        tokens: [`return`, `q${n}`, `>`, constant],
      }
    // A computed name is not a statement, and TypeScript's statement range
    // leaves it out: the walk must stop at it, in a class method, a class
    // property, an object method, and an object accessor (empty bodies, so
    // no statement shares the line).
    case `computedMethod`:
      return {
        text: `export class N${n} { [${constant} > 1]() {} }`,
        tokens: [`[`, constant, `>`, `1`, `]`],
      }
    case `computedProperty`:
      return {
        text: `export class N${n} { [${constant} > 1] = 1 }`,
        tokens: [`[`, constant, `>`, `1`, `]`],
      }
    case `computedObjectMethod`:
      return {
        text: `export const O${n} = { [${constant} > 1]() {} }`,
        tokens: [`[`, constant, `>`, `1`, `]`],
      }
    case `computedGetter`:
      return {
        text: `export const G${n} = { get [${constant} > 1]() {} }`,
        tokens: [`[`, constant, `>`, `1`, `]`],
      }
    // An export default expression is an ExportAssignment, which TypeScript's
    // statement range leaves out.
    case `exportDefault`:
      return {
        text: `export default (${constant} > 1)`,
        tokens: [`export`, `default`, `(`, constant, `>`, `1`, `)`],
      }
    default:
      throw new Error(`unknown anchor kind: ${kind}`)
  }
}
function anchorFixture({ sites }) {
  const declared = [
    ...anchorPrelude.map((tokens) => ({ tokens, kind: `prelude` })),
    ...sites.map((site, n) => ({
      ...anchorDeclaration(site, n),
      kind: site.kind,
    })),
  ]
  return {
    text: declared.map((d) => d.text ?? d.tokens.join(` `)).join(`\n`),
    lines: declared.map((d, i) => ({
      line: i + 1,
      kind: d.kind,
      anchor: d.tokens.join(` `),
    })),
    whole: declared.flatMap((d) => d.tokens).join(` `),
  }
}

async function anchorDriver(plan, observe) {
  const scratch = realpathSync(mkdtempSync(join(here, `.scratch-`)))
  try {
    writeFileSync(
      join(scratch, `package.json`),
      `{"name":"fixture","private":true}\n`,
    )
    mkdirSync(join(scratch, `src`))
    mkdirSync(join(scratch, `tests`))
    writeFileSync(join(scratch, `src/x.ts`), anchorFixture(plan).text)
    const test = join(scratch, `tests/x.test.ts`)
    writeFileSync(
      test,
      `declare const w: (o: unknown) => void\nw({ owns: ['src/x.ts'] })\n`,
    )
    // An error the analysis throws is an observation, which no law owes.
    let mutants
    try {
      mutants = analyze(ts, scratch, [`src/x.ts`], [test]).mutants
      keyAndSelect(mutants, { sources: [`src/x.ts`] })
    } catch (error) {
      observe(`error`, String(error?.message ?? error))
      return
    }
    observe(
      `anchors`,
      mutants.map((m) => ({
        line: m.line,
        operator: m.operator,
        anchor: m.anchor,
        key: m.key,
      })),
    )
    for (const site of plan.sites) observe(`reach`, `anchor ${site.kind}`)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function anchorCheck(plan, observations, expected) {
  const thrown = observations.find((o) => o.checkpoint === `error`)?.value
  if (thrown !== undefined)
    return violation(`error`, `the analysis threw: ${thrown}`, `anchor scope`)
  const got = observations.find((o) => o.checkpoint === `anchors`)?.value
  if (!got)
    return violation(`anchors`, `no analysis was observed`, `completion`)
  for (const m of got) {
    const owed = expected.lines.find((l) => l.line === m.line)
    if (!owed || owed.kind === `prelude`)
      return violation(
        `anchors`,
        `line ${m.line}: a ${m.operator} mutant outside the generated declarations`,
        `anchor scope`,
      )
    if (m.anchor === expected.whole)
      return violation(
        `anchors`,
        `line ${m.line}: a ${m.operator} mutant anchors to the whole file`,
        `anchor scope`,
        { actual: m.anchor, expected: owed.anchor },
      )
    if (m.anchor !== owed.anchor)
      return violation(
        `anchors`,
        `line ${m.line}: a ${m.operator} mutant anchors to ${JSON.stringify(m.anchor)}, owed ${JSON.stringify(owed.anchor)}`,
        `anchor scope`,
        { actual: m.anchor, expected: owed.anchor },
      )
  }
  // A declaration with no mutant would let the anchor law pass unjudged.
  for (const owed of expected.lines)
    if (owed.kind !== `prelude` && !got.some((m) => m.line === owed.line))
      return violation(
        `anchors`,
        `line ${owed.line}: no mutant was generated for ${owed.kind}`,
        `anchor scope`,
      )
  return pass
}

const corruptAnchors = (change) => (trace, plan) => {
  const index = trace.findIndex((o) => o.checkpoint === `anchors`)
  if (index < 0) return undefined
  const value = structuredClone(trace[index].value)
  if (change(value, anchorFixture(plan)) === false) return undefined
  return trace.map((o, i) => (i === index ? { ...o, value } : o))
}
const anchorCalibrations = [
  {
    // The analysis threw, and the driver recorded the error in place of
    // its mutants.
    name: `an analysis that throws is read as no mutants`,
    law: `anchor scope`,
    history: { constructed: `anchor parameter` },
    corrupt: (trace) => [
      ...trace.filter((o) => o.checkpoint !== `anchors`),
      { checkpoint: `error`, value: `mutants is not iterable` },
    ],
  },
  {
    name: `a declaration's mutant anchors to the whole file, as the old walk did`,
    law: `anchor scope`,
    history: { constructed: `anchor parameter` },
    corrupt: corruptAnchors((mutants, fixture) => {
      const m = mutants.find(
        (x) => fixture.lines[x.line - 1]?.kind === `parameter`,
      )
      if (!m) return false
      m.anchor = fixture.whole
    }),
  },
  {
    name: `a declaration's mutants are dropped`,
    law: `anchor scope`,
    history: { constructed: `anchor enumMember` },
    corrupt: corruptAnchors((mutants, fixture) => {
      const kept = mutants.filter(
        (x) => fixture.lines[x.line - 1]?.kind !== `enumMember`,
      )
      if (kept.length === mutants.length) return false
      mutants.splice(0, mutants.length, ...kept)
    }),
  },
]

oracleProperty({
  owns: ['oracle-gaps/schemata.mjs#instrument'],
  id: `oracle-gaps.report-anchor-scope`,
  law: {
    statement: `No mutant outside a top-level statement anchors to the whole file: each mutant's anchor is the tokens of the innermost statement or declaration that holds its site, so a default parameter, a property declaration, an enum member, a decorator, or a heritage clause anchors to its own declaration, and a statement's mutant anchors to that statement.`,
    authority: `Decision by the maintainers on PR #196, 2026-11-23: a mutant outside a statement anchors to its nearest declaration (parameter, property, enum member, decorator, heritage clause), never the whole file; the one-time change of gap keys is accepted and disclosed in the changeset.`,
    limits: `One declaration per line with no nested declarations; operators are > comparisons only. Static blocks and accessors are not generated (no site can anchor to them; their branches were removed). Computed names in object-literal properties are not generated. Constructed histories ignore their base, so their bases repeat one fixture. Reach is counted from the plan, and the per-line check ties it to production. The ~n suffix of a repeated anchor, the function part of a key, and ownership are not judged here.`,
  },
  histories: {
    arbitrary: anchorHistories,
    states: anchorKinds.map((kind) => `anchor ${kind}`),
    runs: 30,
    fixedSeeds: [20261123],
    constructed: [
      ...anchorKinds.map((kind) => ({
        name: `anchor ${kind}`,
        enters: [`anchor ${kind}`],
        build: () => ({
          sites: [{ kind, typed: true, isStatic: true }],
        }),
      })),
      {
        name: `every anchor kind in one file`,
        enters: anchorKinds.map((kind) => `anchor ${kind}`),
        build: () => ({
          sites: anchorKinds.map((kind) => ({
            kind,
            typed: false,
            isStatic: false,
          })),
        }),
      },
    ],
  },
  model: (plan) => anchorFixture(plan),
  driver: anchorDriver,
  check: anchorCheck,
  calibrations: anchorCalibrations,
  timeout: 120_000,
})
