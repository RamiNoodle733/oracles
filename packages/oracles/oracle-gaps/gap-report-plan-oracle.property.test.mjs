/**
 * This oracle owns which test files a gap check runs: the first unmutated
 * pass runs only the files that own the code under judgment, and only the
 * files that can still judge run again after it. It owns
 * `oracle-gaps/plan.mjs#firstPassFiles` and `oracle-gaps/plan.mjs#judgingFiles`.
 *
 * ```ts
 * firstPassFiles({ testFiles, oracleFiles, owners, ordinary: false }) // → the oracle files in owners, sorted by name
 * firstPassFiles({ testFiles, oracleFiles, owners, ordinary: true }) // → those, and every ordinary test file
 * judgingFiles({ files, oracleFiles, failed, broken, ordinary }) // → the oracle files not broken, and with --ordinary the passing ordinary files, in files' order
 * ```
 *
 * Why does an oracle file that passes not run? A test file earns its run by
 * owning code a mutant is in: the owners are the files whose `owns` lists
 * reach the judged mutants. An oracle file that owns none of that code cannot
 * kill any of them, and an ordinary test never judges a mutant, so running
 * either is time spent for no verdict.
 *
 * Three parts carry it. The owners are the oracle files that own a judged
 * mutant's code, one set for the whole run, with or without `--only`. The
 * first pass is one run of each file that may judge, which also gives the
 * report its test results. The judging files are what is left of it once a
 * file has failed: a file broken outside its tests cannot judge, and a failing
 * ordinary file is left out, while an oracle file with a failing law still
 * judges through its passing tests.
 *
 * The laws. Owners only: for every set of test files, oracle files, owners and
 * flags, the first pass runs exactly the test files that are oracle files in
 * the owners, and, with `--ordinary`, the ordinary test files, sorted by name.
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: "the whole point
 * of having owners is that we skip non-owning oracles". Judging files: for
 * every first pass and its failures, the files that run again are, in the
 * first pass's order, its oracle files but those that failed outside their
 * tests, and with `--ordinary` its ordinary files that passed (maintainer
 * decision "Block per law", 2026-11-18). A caller who breaks the first sees a
 * slow check, or a file judging code it does not own; one who breaks the
 * second sees a broken file judge, or a failing ordinary test block mutants.
 *
 * The model reads only the history's files: their kind, whether each owns a
 * judged mutant, whether the config lists it, and how it fared in the first
 * pass. The driver calls the real functions with the sets the check builds.
 * The histories mix owners and non-owners, an owner the config leaves out,
 * ordinary files with and without `--ordinary`, `--only`, names given out of
 * name order, and each way a file fails.
 *
 * Limits: which mutants a run judges, and so who owns them, is decided
 * before this (the owners set is an input here). Up to six files from a fixed
 * set of names that sort differently by code unit and by locale.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '../src/index.js'
import { firstPassFiles, judgingFiles } from './plan.mjs'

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
