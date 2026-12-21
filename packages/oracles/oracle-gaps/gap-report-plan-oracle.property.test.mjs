/**
 * This oracle owns which source files and which test files a gap check runs.
 * It owns `oracle-gaps/plan.mjs#judgedSources`, `#sourceOwnersOf`,
 * `#firstPassOwners`, `#firstPassFiles` and `#judgingFiles`.
 *
 * ```ts
 * judgedSources(given, entryFiles) // → the --source files, or with none every file an owns entry names, once each, sorted
 * firstPassOwners({ oracleFiles, sourced, only, sourceOwners, mutantOwners }) // → the owners the first pass runs
 * firstPassFiles({ testFiles, oracleFiles, owners, ordinary }) // → the oracle files in owners, and with --ordinary every ordinary test file, sorted by name
 * judgingFiles({ files, oracleFiles, failed, broken, ordinary }) // → the oracle files not broken, and with --ordinary the passing ordinary files, in files' order
 * ```
 *
 * Why does an oracle file that passes not run? A test file earns its run by
 * owning code that the run judges. An oracle file that owns none of that
 * code cannot kill any of its mutants, and an ordinary test never judges a
 * mutant, so running either is time spent for no verdict.
 *
 * The parts. The judged sources are the --source files, or with none every
 * file an owns entry names. The owners are the oracle files that own code of
 * a judged file, by an entry or by reach, whether or not that code has a
 * mutant, and the owners of the selected mutants (an authored mutant can be
 * in another file); with --only, only the selected mutants' owners; with no
 * --source and no --only, every oracle file. The first pass is one run of
 * each owner, which also gives the report its test results. The judging
 * files are what is left of it once a file has failed: a file broken outside
 * its tests cannot judge, and a failing ordinary file is left out, while an
 * oracle file with a failing law still judges through its passing tests.
 *
 * The laws. Judged sources and first-pass owners: decisions by Kyle Mathews
 * (GitHub KyleAMathews), 2026-12-15 (with no --source a run runs every oracle
 * and tests their coverage of all the code they own; --source runs only the
 * owners of those files), and the documented --only contract. Owners only:
 * the first pass runs exactly the oracle files among the owners, and with
 * --ordinary the ordinary test files, sorted by name (decision by Kyle
 * Mathews, 2026-12-15: "the whole point of having owners is that we skip
 * non-owning oracles"). Judging files: in the first pass's order, its oracle
 * files but those that failed outside their tests, and with --ordinary its
 * ordinary files that passed (maintainer decision "Block per law",
 * 2026-11-18). A caller who breaks one sees a slow check, a file judging code
 * it does not own, an owner of judged code that never runs, or a broken file
 * that judges.
 *
 * Each model reads only its history: the files' kinds, owners and results,
 * the ownership as the analysis's snapshot gives it, and the flags. Each
 * driver calls the real functions with the inputs the check builds.
 *
 * Limits: which oracle files own or reach a unit is owners.mjs's law (the
 * ownership is an input here). Up to six test files from a fixed set of
 * names that sort differently by code unit and by locale; four oracle files
 * and three sources of up to two units each for the owners; up to six owns
 * entries over four files for the judged sources.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '../src/index.js'
import {
  copyLimitMs,
  stepOf as productionStep,
  firstPassFiles,
  firstPassOwners,
  judgeSequence,
  judgedSources,
  judgingFiles,
  leftOf,
  sourceOwnersOf,
  spentBy,
  storedFits,
} from './plan.mjs'

const OWNERS_ONLY = `owners only`
const JUDGING = `judging files`

// Names whose code-unit order differs from a locale's: upper case before
// lower, a directory before a file, and a letter outside ASCII last.
const NAMES = [
  `tests/b.test.ts`,
  `tests/a.test.ts`,
  `tests/B.test.ts`,
  `tests/a/z.test.ts`,
  `tests/c.test.ts`,
  `tests/ä.test.ts`,
]

// One file: an oracle file or an ordinary test; whether it owns a judged
// mutant's code (only an oracle file can); whether the config lists it as a
// test file; and how it fared in the first pass.
const fileArbitrary = fc.record({
  kind: fc.constantFrom(`oracle`, `ordinary`),
  owner: fc.boolean(),
  listed: fc.constantFrom(true, true, true, false),
  result: fc.constantFrom(
    `passed`,
    `passed`,
    `a failing test`,
    `outside its tests`,
  ),
})
const historyArbitrary = fc.record({
  names: fc.uniqueArray(fc.constantFrom(...NAMES), { maxLength: 6 }),
  files: fc.array(fileArbitrary, { minLength: 6, maxLength: 6 }),
  only: fc.boolean(),
  ordinary: fc.boolean(),
})

// The history's files, each with its name, in the history's order.
const filesOf = (h) => h.names.map((name, i) => ({ name, ...h.files[i] }))
const listedOf = (h) => filesOf(h).filter((f) => f.listed)

// What the check builds from a history: the config's test files in its own
// order, the oracle files it declared, the owners of the judged mutants.
const inputsOf = (h) => ({
  testFiles: listedOf(h).map((f) => f.name),
  oracleFiles: new Set(
    filesOf(h)
      .filter((f) => f.kind === `oracle`)
      .map((f) => f.name),
  ),
  owners: new Set(
    filesOf(h)
      .filter((f) => f.kind === `oracle` && f.owner)
      .map((f) => f.name),
  ),
  only: h.only,
  ordinary: h.ordinary,
})

// The first pass: a listed owner, or a listed ordinary file with --ordinary,
// whether or not --only was given.
const firstModel = (h) => ({
  first: listedOf(h)
    .filter((f) => (f.kind === `oracle` ? f.owner : h.ordinary))
    .map((f) => f.name)
    .sort(),
})

// After the first pass (every listed file stands in for it, in the history's
// order): an oracle file unless broken outside its tests; an ordinary file
// with --ordinary, when it passed.
const judgingModel = (h) => ({
  judging: listedOf(h)
    .filter((f) =>
      f.kind === `oracle`
        ? f.result !== `outside its tests`
        : h.ordinary && f.result === `passed`,
    )
    .map((f) => f.name),
})

const firstReach = (h) => {
  const listed = listedOf(h)
  const states = []
  if (listed.some((f) => f.kind === `oracle` && !f.owner))
    states.push(`a non-owner oracle file`)
  if (filesOf(h).some((f) => f.kind === `oracle` && f.owner && !f.listed))
    states.push(`an owner the config leaves out`)
  if (listed.some((f) => f.kind === `ordinary`))
    states.push(
      h.ordinary
        ? `ordinary files with --ordinary`
        : `ordinary files without --ordinary`,
    )
  if (h.only && listed.some((f) => f.kind === `oracle` && f.owner))
    states.push(`--only`)
  const names = listed.map((f) => f.name)
  if (names.join(`\0`) !== [...names].sort().join(`\0`))
    states.push(`names out of order`)
  return states
}

const judgingReach = (h) => {
  const listed = listedOf(h)
  const states = []
  if (
    listed.some((f) => f.kind === `oracle` && f.result === `outside its tests`)
  )
    states.push(`an oracle file broken outside its tests`)
  if (listed.some((f) => f.kind === `oracle` && f.result === `a failing test`))
    states.push(`an oracle file with a failing test`)
  if (
    h.ordinary &&
    listed.some((f) => f.kind === `ordinary` && f.result !== `passed`)
  )
    states.push(`a failing ordinary file with --ordinary`)
  if (
    h.ordinary &&
    listed.some((f) => f.kind === `ordinary` && f.result === `passed`)
  )
    states.push(`a passing ordinary file with --ordinary`)
  const names = listed.map((f) => f.name)
  if (names.join(`\0`) !== [...names].sort().join(`\0`))
    states.push(`names out of order`)
  return states
}

const passing = { kind: `oracle`, owner: true, listed: true, result: `passed` }
const ordinaryFile = {
  kind: `ordinary`,
  owner: false,
  listed: true,
  result: `passed`,
}
// A history from up to six files, padded with passing owners the names do
// not reach.
const historyOf = (files, flags) => ({
  names: NAMES.slice(0, files.length),
  files: [...files, ...Array(6 - files.length).fill(passing)],
  only: false,
  ordinary: false,
  ...flags,
})

const seenOf = (trace) => (checkpoint) =>
  trace.find((row) => row.checkpoint === checkpoint)?.value

// An error production throws is an observation, and no law owes one.
const guarded = (driver) => (h, observe) => {
  try {
    driver(h, observe)
  } catch (error) {
    observe(`error`, error instanceof Error ? error.message : String(error))
  }
}
const threw = (law, trace) =>
  differs(`error`, law, seenOf(trace)(`error`) ?? null, null)

oracleProperty({
  id: `oracle-gaps.plan.owners-only`,
  owns: [`oracle-gaps/plan.mjs#firstPassFiles`],
  law: {
    statement: `For every set of test files, oracle files, owners and flags, the first unmutated pass runs exactly the test files that are oracle files among the owners of the selected mutants, and, with --ordinary, the ordinary test files, sorted by name; --only changes nothing but the owners.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: "the whole point of having owners is that we skip non-owning oracles"; ordinary test files are not included.`,
    limits: `The owners set is an input: which mutants a run judges is decided before this. Up to six files from a fixed set of names.`,
  },
  histories: {
    arbitrary: historyArbitrary,
    fixedSeeds: [20261215],
    runs: 100,
    states: [
      `a non-owner oracle file`,
      `an owner the config leaves out`,
      `ordinary files without --ordinary`,
      `ordinary files with --ordinary`,
      `--only`,
      `names out of order`,
    ],
    measured: [],
    constructed: [
      {
        name: `a non-owner oracle file`,
        enters: [`a non-owner oracle file`],
        build: () =>
          historyOf([passing, { ...passing, owner: false }, passing]),
      },
      {
        name: `an owner the config leaves out`,
        enters: [`an owner the config leaves out`],
        build: () => historyOf([passing, { ...passing, listed: false }]),
      },
      {
        name: `ordinary files without --ordinary`,
        enters: [`ordinary files without --ordinary`],
        build: () => historyOf([ordinaryFile, passing]),
      },
      {
        name: `ordinary files with --ordinary`,
        enters: [`ordinary files with --ordinary`],
        build: () => historyOf([ordinaryFile, passing], { ordinary: true }),
      },
      {
        name: `--only`,
        enters: [`--only`, `a non-owner oracle file`],
        build: () =>
          historyOf([{ ...passing, owner: false }, passing], { only: true }),
      },
      {
        // b, a, B, a/z: none is in code-unit order.
        name: `names out of order`,
        enters: [`names out of order`],
        build: () => historyOf([passing, passing, passing, passing]),
      },
    ],
  },
  model: firstModel,
  driver: guarded((h, observe) => {
    observe(`first pass`, firstPassFiles(inputsOf(h)))
    for (const state of firstReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(OWNERS_ONLY, trace) ??
    differs(
      `first pass`,
      OWNERS_ONLY,
      seenOf(trace)(`first pass`),
      expected.first,
    ) ??
    pass,
  calibrations: [
    {
      // Every listed file, the every-file baseline this law replaces.
      name: `every test file runs`,
      history: { constructed: `a non-owner oracle file` },
      law: OWNERS_ONLY,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `first pass`
            ? { ...row, value: [...inputsOf(h).testFiles].sort() }
            : row,
        ),
    },
    {
      // Owners in the config's order, not by name.
      name: `files in the config's order`,
      history: { constructed: `names out of order` },
      law: OWNERS_ONLY,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `first pass`
            ? { ...row, value: inputsOf(h).testFiles }
            : row,
        ),
    },
  ],
})

oracleProperty({
  id: `oracle-gaps.plan.judging-files`,
  owns: [`oracle-gaps/plan.mjs#judgingFiles`],
  law: {
    statement: `For every first pass and its failures, the files that run again are, in the first pass's order, its oracle files except those that failed outside their tests, and, with --ordinary, its ordinary files that passed.`,
    authority: `Maintainer decision "Block per law", 2026-11-18 (check.mjs): a failing law judges nothing, its file's passing tests still judge, and a file that failed outside its tests, or a failing ordinary file, does not run again.`,
    limits: `Up to six files from a fixed set of names; a file's result is one of passed, a failing test, or failed outside its tests.`,
  },
  histories: {
    arbitrary: historyArbitrary,
    fixedSeeds: [20261215],
    runs: 100,
    states: [
      `an oracle file broken outside its tests`,
      `an oracle file with a failing test`,
      `a failing ordinary file with --ordinary`,
      `a passing ordinary file with --ordinary`,
      `names out of order`,
    ],
    measured: [],
    constructed: [
      {
        name: `an oracle file broken outside its tests`,
        enters: [
          `an oracle file broken outside its tests`,
          `names out of order`,
        ],
        build: () =>
          historyOf([passing, { ...passing, result: `outside its tests` }]),
      },
      {
        name: `an oracle file with a failing test`,
        enters: [`an oracle file with a failing test`],
        build: () => historyOf([{ ...passing, result: `a failing test` }]),
      },
      {
        name: `ordinary files with --ordinary`,
        enters: [
          `a failing ordinary file with --ordinary`,
          `a passing ordinary file with --ordinary`,
          `names out of order`,
        ],
        build: () =>
          historyOf(
            [
              { ...ordinaryFile, result: `a failing test` },
              ordinaryFile,
              { ...ordinaryFile, result: `outside its tests` },
            ],
            { ordinary: true },
          ),
      },
      {
        name: `names out of order`,
        enters: [`names out of order`],
        build: () => historyOf([passing, passing, passing]),
      },
    ],
  },
  model: judgingModel,
  driver: guarded((h, observe) => {
    const listed = listedOf(h)
    const named = (result) =>
      new Set(listed.filter((f) => result(f.result)).map((f) => f.name))
    observe(
      `judging`,
      judgingFiles({
        files: listed.map((f) => f.name),
        oracleFiles: inputsOf(h).oracleFiles,
        failed: named((result) => result !== `passed`),
        broken: named((result) => result === `outside its tests`),
        ordinary: h.ordinary,
      }),
    )
    for (const state of judgingReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(JUDGING, trace) ??
    differs(`judging`, JUDGING, seenOf(trace)(`judging`), expected.judging) ??
    pass,
  calibrations: [
    {
      // A broken oracle file kept.
      name: `a broken file judges`,
      history: { constructed: `an oracle file broken outside its tests` },
      law: JUDGING,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `judging`
            ? { ...row, value: listedOf(h).map((f) => f.name) }
            : row,
        ),
    },
    {
      // A file whose test failed left out with the broken ones.
      name: `a failing law's file left out`,
      history: { constructed: `an oracle file with a failing test` },
      law: JUDGING,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `judging` ? { ...row, value: [] } : row,
        ),
    },
  ],
})

// The sources a run judges: names that sort differently by code unit and by
// locale, as the test files do.
const SOURCES = [`src/b.ts`, `src/a.ts`, `src/B.ts`, `src/a/z.ts`]
const SOURCED = `judged sources`
const sourcesArbitrary = fc.record({
  // The --source files as given, or none.
  given: fc.option(
    fc.uniqueArray(fc.constantFrom(...SOURCES), { minLength: 1 }),
    {
      nil: null,
    },
  ),
  // The file of each owns entry, in declaration order: an entry per function,
  // so a file can be named more than once.
  entries: fc.array(fc.constantFrom(...SOURCES), { maxLength: 6 }),
})
const sourcesReach = (h) => {
  const states = []
  if (h.given === null) {
    states.push(`no --source`)
    if (new Set(h.entries).size < h.entries.length)
      states.push(`a file named by two entries`)
    if (h.entries.length === 0) states.push(`no owns entry`)
  } else {
    if (h.given.join(`\0`) !== [...h.given].sort().join(`\0`))
      states.push(`--source out of name order`)
    if (h.entries.some((file) => !h.given.includes(file)))
      states.push(`an owned file outside --source`)
  }
  return states
}

oracleProperty({
  id: `oracle-gaps.plan.judged-sources`,
  owns: [`oracle-gaps/plan.mjs#judgedSources`],
  law: {
    statement: `For every --source list or none, and every set of owns entries, the run judges the --source files as given, or with no --source every file an owns entry names, each once, sorted by name.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: with no --source a run tests the oracles' coverage of all the code they own; with --source, only those files.`,
    limits: `All owned code is the files the owns entries name; code an entry reaches only through its call tree in another file is judged only when that file is named. Up to six entries over four files.`,
  },
  histories: {
    arbitrary: sourcesArbitrary,
    fixedSeeds: [20261215],
    runs: 100,
    states: [
      `no --source`,
      `a file named by two entries`,
      `no owns entry`,
      `--source out of name order`,
      `an owned file outside --source`,
    ],
    measured: [],
    constructed: [
      {
        name: `a file named by two entries`,
        enters: [`no --source`, `a file named by two entries`],
        build: () => ({
          given: null,
          entries: [`src/b.ts`, `src/a.ts`, `src/b.ts`, `src/B.ts`],
        }),
      },
      {
        name: `no owns entry`,
        enters: [`no --source`, `no owns entry`],
        build: () => ({ given: null, entries: [] }),
      },
      {
        name: `--source out of name order`,
        enters: [
          `--source out of name order`,
          `an owned file outside --source`,
        ],
        build: () => ({
          given: [`src/b.ts`, `src/a.ts`],
          entries: [`src/a.ts`, `src/B.ts`],
        }),
      },
    ],
  },
  model: (h) => ({
    sources:
      h.given ?? SOURCES.filter((file) => h.entries.includes(file)).sort(),
  }),
  driver: guarded((h, observe) => {
    observe(`sources`, judgedSources(h.given ?? undefined, h.entries))
    for (const state of sourcesReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(SOURCED, trace) ??
    differs(`sources`, SOURCED, seenOf(trace)(`sources`), expected.sources) ??
    pass,
  calibrations: [
    {
      // Each entry's file kept, the repeated one twice.
      name: `a file judged twice`,
      history: { constructed: `a file named by two entries` },
      law: SOURCED,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `sources`
            ? { ...row, value: [...h.entries].sort() }
            : row,
        ),
    },
    {
      // The given files sorted, as the owned files are.
      name: `--source sorted`,
      history: { constructed: `--source out of name order` },
      law: SOURCED,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `sources`
            ? { ...row, value: [...(h.given ?? [])].sort() }
            : row,
        ),
    },
  ],
})

// The owners the first pass runs. Four oracle files and three sources; each
// source has up to two units, each unit and the whole file owned by a subset
// of the oracle files (listing or reaching, as the snapshot holds them).
const ORACLES = [`o/b.test.ts`, `o/a.test.ts`, `o/B.test.ts`, `o/c.test.ts`]
const SOURCE_FILES = [`src/x.ts`, `src/y.ts`, `src/z.ts`]
const OWNERS = `first-pass owners`
const someOracles = fc.uniqueArray(fc.constantFrom(...ORACLES), {
  maxLength: 4,
})
const ownersArbitrary = fc.record({
  // Each source's units' owners and its whole-file owners.
  owned: fc.array(
    fc.record({
      units: fc.array(someOracles, { maxLength: 2 }),
      whole: someOracles,
    }),
    { minLength: 3, maxLength: 3 },
  ),
  // Whether the run names --source files, and which.
  sourced: fc.boolean(),
  judged: fc.uniqueArray(fc.constantFrom(...SOURCE_FILES), { minLength: 1 }),
  // Whether --only (or --gaps-of) selects the mutants.
  only: fc.boolean(),
  // The owners of the mutants the run selects.
  mutantOwners: someOracles,
})
// The snapshot the analysis gives, with names and spans for each unit.
const snapshotOf = (h) => ({
  sources: SOURCE_FILES.map((source, i) => [
    source,
    h.owned[i].units.map((owners, at) => ({
      name: `f${at}`,
      start: at * 10,
      end: at * 10 + 9,
      owners,
      listed: [],
    })),
    h.owned[i].whole,
    [],
  ]),
  owning: ORACLES,
})
// The oracle files that own code of a judged source.
const ownersOfJudged = (h) =>
  ORACLES.filter((oracle) =>
    SOURCE_FILES.some(
      (source, i) =>
        h.judged.includes(source) &&
        (h.owned[i].whole.includes(oracle) ||
          h.owned[i].units.some((owners) => owners.includes(oracle))),
    ),
  )
const ownersModel = (h) => ({
  owners: (h.only
    ? h.mutantOwners
    : h.sourced
      ? ORACLES.filter(
          (oracle) =>
            ownersOfJudged(h).includes(oracle) ||
            h.mutantOwners.includes(oracle),
        )
      : ORACLES
  )
    .slice()
    .sort(),
})
const ownersReach = (h) => {
  const states = []
  if (!h.sourced)
    states.push(h.only ? `--only with no --source` : `no --source`)
  else if (h.only) states.push(`--only with --source`)
  else {
    const judged = ownersOfJudged(h)
    if (judged.some((oracle) => !h.mutantOwners.includes(oracle)))
      states.push(`an owner with no selected mutant`)
    if (
      SOURCE_FILES.some(
        (source, i) =>
          !h.judged.includes(source) &&
          [...h.owned[i].whole, ...h.owned[i].units.flat()].some(
            (oracle) => !judged.includes(oracle),
          ),
      )
    )
      states.push(`an owner of an unjudged source only`)
    if (
      h.owned.some(
        (source, i) =>
          h.judged.includes(SOURCE_FILES[i]) && source.whole.length > 0,
      )
    )
      states.push(`a whole-file owner`)
    if (h.mutantOwners.some((oracle) => !judged.includes(oracle)))
      states.push(`a selected mutant's owner outside the --source code`)
  }
  return states
}
const ownedOf = (units, whole = []) => ({ units, whole })
// File c owns nothing; x is the judged source, which a and b own.
const ownersHistory = (flags) => ({
  owned: [
    ownedOf([[`o/a.test.ts`], [`o/b.test.ts`]]),
    ownedOf([[`o/B.test.ts`]]),
    ownedOf([]),
  ],
  sourced: true,
  judged: [`src/x.ts`],
  only: false,
  mutantOwners: [`o/a.test.ts`],
  ...flags,
})

oracleProperty({
  id: `oracle-gaps.plan.first-owners`,
  owns: [
    `oracle-gaps/plan.mjs#firstPassOwners`,
    `oracle-gaps/plan.mjs#sourceOwnersOf`,
  ],
  law: {
    statement: `For every ownership, --source list or none, selection and set of selected mutants' owners, the first pass runs these oracle files: with --only (or --gaps-of), exactly the owners of the selected mutants; otherwise, with --source, every oracle file that owns, by an entry or by reach, code of a --source file, whether or not that code has a mutant, and the owners of the selected mutants; and with neither, every oracle file.`,
    authority: `Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: with no --source a run runs every oracle and tests their coverage of all the code they own; --source runs only the oracle files that own those files. The documented --only and --gaps-of contract (oracles-setup step 7): a selection runs its mutants and their owners' baseline.`,
    limits: `The ownership is an input, in the snapshot form the analysis gives (owners.mjs): which oracle files own or reach a unit is owners.mjs's law. Four oracle files, three sources of up to two units each.`,
  },
  histories: {
    arbitrary: ownersArbitrary,
    fixedSeeds: [20261216],
    runs: 100,
    states: [
      `no --source`,
      `--only with no --source`,
      `--only with --source`,
      `an owner with no selected mutant`,
      `an owner of an unjudged source only`,
      `a whole-file owner`,
      `a selected mutant's owner outside the --source code`,
    ],
    measured: [],
    constructed: [
      // The selection's three cases hold for any ownership, so each takes
      // its base's.
      {
        name: `no --source`,
        enters: [`no --source`],
        build: (base) => ({ ...base, sourced: false, only: false }),
      },
      {
        name: `--only with no --source`,
        enters: [`--only with no --source`],
        build: (base) => ({ ...base, sourced: false, only: true }),
      },
      {
        name: `--only with --source`,
        enters: [`--only with --source`],
        build: (base) => ({ ...base, sourced: true, only: true }),
      },
      {
        // b owns code of x with no mutant; B and c own only y's code.
        name: `an owner with no selected mutant`,
        enters: [
          `an owner with no selected mutant`,
          `an owner of an unjudged source only`,
        ],
        build: () => ownersHistory(),
      },
      {
        name: `a whole-file owner`,
        enters: [`a whole-file owner`, `an owner with no selected mutant`],
        build: () => ({
          ...ownersHistory({
            judged: [`src/x.ts`, `src/y.ts`],
            mutantOwners: [],
          }),
          owned: [
            ownedOf([[`o/a.test.ts`], [`o/b.test.ts`]]),
            ownedOf([[`o/B.test.ts`]], [`o/c.test.ts`]),
            ownedOf([]),
          ],
        }),
      },
      {
        // An authored mutant in another file: its owner c owns no code of
        // the --source file x, and still runs.
        name: `a selected mutant's owner outside the --source code`,
        enters: [
          `a selected mutant's owner outside the --source code`,
          `an owner with no selected mutant`,
          `an owner of an unjudged source only`,
        ],
        build: () =>
          ownersHistory({ mutantOwners: [`o/a.test.ts`, `o/c.test.ts`] }),
      },
    ],
  },
  model: ownersModel,
  driver: guarded((h, observe) => {
    const sourceOwners = sourceOwnersOf(snapshotOf(h), h.judged)
    observe(
      `owners`,
      [
        ...firstPassOwners({
          oracleFiles: new Set(ORACLES),
          sourced: h.sourced,
          only: h.only,
          sourceOwners,
          mutantOwners: new Set(h.mutantOwners),
        }),
      ].sort(),
    )
    for (const state of ownersReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(OWNERS, trace) ??
    differs(`owners`, OWNERS, seenOf(trace)(`owners`), expected.owners) ??
    pass,
  calibrations: [
    {
      // Only the selected mutants' owners: an owner of mutant-free code of a
      // --source file never runs.
      name: `owners from mutants only`,
      history: { constructed: `an owner with no selected mutant` },
      law: OWNERS,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `owners`
            ? { ...row, value: [...h.mutantOwners].sort() }
            : row,
        ),
    },
    {
      // --only ignored with no --source: every oracle file runs.
      name: `--only runs every oracle file`,
      history: { constructed: `--only with no --source` },
      law: OWNERS,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `owners`
            ? { ...row, value: [...ORACLES].sort() }
            : row,
        ),
    },
    {
      // Every source's owners, the unjudged ones too: a, b and B, not c,
      // which owns nothing.
      name: `an unjudged source's owners run`,
      history: { constructed: `an owner with no selected mutant` },
      law: OWNERS,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `owners`
            ? {
                ...row,
                value: ORACLES.filter((oracle) =>
                  h.owned.some(
                    (source) =>
                      source.whole.includes(oracle) ||
                      source.units.some((owners) => owners.includes(oracle)),
                  ),
                ).sort(),
              }
            : row,
        ),
    },
    {
      // The --source code's owners only: a selected mutant's owner in
      // another file does not run.
      name: `a selected mutant's owner left out`,
      history: {
        constructed: `a selected mutant's owner outside the --source code`,
      },
      law: OWNERS,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `owners`
            ? { ...row, value: [`o/a.test.ts`, `o/b.test.ts`] }
            : row,
        ),
    },
  ],
})

// The tests of one owner file, in file order, for a mutant's judge sequence
// (L3 and the order, decisions by Kyle Mathews, 2026-12-17). Each test is a
// named history, a generated unit, or a name that only looks like one; it has
// an unmutated time; and it reached the mutant's site or did not.
const SEQUENCE = `judge sequence`
const FILE = `tests/a.test.ts`
// Times on both sides of the coarse steps' edges (under 100 ms, then
// doubling from 100 ms).
const TIMES = [
  0, 1, 99, 100, 199, 200, 205, 300, 400, 800, 999, 1000, 2500, 82_000,
]
const testArbitrary = fc.record({
  kind: fc.constantFrom(
    `named`,
    `named`,
    `generated`,
    `decoy`,
    `calibration`,
    `determinism`,
  ),
  ms: fc.constantFrom(...TIMES),
  reaching: fc.constantFrom(true, true, false),
})
const sequenceArbitrary = fc.record({
  tests: fc.array(testArbitrary, { minLength: 1, maxLength: 9 }),
  // The file's own load reached the site.
  background: fc.constantFrom(false, false, false, true),
})
// Each test's key: a generated unit of fixed seed i or of the random seed, a
// named history, a calibration, a determinism unit, or a decoy whose name
// holds `generated` or `calibration` but is a named history.
const keyOf = (test, i) =>
  `${FILE} > p > ${
    {
      named: [`fixed seed 1: h${i}`, `random seed: h${i}`][i % 2],
      // A calibration or determinism unit whose name also ends as a
      // generated unit's is still a calibration or determinism unit.
      calibration: [
        `calibration: c${i}`,
        `inner > calibration: c${i}`,
        `calibration: c${i} > random seed: generated`,
      ][i % 3],
      determinism: [
        `determinism: constructed history: h${i}`,
        `determinism: generated ${i}`,
        `determinism: d${i} > fixed seed ${i}: generated`,
      ][i % 3],
      generated:
        i % 2 === 0
          ? `fixed seed ${i}: generated`
          : `inner > random seed: generated`,
      decoy: [
        `calibration ${i}: random seed: generated`,
        `fixed seed ${i}: generated twice`,
      ][i % 2],
    }[test.kind]
  }`
// A random seed's generated unit is named once a file, so a second one is a
// decoy.
const testsOf = (h) => {
  let randomSeen = false
  return h.tests.map((test, i) => {
    let kind = test.kind
    if (kind === `generated` && i % 2 === 1) {
      if (randomSeen) kind = `named`
      randomSeen = true
    }
    return { ...test, kind, key: keyOf({ kind }, i), i }
  })
}
// A time's coarse step: under 100 ms is 0, then 100 ms doubling (100, 200,
// 400, ...), so noise in a fast test's time orders nothing.
const stepOf = (ms) => {
  if (ms < 100) return 0
  let step = 100
  while (step * 2 <= ms) step *= 2
  return step
}
// The model: the reaching tests but calibrations, named histories (decoys
// included) before generated units and those before determinism units, each
// group by its tests' steps with ties in file order; a chunk closes once its
// steps reach the larger of 1 s and the steps of all chunks before it, or at
// its group's end; each chunk runs in file order.
const sequenceModel = (h) => ({
  steps: testsOf(h).map((t) => stepOf(t.ms)),
  ...chunksModel(h),
})
const chunksModel = (h) => {
  if (h.background) return { chunks: null }
  const reached = testsOf(h).filter((t) => t.reaching)
  const byTime = (x, y) => stepOf(x.ms) - stepOf(y.ms) || x.i - y.i
  const groups = [
    reached
      .filter((t) => t.kind === `named` || t.kind === `decoy`)
      .sort(byTime),
    reached.filter((t) => t.kind === `generated`).sort(byTime),
    reached.filter((t) => t.kind === `determinism`).sort(byTime),
  ]
  const chunks = []
  let before = 0
  for (const group of groups) {
    let open = []
    let time = 0
    for (const test of group) {
      open.push(test)
      time += stepOf(test.ms)
      if (time >= Math.max(1000, before)) {
        chunks.push(open)
        before += time
        open = []
        time = 0
      }
    }
    if (open.length > 0) {
      chunks.push(open)
      before += time
    }
  }
  return {
    chunks: chunks.map((chunk) =>
      [...chunk].sort((x, y) => x.i - y.i).map((t) => t.key),
    ),
  }
}
const sequenceReach = (h) => {
  const states = []
  if (h.background) return [`the file's load reached the site`]
  const tests = testsOf(h)
  const reached = tests.filter((t) => t.reaching)
  if (reached.length === 0) states.push(`no test reached the site`)
  if (tests.some((t) => !t.reaching) && reached.length > 0)
    states.push(`a test that did not reach the site`)
  if (
    reached.some((t) => t.kind === `generated`) &&
    reached.some((t) => t.kind !== `generated`)
  )
    states.push(`named and generated tests`)
  if (reached.some((t) => t.kind === `decoy`)) states.push(`a decoy name`)
  if (reached.some((t) => t.kind === `calibration`))
    states.push(`a calibration that reached the site`)
  if (
    reached.some((t) => t.kind === `determinism`) &&
    reached.some((t) => t.kind !== `determinism` && t.kind !== `calibration`)
  )
    states.push(`a determinism unit beside a history`)
  const model = chunksModel(h).chunks
  if (model.length >= 3) states.push(`three chunks or more`)
  // Two reaching tests of one group whose times differ inside one step.
  if (
    reached.some((x) =>
      reached.some(
        (y) =>
          x.i < y.i &&
          x.ms > y.ms &&
          stepOf(x.ms) === stepOf(y.ms) &&
          (x.kind === `generated`) === (y.kind === `generated`),
      ),
    )
  )
    states.push(`times that differ inside one step`)
  if (tests.some((t) => t.ms >= 100 && stepOf(t.ms) === t.ms))
    states.push(`a time on a step's edge`)
  if (
    model.some((chunk) => {
      const order = chunk.map((key) => reached.find((t) => t.key === key))
      return order.some(
        (t, k) => k > 0 && stepOf(t.ms) < stepOf(order[k - 1].ms),
      )
    })
  )
    states.push(`a chunk whose file order is not its time order`)
  return states
}
const reachingTest = (kind, ms) => ({ kind, ms, reaching: true })

oracleProperty({
  id: `oracle-gaps.plan.judge-sequence`,
  owns: [
    `oracle-gaps/plan.mjs#judgeSequence`,
    `oracle-gaps/plan.mjs#isGenerated`,
    `oracle-gaps/plan.mjs#stepOf`,
  ],
  law: {
    statement: `For every owner file's tests, in file order with their unmutated times, and every mutant's reaching tests, the file's copies run exactly the reaching tests but calibrations (\`calibration: ...\`), each once, in a sequence of chunks: named histories before generated units (\`fixed seed N: generated\`, \`random seed: generated\`) and those before determinism units (\`determinism: ...\`), each group by its tests' coarse steps (a time under 100 ms is 0, a longer one the largest of 100 ms, 200 ms, 400 ms and so on that it reaches) with ties in file order; each chunk is the shortest next stretch of that order whose steps reach the larger of 1 s and the steps of all chunks before it, and a group's last chunk ends with the group; each chunk runs its tests in file order. When the file's own load reached the mutant's site, the file runs whole.`,
    authority: `Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: L3 (a mutant's judges are the owner tests that reached its site in the first unmutated run), the order (L16, named histories first, 2026-12-15, and then the fastest first), and laws A to D of the L3 + order + L15 design; and, after the evidence run (2026-12-17), determinism units last and no calibration, since a calibration judges the oracle and kills no mutant, and times compared in coarse steps, so noise in a fast test's time changes no order ("the idea is to try to hit the mutants first with fast tests").`,
    limits: `One file of up to nine tests; times from a fixed set around the 1 s first chunk. Which tests reached the site is an input (the capture's law). Whether a chunk run with no mutant reproduces the full run is the check's (check.mjs).`,
  },
  histories: {
    arbitrary: sequenceArbitrary,
    fixedSeeds: [20261217],
    runs: 200,
    states: [
      `the file's load reached the site`,
      `no test reached the site`,
      `a test that did not reach the site`,
      `named and generated tests`,
      `a decoy name`,
      `a calibration that reached the site`,
      `a determinism unit beside a history`,
      `three chunks or more`,
      `a chunk whose file order is not its time order`,
      `times that differ inside one step`,
      `a time on a step's edge`,
    ],
    measured: [],
    constructed: [
      {
        name: `the file's load reached the site`,
        enters: [`the file's load reached the site`],
        build: () => ({
          tests: [reachingTest(`named`, 300)],
          background: true,
        }),
      },
      {
        name: `no test reached the site`,
        enters: [`no test reached the site`],
        build: () => ({
          tests: [{ ...reachingTest(`named`, 300), reaching: false }],
          background: false,
        }),
      },
      {
        // A slow generated unit first in the file, then named histories of
        // falling time: three chunks, the generated one last.
        name: `named and generated tests`,
        enters: [
          `named and generated tests`,
          `three chunks or more`,
          `a chunk whose file order is not its time order`,
          `a test that did not reach the site`,
        ],
        build: () => ({
          tests: [
            reachingTest(`generated`, 82_000),
            reachingTest(`named`, 2500),
            reachingTest(`named`, 999),
            { ...reachingTest(`named`, 1), reaching: false },
            reachingTest(`named`, 1),
            reachingTest(`named`, 300),
          ],
          background: false,
        }),
      },
      {
        // A calibration and a determinism unit, each faster than the
        // history and the generated unit: the calibration never runs, and
        // the determinism unit runs last.
        name: `calibration and determinism units`,
        enters: [
          `a calibration that reached the site`,
          `a determinism unit beside a history`,
          `named and generated tests`,
        ],
        build: () => ({
          tests: [
            reachingTest(`determinism`, 1),
            reachingTest(`calibration`, 1),
            reachingTest(`named`, 300),
            reachingTest(`generated`, 300),
          ],
          background: false,
        }),
      },
      {
        name: `a time on a step's edge`,
        enters: [`a time on a step's edge`],
        build: () => ({
          tests: [reachingTest(`named`, 200), reachingTest(`named`, 800)],
          background: false,
        }),
      },
      {
        // 99 ms and 1 ms are one step (0): file order, not time, orders
        // them, and the steps of the two 1 s tests (800 ms each) close the
        // one chunk only with the second.
        name: `times that differ inside one step`,
        enters: [`times that differ inside one step`],
        build: () => ({
          tests: [
            reachingTest(`named`, 99),
            reachingTest(`named`, 1),
            reachingTest(`named`, 1000),
            reachingTest(`named`, 1000),
          ],
          background: false,
        }),
      },
      {
        name: `a decoy name`,
        enters: [`a decoy name`],
        build: () => ({
          tests: [
            reachingTest(`named`, 300),
            reachingTest(`decoy`, 300),
            reachingTest(`generated`, 1),
          ],
          background: false,
        }),
      },
    ],
  },
  model: sequenceModel,
  driver: guarded((h, observe) => {
    const tests = testsOf(h)
    observe(
      `chunks`,
      judgeSequence({
        tests: tests.map(({ key, ms }) => ({ key, ms })),
        reaching: tests.filter((t) => t.reaching).map((t) => t.key),
        background: h.background,
      }),
    )
    observe(
      `steps`,
      tests.map((t) => productionStep(t.ms)),
    )
    for (const state of sequenceReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(SEQUENCE, trace) ??
    differs(`chunks`, SEQUENCE, seenOf(trace)(`chunks`), expected.chunks) ??
    differs(`steps`, SEQUENCE, seenOf(trace)(`steps`), expected.steps) ??
    pass,
  calibrations: [
    {
      // A time on a step's edge read as the step below it.
      name: `a step's edge rounds down`,
      history: { constructed: `a time on a step's edge` },
      law: SEQUENCE,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `steps`
            ? { ...row, value: row.value.map((step) => step / 2) }
            : row,
        ),
    },
    {
      // Today's rule: every test from the first reaching one, in one copy.
      name: `every test from the first reaching one`,
      history: { constructed: `named and generated tests` },
      law: SEQUENCE,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `chunks`
            ? { ...row, value: [testsOf(h).map((t) => t.key)] }
            : row,
        ),
    },
    {
      // The reaching tests in one copy, in file order: no order by time.
      name: `the reaching tests in one copy`,
      history: { constructed: `named and generated tests` },
      law: SEQUENCE,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `chunks`
            ? {
                ...row,
                value: [
                  testsOf(h)
                    .filter((t) => t.reaching)
                    .map((t) => t.key),
                ],
              }
            : row,
        ),
    },
    {
      // A decoy read as a generated unit: it runs last.
      name: `a decoy runs with the generated units`,
      history: { constructed: `a decoy name` },
      law: SEQUENCE,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `chunks`
            ? {
                ...row,
                value: [
                  [testsOf(h)[0].key],
                  [testsOf(h)[1].key],
                  [testsOf(h)[2].key],
                ],
              }
            : row,
        ),
    },
    {
      // A calibration judges, and the determinism unit runs first: the
      // order by time alone.
      name: `calibrations judge, by time alone`,
      history: { constructed: `calibration and determinism units` },
      law: SEQUENCE,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `chunks`
            ? { ...row, value: [testsOf(h).map((t) => t.key)] }
            : row,
        ),
    },
    {
      // A file whose load reached the site, judged by its tests alone.
      name: `the load's reach ignored`,
      history: { constructed: `the file's load reached the site` },
      law: SEQUENCE,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `chunks`
            ? { ...row, value: [[testsOf(h)[0].key]] }
            : row,
        ),
    },
  ],
})

// What a mutant's copies may spend of its limit (L15, decided by Kyle Mathews,
// 2026-12-15: a wall clock of 10 s per mutant; 2026-12-17: its copies' run
// time, no flag, and stored copies count as they ran).
const LIMITED = `mutant limit`
const STORED = [`completed`, `cut by time`, `cut by count`, `skipped`]
const limitArbitrary = fc.record({
  spentMs: fc.constantFrom(0, 1, 4000, 6000, 9999, 10_000, 12_000),
  backstopMs: fc.constantFrom(500, 9000, 10_000, 3_000_000),
  stored: fc.constantFrom(...STORED),
  storedMs: fc.constantFrom(0, 500, 6000, 9999, 10_000),
})
// A stored copy as the store keeps it: its time is its run time, or the limit
// it was cut at.
const storedUnitOf = (h) =>
  ({
    completed: { seconds: h.storedMs / 1000 },
    'cut by time': {
      timedOut: true,
      cause: `backstop`,
      seconds: h.storedMs / 1000,
    },
    'cut by count': {
      timedOut: true,
      cause: `spin`,
      seconds: h.storedMs / 1000,
    },
    skipped: { skipped: true, seconds: 0 },
  })[h.stored]
const limitModel = (h) => {
  const left = Math.max(0, 10_000 - h.spentMs)
  return {
    left,
    copyLimit: Math.min(h.backstopMs, left),
    // A copy cut by time is reused as a cut only when no more is left than
    // its limit; any other is reused when its time fits what is left.
    fits:
      h.stored === `cut by time`
        ? left <= h.storedMs
          ? `reuse`
          : `rerun`
        : h.stored !== `skipped` && h.storedMs <= left
          ? `reuse`
          : `rerun`,
    spent: h.stored === `skipped` ? 0 : h.storedMs,
  }
}
const limitReach = (h) => {
  const { left, fits } = limitModel(h)
  const states = []
  if (left === 0) states.push(`nothing left`)
  if (h.backstopMs < left) states.push(`a backstop under what is left`)
  if (left > 0 && left < h.backstopMs)
    states.push(`what is left under the backstop`)
  states.push(
    `a stored copy ${h.stored} that is ${fits === `reuse` ? `reused` : `run again`}`,
  )
  return states
}

oracleProperty({
  id: `oracle-gaps.plan.mutant-limit`,
  owns: [
    `oracle-gaps/plan.mjs#leftOf`,
    `oracle-gaps/plan.mjs#copyLimitMs`,
    `oracle-gaps/plan.mjs#storedFits`,
    `oracle-gaps/plan.mjs#spentBy`,
  ],
  law: {
    statement: `For every mutant's spent run time, copy backstop and stored copy, its copies add up to at most 10 s of run time: what is left is 10 s less what its copies spent, and never below 0; a copy's limit is the smaller of its backstop and what is left; a copy spends its run time, a cut copy the limit it was cut at, and a skipped copy nothing; a stored copy cut by time is reused only when what is left is no more than its limit, and a stored copy that a count or a state ended or that completed only when its time fits what is left; any other runs again, a skipped one too.`,
    authority: `L15, decided by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: every mutant's gap attempt has a wall-clock limit, 10 s by default, that overrides the test's own settings; decisions of 2026-12-17: no flag, the clock is the copies' run time, and stored copies count as they ran (law C of the L3 + order + L15 design).`,
    limits: `Spent times, backstops and stored times from fixed sets around 10 s. Which copies a mutant runs and when a cut makes it a gap are the check's (check.mjs) and the end-to-end oracle's.`,
  },
  histories: {
    arbitrary: limitArbitrary,
    fixedSeeds: [20261217],
    runs: 200,
    states: [
      `nothing left`,
      `a backstop under what is left`,
      `what is left under the backstop`,
      ...STORED.flatMap((kind) => [
        ...(kind === `skipped` ? [] : [`a stored copy ${kind} that is reused`]),
        `a stored copy ${kind} that is run again`,
      ]),
    ],
    measured: [],
    constructed: [
      ...STORED.filter((stored) => stored !== `skipped`).map((stored) => ({
        name: `a stored copy ${stored} that is reused`,
        enters: [`a stored copy ${stored} that is reused`],
        // Cut by time at 6 s with 4 s left; else 500 ms in 6 s left.
        build: () =>
          stored === `cut by time`
            ? { spentMs: 6000, backstopMs: 3_000_000, stored, storedMs: 6000 }
            : { spentMs: 4000, backstopMs: 3_000_000, stored, storedMs: 500 },
      })),
      ...STORED.map((stored) => ({
        name: `a stored copy ${stored} that is run again`,
        enters: [
          `a stored copy ${stored} that is run again`,
          `what is left under the backstop`,
        ],
        // Cut at 500 ms with 6 s left; else 9.999 s in 6 s left; a skipped
        // copy always.
        build: () =>
          stored === `cut by time`
            ? { spentMs: 4000, backstopMs: 9000, stored, storedMs: 500 }
            : { spentMs: 4000, backstopMs: 9000, stored, storedMs: 9999 },
      })),
      {
        name: `nothing left`,
        enters: [`nothing left`, `a stored copy completed that is run again`],
        build: () => ({
          spentMs: 12_000,
          backstopMs: 500,
          stored: `completed`,
          storedMs: 500,
        }),
      },
      {
        name: `a backstop under what is left`,
        enters: [`a backstop under what is left`],
        build: () => ({
          spentMs: 1,
          backstopMs: 500,
          stored: `skipped`,
          storedMs: 0,
        }),
      },
    ],
  },
  model: limitModel,
  driver: guarded((h, observe) => {
    const left = leftOf(h.spentMs)
    observe(`left`, left)
    observe(`copy limit`, copyLimitMs(h.backstopMs, left))
    observe(`fits`, storedFits(storedUnitOf(h), left))
    observe(`spent`, spentBy(storedUnitOf(h)))
    for (const state of limitReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(LIMITED, trace) ??
    differs(`left`, LIMITED, seenOf(trace)(`left`), expected.left) ??
    differs(
      `copy limit`,
      LIMITED,
      seenOf(trace)(`copy limit`),
      expected.copyLimit,
    ) ??
    differs(`fits`, LIMITED, seenOf(trace)(`fits`), expected.fits) ??
    differs(`spent`, LIMITED, seenOf(trace)(`spent`), expected.spent) ??
    pass,
  calibrations: [
    {
      // No limit: a copy keeps its backstop whatever was spent.
      name: `the backstop alone`,
      history: { constructed: `nothing left` },
      law: LIMITED,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `copy limit`
            ? { ...row, value: h.backstopMs }
            : row,
        ),
    },
    {
      // A cut reused under more time than it was cut at.
      name: `a short cut reused`,
      history: { constructed: `a stored copy cut by time that is run again` },
      law: LIMITED,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `fits` ? { ...row, value: `reuse` } : row,
        ),
    },
    {
      // A cut copy that spends nothing.
      name: `a cut spends nothing`,
      history: { constructed: `a stored copy cut by time that is reused` },
      law: LIMITED,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `spent` ? { ...row, value: 0 } : row,
        ),
    },
    {
      // What is left below zero.
      name: `a negative remainder`,
      history: { constructed: `nothing left` },
      law: LIMITED,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `left` ? { ...row, value: -2000 } : row,
        ),
    },
  ],
})
