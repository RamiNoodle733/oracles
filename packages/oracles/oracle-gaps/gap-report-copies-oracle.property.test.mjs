/**
 * This oracle owns how the gap check bounds and reads a mutant's copies: the
 * limits each copy runs under, when a mutant needs no copy at all, and which
 * copies count toward its verdict. It owns `oracle-gaps/plan.mjs`'s
 * `mostCallsOf`, `callBudget`, `backstopMs`, `workBudget`, `valueChangesOf`,
 * `changesNothing`, `countOnly`, `cutByTime`, `lawCut` and `countedCopies`.
 *
 * ```ts
 * callBudget(2_000) // → 200_000: a hundred times the most calls, at least 100_000
 * backstopMs(60_000, 2) // → 660_000: the hang limit plus 300 times the file's seconds
 * changesNothing(7, targets, unmutated) // → true when no owner run changed a value of mutant 7
 * await countedCopies([run, kill, run], options) // → [run, kill]: up to the first kill, cut, or budget
 * ```
 *
 * Why does a copy that kills not count? When the work of a mutant's copies,
 * added up in its owner files' order, passes the work budget on that copy,
 * the copy fails bounded work instead: its own verdicts were reached by more
 * work than the budget allows, so they are not a kill. A walk that checked the
 * kill first would credit a kill that the budget forbids.
 *
 * Three parts carry it. The limits: a copy's call budget and wall-clock
 * backstop, and a mutant's work budget, all from its files' unmutated runs.
 * The shortcut: a mutant that changed no value in any owner file's unmutated
 * runs, reached by no nondeterministic test, runs as the unmutated code did,
 * so their units are its own. The walk: the copies in order, each read under
 * the count-only rule, stopping at the first kill, cut, or budget.
 *
 * The laws. Copy limits: for every file's unmutated rows, the call budget is
 * a hundred times the most calls one of its tests made in either pass (its
 * code at load is no test), at least 100,000 (G6); the backstop is the hang
 * limit plus 300 times its unmutated seconds, 10 s when unmeasured (M
 * 2026-11-23, C 2026-11-30); the work budget over owner files is ten times
 * the sum of their most calls, at least 100,000 (G1, option A). No run
 * needed: for every mutant, it needs no copy exactly when each owner file has
 * an unmutated unit whose rows, at load or in a test, in either pass, never
 * changed a value of it, and no test that reached it is nondeterministic.
 * Count-only spins: for every copy, a spin keeps its built-in verdicts only
 * when each comes from an unclocked test the baseline counts (M 2026-11-16,
 * R19a); any other copy is unchanged. Counted copies: for every mutant's
 * copies, the walk counts each copy, after the count-only rule, up to and
 * including the first that kills, that a failing law cut (C 2026-11-23), or
 * that a clock cut, the backstop or Vitest's limit (the outcome rule,
 * 2026-11-14); the copy whose work passes the budget counts as a work-budget
 * cut naming its counted tests, and nothing after it; a skipped copy runs
 * again, and a copy with no unit ends the walk as missing. A caller who breaks
 * these sees a spin's clock-dependent count kill, a kill past the budget, or
 * a hang decide a verdict.
 *
 * The model reads only the history: the rows and flags each file and copy
 * has. The driver calls the real functions with units shaped as the check
 * builds them, and a kill test that reads the history's kind, since whether
 * a unit's verdicts kill is classify.mjs's law. The histories put the most
 * calls on either side of the floors, in a load row, in either pass, change
 * values at load and in a test, and walk copies of every kind, with clocked
 * and uncounted work, skipped copies and missing ones.
 *
 * Limits: whether a unit's own verdicts kill is judged by the classify oracle,
 * not here. Seconds are quarter multiples, so the backstop's sum is exact.
 * Up to three files, five copies, and fixed test names.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '../src/index.js'
import {
  backstopMs,
  callBudget,
  changesNothing,
  countedCopies,
  countOnly,
  mostCallsOf,
  valueChangesOf,
  workBudget,
} from './plan.mjs'

const LIMITS = `copy limits`
const NO_RUN = `no run needed`
const COUNT_ONLY = `count-only spins`
const COUNTED = `counted copies`

const FILES = [`tests/a.test.ts`, `tests/b.test.ts`, `tests/c.test.ts`]
// A test's name has a suite, so a key holds the separator twice.
const testOf = (slot) => `suite > t${slot}`
const keyOf = (file, slot) => `${file} > ${testOf(slot)}`
const loadKey = (file) => `${file} > (background)`

const seenOf = (trace) => (checkpoint) =>
  trace.find((row) => row.checkpoint === checkpoint)?.value

// An error production throws is an observation, and no law owes one: the
// check rejects it before it compares the law's values.
const guarded = (driver) => async (h, observe) => {
  try {
    await driver(h, observe)
  } catch (error) {
    observe(`error`, error instanceof Error ? error.message : String(error))
  }
}
const threw = (law, trace) =>
  differs(`error`, law, seenOf(trace)(`error`) ?? null, null)

// ---------------------------------------------------------------- rows ---

// One row of an unmutated run: its calls (none recorded: null), and the
// mutants whose value it changed.
const rowArbitrary = fc.record({
  calls: fc.option(fc.integer({ min: 0, max: 6000 }), { nil: null }),
  infected: fc.uniqueArray(fc.integer({ min: 1, max: 3 }), { maxLength: 2 }),
})
// Each file's rows in one pass: two tests, then its code at load; a missing
// row is null.
const fileRowsArbitrary = fc.array(fc.option(rowArbitrary, { nil: null }), {
  minLength: 3,
  maxLength: 3,
})
const passArbitrary = fc.array(fileRowsArbitrary, {
  minLength: 3,
  maxLength: 3,
})
const passesArbitrary = fc.array(passArbitrary, { minLength: 2, maxLength: 2 })

// The rows of a pass as the capture keys them.
const rowsOf = (pass) =>
  new Map(
    pass.flatMap((slots, f) =>
      slots.flatMap((row, slot) =>
        row === null
          ? []
          : [
              [
                slot === 2 ? loadKey(FILES[f]) : keyOf(FILES[f], slot),
                {
                  ...(row.calls === null ? {} : { calls: row.calls }),
                  infected: row.infected,
                  ...(slot === 2 ? { background: true } : {}),
                },
              ],
            ],
      ),
    ),
  )

// A file's rows over both passes, each with whether it is the load row.
const fileRows = (passes, f) =>
  passes.flatMap((pass) =>
    pass[f].flatMap((row, slot) =>
      row === null ? [] : [{ ...row, load: slot === 2 }],
    ),
  )
const mostOf = (passes, f) =>
  Math.max(
    0,
    ...fileRows(passes, f)
      .filter((row) => !row.load)
      .map((row) => row.calls ?? 0),
  )

// ------------------------------------------------------- copy limits ---

const SECONDS = [0, 0.25, 1.5, 4, 12.75, 60]
const limitsArbitrary = fc.record({
  passes: passesArbitrary,
  hangLimit: fc.integer({ min: 0, max: 120_000 }),
  seconds: fc.array(fc.option(fc.constantFrom(...SECONDS), { nil: null }), {
    minLength: 3,
    maxLength: 3,
  }),
  owners: fc.uniqueArray(fc.integer({ min: 0, max: 2 }), { maxLength: 3 }),
})

const limitsModel = (h) => ({
  callBudgets: FILES.map((_, f) =>
    Math.max(100_000, 100 * mostOf(h.passes, f)),
  ),
  backstops: FILES.map(
    (_, f) => h.hangLimit + (h.seconds[f] ?? 10) * 300 * 1000,
  ),
  workBudget: Math.max(
    100_000,
    10 * h.owners.reduce((sum, f) => sum + mostOf(h.passes, f), 0),
  ),
})

const limitsReach = (h) => {
  const states = []
  const most = FILES.map((_, f) => mostOf(h.passes, f))
  if (most.some((calls) => calls > 1000))
    states.push(`a file past the call floor`)
  if (most.some((calls) => calls <= 1000))
    states.push(`a file at the call floor`)
  if (
    FILES.some((_, f) =>
      fileRows(h.passes, f).some(
        (row) => row.load && (row.calls ?? 0) > mostOf(h.passes, f),
      ),
    )
  )
    states.push(`a load row with the most calls`)
  if (
    FILES.some((_, f) => {
      const firstMost = Math.max(
        0,
        ...h.passes[0][f].slice(0, 2).map((row) => row?.calls ?? 0),
      )
      return mostOf(h.passes, f) > firstMost
    })
  )
    states.push(`the most calls in the second pass`)
  if (
    h.passes.some((pass) =>
      pass.some((slots) => slots.some((row) => row?.calls === null)),
    )
  )
    states.push(`a row without calls`)
  if (h.seconds.some((s) => s === null)) states.push(`an unmeasured file`)
  if (h.owners.reduce((sum, f) => sum + most[f], 0) > 10_000)
    states.push(`work past the floor`)
  if (h.owners.length >= 2) states.push(`several owner files`)
  return states
}

const emptyFile = [null, null, null]
const callsRow = (calls) => ({ calls, infected: [] })

oracleProperty({
  id: `oracle-gaps.copies.limits`,
  owns: [
    `oracle-gaps/plan.mjs#mostCallsOf`,
    `oracle-gaps/plan.mjs#callBudget`,
    `oracle-gaps/plan.mjs#backstopMs`,
    `oracle-gaps/plan.mjs#workBudget`,
  ],
  law: {
    statement: `For every file's unmutated rows over both passes, its call budget is a hundred times the most calls one of its tests made (a load row is no test), at least 100,000; its backstop is the hang limit plus 300 times its unmutated seconds, 10 s when unmeasured; and a mutant's work budget is ten times the sum of its owner files' most calls, at least 100,000.`,
    authority: `Maintainer dispositions G6 (call budget) and G1 option A (work budget); M 2026-11-23 "Backstops are fine, set high" and C 2026-11-30 "The backstop's margin is 3x over the legal maximum" (check.mjs).`,
    limits: `Seconds are quarter multiples up to 60, so the backstop is exact; up to 6,000 calls per row and three files.`,
  },
  histories: {
    arbitrary: limitsArbitrary,
    fixedSeeds: [20261215],
    runs: 100,
    states: [
      `a file past the call floor`,
      `a file at the call floor`,
      `a load row with the most calls`,
      `the most calls in the second pass`,
      `a row without calls`,
      `an unmeasured file`,
      `work past the floor`,
      `several owner files`,
    ],
    measured: [],
    constructed: [
      {
        name: `floors`,
        enters: [
          `a file past the call floor`,
          `a file at the call floor`,
          `a load row with the most calls`,
          `the most calls in the second pass`,
          `a row without calls`,
          `an unmeasured file`,
          `several owner files`,
        ],
        build: () => ({
          passes: [
            [
              [callsRow(1200), { calls: null, infected: [] }, callsRow(5000)],
              [callsRow(10), null, null],
              emptyFile,
            ],
            [
              [callsRow(3), null, null],
              [callsRow(1001), null, null],
              emptyFile,
            ],
          ],
          hangLimit: 60_000,
          seconds: [1.5, null, 0.25],
          owners: [0, 1],
        }),
      },
      {
        name: `work past the floor`,
        enters: [
          `work past the floor`,
          `a file past the call floor`,
          `several owner files`,
        ],
        build: () => ({
          passes: [
            [
              [callsRow(6000), null, null],
              [callsRow(4001), null, null],
              [callsRow(999), null, null],
            ],
            [emptyFile, emptyFile, emptyFile],
          ],
          hangLimit: 0,
          seconds: [60, 0, 12.75],
          owners: [0, 1, 2],
        }),
      },
    ],
  },
  model: limitsModel,
  driver: guarded((h, observe) => {
    const most = mostCallsOf(h.passes.map(rowsOf))
    observe(
      `call budgets`,
      FILES.map((file) => callBudget(most.get(file))),
    )
    observe(
      `backstops`,
      FILES.map((_, f) => backstopMs(h.hangLimit, h.seconds[f] ?? undefined)),
    )
    observe(`work budget`, workBudget(h.owners.map((f) => most.get(FILES[f]))))
    for (const state of limitsReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) => {
    const seen = seenOf(trace)
    return (
      threw(LIMITS, trace) ??
      differs(
        `call budgets`,
        LIMITS,
        seen(`call budgets`),
        expected.callBudgets,
      ) ??
      differs(`backstops`, LIMITS, seen(`backstops`), expected.backstops) ??
      differs(
        `work budget`,
        LIMITS,
        seen(`work budget`),
        expected.workBudget,
      ) ??
      pass
    )
  },
  calibrations: [
    {
      // The load row's calls counted as a test's.
      name: `a load row sets the budget`,
      history: { constructed: `floors` },
      law: LIMITS,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `call budgets`
            ? {
                ...row,
                value: [500_000, ...limitsModel(h).callBudgets.slice(1)],
              }
            : row,
        ),
    },
    {
      // An unmeasured file given no time of its own.
      name: `an unmeasured file has only the hang limit`,
      history: { constructed: `floors` },
      law: LIMITS,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `backstops`
            ? {
                ...row,
                value: [
                  limitsModel(h).backstops[0],
                  60_000,
                  limitsModel(h).backstops[2],
                ],
              }
            : row,
        ),
    },
  ],
})

// ----------------------------------------------------- no run needed ---

const noRunArbitrary = fc.record({
  passes: passesArbitrary,
  number: fc.integer({ min: 1, max: 3 }),
  targets: fc.uniqueArray(fc.integer({ min: 0, max: 2 }), { maxLength: 3 }),
  unmutated: fc.array(fc.constantFrom(true, true, false), {
    minLength: 3,
    maxLength: 3,
  }),
  // The tests that reached the mutant, and those that are nondeterministic,
  // by file and test.
  reached: fc.uniqueArray(
    fc.record({
      f: fc.integer({ min: 0, max: 2 }),
      slot: fc.integer({ min: 0, max: 1 }),
    }),
    { maxLength: 3, selector: (t) => `${t.f}:${t.slot}` },
  ),
  nondeterministic: fc.uniqueArray(
    fc.record({
      f: fc.integer({ min: 0, max: 2 }),
      slot: fc.integer({ min: 0, max: 1 }),
    }),
    { maxLength: 2, selector: (t) => `${t.f}:${t.slot}` },
  ),
})

const changedIn = (h, f) =>
  fileRows(h.passes, f).some((row) => row.infected.includes(h.number))
const reachedKeys = (h) => h.reached.map((t) => keyOf(FILES[t.f], t.slot))
const nondeterministicKeys = (h) =>
  new Set(h.nondeterministic.map((t) => keyOf(FILES[t.f], t.slot)))

const noRunModel = (h) => ({
  noRun:
    h.targets.every((f) => h.unmutated[f] && !changedIn(h, f)) &&
    reachedKeys(h).every((key) => !nondeterministicKeys(h).has(key)),
})

const noRunReach = (h) => {
  const states = []
  if (h.targets.some((f) => changedIn(h, f)))
    states.push(`an owner file changed a value`)
  if (
    h.targets.some(
      (f) =>
        h.passes.some((pass) => pass[f][2]?.infected.includes(h.number)) &&
        !h.passes.some((pass) =>
          pass[f].slice(0, 2).some((row) => row?.infected.includes(h.number)),
        ),
    )
  )
    states.push(`a value changed at load only`)
  if (
    h.targets.some(
      (f) =>
        h.passes[1][f].some((row) => row?.infected.includes(h.number)) &&
        !h.passes[0][f].some((row) => row?.infected.includes(h.number)),
    )
  )
    states.push(`a value changed only in the second pass`)
  if (
    h.targets.some(
      (f) =>
        h.passes[0][f].filter((row) => row !== null).length >= 2 &&
        h.passes[0][f][0]?.infected.includes(h.number) &&
        !h.passes[0][f]
          .slice(1)
          .some((row) => row?.infected.includes(h.number)) &&
        !h.passes[1][f].some((row) => row?.infected.includes(h.number)),
    )
  )
    states.push(`a value changed in the first row only`)
  if (
    h.targets.some((f) => h.unmutated[f] && fileRows(h.passes, f).length === 0)
  )
    states.push(`an owner file with no rows`)
  if (h.targets.some((f) => !h.unmutated[f]))
    states.push(`an owner without an unmutated unit`)
  if (reachedKeys(h).some((key) => nondeterministicKeys(h).has(key)))
    states.push(`a nondeterministic test reached it`)
  if (FILES.some((_, f) => !h.targets.includes(f) && changedIn(h, f)))
    states.push(`a value changed outside its owners`)
  if (noRunModel(h).noRun && h.targets.length > 0) states.push(`no run needed`)
  return states
}

const quiet = (calls = 1) => ({ calls, infected: [] })
const infects = (number) => ({ calls: 1, infected: [number] })

oracleProperty({
  id: `oracle-gaps.copies.no-run`,
  owns: [
    `oracle-gaps/plan.mjs#valueChangesOf`,
    `oracle-gaps/plan.mjs#changesNothing`,
  ],
  law: {
    statement: `For every mutant, its owner files' unmutated runs and the tests that reached it, it needs no copy of its own exactly when each owner file has an unmutated unit whose rows, at load or in a test, in either pass, never changed a value of the mutant, and no test that reached it is nondeterministic.`,
    authority: `The gap check's reuse rule (check.mjs, judged end to end by oracle-gaps.report in gap-report-oracle.property.test.mjs): a mutant that changes no value in its owners' runs runs exactly as the unmutated code does.`,
    limits: `Three files of two tests and a load row each, mutants 1 to 3.`,
  },
  histories: {
    arbitrary: noRunArbitrary,
    fixedSeeds: [20261215],
    runs: 100,
    states: [
      `an owner file changed a value`,
      `a value changed at load only`,
      `a value changed only in the second pass`,
      `a value changed in the first row only`,
      `an owner without an unmutated unit`,
      `an owner file with no rows`,
      `a nondeterministic test reached it`,
      `a value changed outside its owners`,
      `no run needed`,
    ],
    measured: [],
    constructed: [
      {
        name: `no run needed`,
        enters: [`no run needed`, `a value changed outside its owners`],
        build: () => ({
          passes: [
            [
              [quiet(), quiet(), quiet()],
              [quiet(), null, null],
              [infects(2), null, null],
            ],
            [[quiet(), null, null], emptyFile, emptyFile],
          ],
          number: 2,
          targets: [0, 1],
          unmutated: [true, true, true],
          reached: [{ f: 0, slot: 0 }],
          nondeterministic: [{ f: 0, slot: 1 }],
        }),
      },
      {
        name: `a value changed at load only`,
        enters: [
          `an owner file changed a value`,
          `a value changed at load only`,
        ],
        build: () => ({
          passes: [
            [[quiet(), null, infects(1)], emptyFile, emptyFile],
            [emptyFile, emptyFile, emptyFile],
          ],
          number: 1,
          targets: [0],
          unmutated: [true, true, true],
          reached: [],
          nondeterministic: [],
        }),
      },
      {
        name: `a value changed only in the second pass`,
        enters: [
          `an owner file changed a value`,
          `a value changed only in the second pass`,
        ],
        build: () => ({
          passes: [
            [emptyFile, [quiet(), quiet(), null], emptyFile],
            [emptyFile, [null, infects(3), null], emptyFile],
          ],
          number: 3,
          targets: [1],
          unmutated: [true, true, true],
          reached: [{ f: 1, slot: 1 }],
          nondeterministic: [],
        }),
      },
      {
        // The first row of a file changed the value, and later rows of the
        // same file did not: the file's set must keep the first row's mutant.
        name: `a value changed in the first row only`,
        enters: [
          `an owner file changed a value`,
          `a value changed in the first row only`,
        ],
        build: () => ({
          passes: [
            [[infects(1), quiet(), quiet()], emptyFile, emptyFile],
            [emptyFile, emptyFile, emptyFile],
          ],
          number: 1,
          targets: [0],
          unmutated: [true, true, true],
          reached: [{ f: 0, slot: 0 }],
          nondeterministic: [],
        }),
      },
      {
        // An owner file whose unmutated unit recorded no row at all.
        name: `an owner file with no rows`,
        enters: [`an owner file with no rows`, `no run needed`],
        build: () => ({
          passes: [
            [[quiet(), null, null], emptyFile, emptyFile],
            [emptyFile, emptyFile, emptyFile],
          ],
          number: 1,
          targets: [0, 2],
          unmutated: [true, true, true],
          reached: [],
          nondeterministic: [],
        }),
      },
      {
        name: `an owner without an unmutated unit`,
        enters: [`an owner without an unmutated unit`],
        build: () => ({
          passes: [
            [[quiet(), null, null], [quiet(), null, null], emptyFile],
            [emptyFile, emptyFile, emptyFile],
          ],
          number: 1,
          targets: [0, 1],
          unmutated: [true, false, true],
          reached: [],
          nondeterministic: [],
        }),
      },
      {
        name: `a nondeterministic test reached it`,
        enters: [`a nondeterministic test reached it`],
        build: () => ({
          passes: [
            [[quiet(), quiet(), null], emptyFile, emptyFile],
            [emptyFile, emptyFile, emptyFile],
          ],
          number: 2,
          targets: [0],
          unmutated: [true, true, true],
          reached: [
            { f: 0, slot: 0 },
            { f: 0, slot: 1 },
          ],
          nondeterministic: [{ f: 0, slot: 1 }],
        }),
      },
    ],
  },
  model: noRunModel,
  driver: guarded((h, observe) => {
    const valueChanges = valueChangesOf(h.passes.map(rowsOf))
    const targets = {
      oracleTargets: h.targets.map((f) => FILES[f]),
      oracleKeys: reachedKeys(h),
    }
    observe(
      `no run needed`,
      changesNothing(h.number, targets, {
        unmutated: new Set(FILES.filter((_, f) => h.unmutated[f])),
        valueChanges,
        nondeterministic: nondeterministicKeys(h),
      }),
    )
    for (const state of noRunReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(NO_RUN, trace) ??
    differs(
      `no run needed`,
      NO_RUN,
      seenOf(trace)(`no run needed`),
      expected.noRun,
    ) ??
    pass,
  calibrations: [
    {
      name: `a load-time change ignored`,
      history: { constructed: `a value changed at load only` },
      law: NO_RUN,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `no run needed` ? { ...row, value: true } : row,
        ),
    },
  ],
})

// -------------------------------------------------- count-only spins ---

const verdictArbitrary = fc.record({
  slot: fc.integer({ min: 0, max: 3 }),
  clocked: fc.boolean(),
})
const spinArbitrary = fc.record({
  cause: fc.constantFrom(
    `spin`,
    `spin`,
    `no progress`,
    `work budget`,
    `backstop`,
  ),
  builtIn: fc.option(fc.array(verdictArbitrary, { maxLength: 3 }), {
    nil: null,
  }),
  // The baseline's count-only tests, by test.
  work: fc.uniqueArray(fc.integer({ min: 0, max: 3 }), { maxLength: 4 }),
})

const FILE = FILES[0]
const builtInOf = (verdicts, file = FILE) =>
  verdicts.map((v) => ({
    key: keyOf(file, v.slot),
    test: testOf(v.slot),
    clocked: v.clocked,
    route: `fixed seed`,
  }))
// A copy's built-in verdicts after the count-only rule, as the model states
// it: a spin keeps them when each is unclocked and counted; null: none.
const keptBuiltIn = (cause, verdicts, counts, file = FILE) => {
  if (verdicts === null) return null
  if (cause !== `spin`) return builtInOf(verdicts, file)
  return verdicts.every((v) => !v.clocked && counts(v.slot))
    ? builtInOf(verdicts, file)
    : null
}
// The copy a count-only history gives: cut, with its verdicts if any.
const spinUnitOf = (h) => ({
  file: FILE,
  timedOut: true,
  seconds: 2,
  spunBy: keyOf(FILE, 0),
  cause: h.cause,
  ...(h.builtIn === null ? {} : { builtIn: builtInOf(h.builtIn) }),
})
// A unit as data: a field set to undefined is a field the unit lacks.
const dataOf = (unit) =>
  Object.fromEntries(
    Object.entries(unit).filter(([, value]) => value !== undefined),
  )
const workKeys = (slots, files = [FILE]) =>
  new Set(files.flatMap((file) => slots.map((slot) => keyOf(file, slot))))

const spinReach = (h) => {
  const states = []
  if (h.cause !== `spin`) states.push(`no spin`)
  if (h.cause === `spin` && h.builtIn === null)
    states.push(`a spin with no verdicts`)
  if (h.cause === `spin` && h.builtIn?.length === 0)
    states.push(`a spin with an empty list`)
  if (
    h.cause === `spin` &&
    keptBuiltIn(h.cause, h.builtIn, (slot) => h.work.includes(slot))?.length
  )
    states.push(`a spin keeps its verdicts`)
  if (h.cause === `spin` && h.builtIn?.some((v) => v.clocked))
    states.push(`a clocked verdict`)
  if (
    h.cause === `spin` &&
    h.builtIn?.some((v) => !v.clocked && !h.work.includes(v.slot))
  )
    states.push(`an uncounted verdict`)
  if (h.cause !== `spin` && h.builtIn?.some((v) => v.clocked))
    states.push(`a clocked verdict of another cut`)
  return states
}

oracleProperty({
  id: `oracle-gaps.copies.count-only`,
  owns: [`oracle-gaps/plan.mjs#countOnly`],
  law: {
    statement: `For every copy, a spin keeps its built-in verdicts only when each comes from an unclocked test that the baseline counts, and otherwise keeps none; a copy that is not a spin is unchanged.`,
    authority: `M 2026-11-16, "Spin, no progress and the work budget are kills"; v21.1 R19a, count-only kills (check.mjs, classify.mjs).`,
    limits: `Four tests of one file; a verdict's route is not read by this rule.`,
  },
  histories: {
    arbitrary: spinArbitrary,
    fixedSeeds: [20261215],
    runs: 100,
    states: [
      `no spin`,
      `a spin with no verdicts`,
      `a spin with an empty list`,
      `a spin keeps its verdicts`,
      `a clocked verdict`,
      `an uncounted verdict`,
      `a clocked verdict of another cut`,
    ],
    measured: [],
    constructed: [
      {
        name: `a spin keeps its verdicts`,
        enters: [`a spin keeps its verdicts`],
        build: () => ({
          cause: `spin`,
          builtIn: [{ slot: 1, clocked: false }],
          work: [1, 2],
        }),
      },
      {
        name: `a clocked verdict`,
        enters: [`a clocked verdict`],
        build: () => ({
          cause: `spin`,
          builtIn: [
            { slot: 1, clocked: false },
            { slot: 2, clocked: true },
          ],
          work: [1, 2],
        }),
      },
      {
        name: `an uncounted verdict`,
        enters: [`an uncounted verdict`],
        build: () => ({
          cause: `spin`,
          builtIn: [{ slot: 3, clocked: false }],
          work: [1],
        }),
      },
      {
        name: `a spin with no verdicts`,
        enters: [`a spin with no verdicts`],
        build: () => ({ cause: `spin`, builtIn: null, work: [] }),
      },
      {
        name: `a spin with an empty list`,
        enters: [`a spin with an empty list`],
        build: () => ({ cause: `spin`, builtIn: [], work: [] }),
      },
      {
        name: `a clocked verdict of another cut`,
        enters: [`no spin`, `a clocked verdict of another cut`],
        build: () => ({
          cause: `no progress`,
          builtIn: [{ slot: 0, clocked: true }],
          work: [],
        }),
      },
    ],
  },
  // The copy as given, its built-in verdicts kept or dropped by the rule.
  model: (h) => {
    const kept = keptBuiltIn(h.cause, h.builtIn, (slot) =>
      h.work.includes(slot),
    )
    return {
      unit: dataOf({
        ...spinUnitOf(h),
        builtIn: kept === null ? undefined : kept,
      }),
    }
  },
  driver: guarded((h, observe) => {
    observe(`unit`, dataOf(countOnly(spinUnitOf(h), workKeys(h.work))))
    for (const state of spinReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(COUNT_ONLY, trace) ??
    differs(`unit`, COUNT_ONLY, seenOf(trace)(`unit`), expected.unit) ??
    pass,
  calibrations: [
    {
      name: `a clocked spin kills`,
      history: { constructed: `a clocked verdict` },
      law: COUNT_ONLY,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `unit`
            ? { ...row, value: dataOf(spinUnitOf(h)) }
            : row,
        ),
    },
    {
      // Another field of the copy changed with the verdicts.
      name: `a cut loses its spinning test`,
      history: { constructed: `a clocked verdict` },
      law: COUNT_ONLY,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `unit`
            ? {
                ...row,
                value: dataOf({
                  ...spinUnitOf(h),
                  spunBy: undefined,
                  builtIn: undefined,
                }),
              }
            : row,
        ),
    },
  ],
})

// --------------------------------------------------- counted copies ---

// A copy's kind: it runs and does not kill, kills, fails a test that is no
// cut, spins, is cut by a failing law (or by a passing test's spin), by the
// backstop, by its mutant's limit (L15), or by Vitest's limit; its batch
// skipped it; or it has no unit.
const KINDS = [
  `runs`,
  `kills`,
  `fails`,
  `spin`,
  `stalls`,
  `backstop`,
  `vitest limit`,
  `skipped`,
  `missing`,
  `mutant limit`,
]
// A rerun gives a unit, none, or a unit its batch skipped again.
const RERUNS = [`runs`, `kills`, `stalls`, `missing`, `skipped`]
const workRowArbitrary = fc.record({
  slot: fc.integer({ min: 0, max: 3 }),
  calls: fc.option(fc.integer({ min: 0, max: 60 }), { nil: null }),
  clocked: fc.constantFrom(false, false, true),
  route: fc.constantFrom(`fixed seed`, `random seed`),
})
const copyArbitrary = fc.record({
  kind: fc.constantFrom(...KINDS),
  rerun: fc.constantFrom(...RERUNS),
  // The test whose stall or spin cut the copy.
  spunBy: fc.integer({ min: 0, max: 3 }),
  rows: fc.uniqueArray(workRowArbitrary, {
    maxLength: 3,
    selector: (r) => r.slot,
  }),
  builtIn: fc.array(verdictArbitrary, { maxLength: 2 }),
})
const walkArbitrary = fc.record({
  copies: fc.array(copyArbitrary, { maxLength: 5 }),
  budget: fc.integer({ min: 0, max: 150 }),
  // The baseline's count-only tests and failing laws, by test key: file f's
  // test t is f * 4 + t, so one test name can count in one file only.
  work: fc.uniqueArray(fc.integer({ min: 0, max: 11 }), { maxLength: 8 }),
  failing: fc.uniqueArray(fc.integer({ min: 0, max: 11 }), { maxLength: 4 }),
})

const copyFile = (i) => FILES[i % FILES.length]
// The key of copy i's test `slot`, as the history numbers it.
const keyAt = (i, slot) => (i % FILES.length) * 4 + slot
const keysOf = (ids) =>
  new Set(ids.map((id) => keyOf(FILES[Math.floor(id / 4)], id % 4)))
// Whether copy i's test `slot` counts work, and whether it is a failing law.
const countsAt = (h, i, slot) => h.work.includes(keyAt(i, slot))
const failingAt = (h, i, slot) => h.failing.includes(keyAt(i, slot))
// The same test name counts, or fails, in another file only.
const elsewhere = (ids, i, slot) =>
  FILES.some((_, f) => f !== i % FILES.length && ids.includes(f * 4 + slot))

// The unit the check would hold for copy `i` of kind `kind`.
const unitOf = (copy, i, kind) => {
  const file = copyFile(i)
  const rows = copy.rows.map((r) => [
    keyOf(file, r.slot),
    {
      ...(r.calls === null ? {} : { calls: r.calls }),
      clocked: r.clocked,
      route: r.route,
    },
  ])
  const base = { id: i, file, rows, tests: [{ state: `passed` }] }
  if (kind === `runs`) return base
  if (kind === `kills`) return { ...base, kill: true }
  if (kind === `fails`)
    return {
      ...base,
      tests: [
        { state: `failed`, message: `AssertionError: expected 1 to be 2` },
      ],
    }
  if (kind === `spin` || kind === `stalls`)
    return {
      ...base,
      timedOut: true,
      cause: kind === `spin` ? `spin` : `no progress`,
      spunBy: keyOf(file, copy.spunBy),
      builtIn: builtInOf(copy.builtIn, file),
    }
  if (kind === `backstop`) return { ...base, timedOut: true, cause: `backstop` }
  if (kind === `mutant limit`)
    return { ...base, timedOut: true, cause: `out of time` }
  if (kind === `vitest limit`)
    return {
      ...base,
      tests: [
        { state: `passed` },
        { state: `failed`, message: `Error: Test timed out in 65000ms.` },
      ],
    }
  if (kind === `skipped`) return { id: i, file, skipped: true }
  return undefined
}

// The walk as the law states it.
const walkModel = (h) => {
  const counted = []
  const reruns = []
  const work = (copy, i) =>
    copy.rows.reduce(
      (sum, r) =>
        sum + (countsAt(h, i, r.slot) && !r.clocked ? (r.calls ?? 0) : 0),
      0,
    )
  let total = 0
  for (const [i, copy] of h.copies.entries()) {
    let kind = copy.kind
    if (kind === `skipped`) {
      reruns.push(i)
      kind = copy.rerun
    }
    // A rerun that is skipped again has no unit either.
    if (kind === `missing` || kind === `skipped`)
      return { counted, overBudget: false, missing: i, reruns }
    const cut = kind === `spin` || kind === `stalls`
    // The copy's unit, its verdicts after the count-only rule.
    const given = unitOf(copy, i, kind)
    const kept =
      kind === `spin`
        ? keptBuiltIn(
            `spin`,
            copy.builtIn,
            (slot) => countsAt(h, i, slot),
            copyFile(i),
          )
        : given.builtIn
    const view = dataOf({ ...given, builtIn: kept ?? undefined })
    if (
      (cut && failingAt(h, i, copy.spunBy)) ||
      kind === `backstop` ||
      kind === `mutant limit` ||
      kind === `vitest limit`
    ) {
      counted.push(view)
      break
    }
    total += work(copy, i)
    if (total > h.budget) {
      counted.push({
        file: copyFile(i),
        timedOut: true,
        seconds: 0,
        cause: `work budget`,
        builtIn: copy.rows
          .filter(
            (r) => countsAt(h, i, r.slot) && !r.clocked && (r.calls ?? 0) > 0,
          )
          .map((r) => ({ test: testOf(r.slot), route: r.route })),
      })
      return { counted, overBudget: true, missing: null, reruns }
    }
    counted.push(view)
    if (kind === `kills`) break
  }
  return { counted, overBudget: false, missing: null, reruns }
}

const walkReach = (h) => {
  const states = []
  const kinds = h.copies.map((c) => (c.kind === `skipped` ? c.rerun : c.kind))
  const result = walkModel(h)
  const last = result.counted.length - 1
  const ended = kinds[last]
  if (ended === `kills` && last < kinds.length - 1 && !result.overBudget)
    states.push(`a kill ends the walk`)
  if (
    (ended === `spin` || ended === `stalls`) &&
    failingAt(h, last, h.copies[last].spunBy) &&
    last < kinds.length - 1
  )
    states.push(`a failing law's cut ends the walk`)
  if (
    kinds
      .slice(0, last)
      .some(
        (kind, i) =>
          (kind === `spin` || kind === `stalls`) &&
          !failingAt(h, i, h.copies[i].spunBy),
      )
  )
    states.push(`a cut by a passing test goes on`)
  if (ended === `backstop` && last < kinds.length - 1)
    states.push(`the backstop ends the walk`)
  if (ended === `vitest limit` && last < kinds.length - 1)
    states.push(`Vitest's limit ends the walk`)
  if (ended === `mutant limit` && last < kinds.length - 1)
    states.push(`the mutant limit ends the walk`)
  if (kinds.slice(0, last).includes(`fails`))
    states.push(`a failing test is no cut`)
  if (result.overBudget) states.push(`work past the budget`)
  // A cut copy is not charged: its counted calls would pass the budget.
  if (
    !result.overBudget &&
    result.missing === null &&
    [`backstop`, `mutant limit`, `vitest limit`, `spin`, `stalls`].includes(
      kinds[last],
    ) &&
    h.copies
      .slice(0, last + 1)
      .reduce(
        (sum, c, i) =>
          sum +
          c.rows.reduce(
            (s, r) =>
              s + (countsAt(h, i, r.slot) && !r.clocked ? (r.calls ?? 0) : 0),
            0,
          ),
        0,
      ) > h.budget
  )
    states.push(`a cut copy is not charged`)
  if (result.overBudget && kinds[last] === `kills`)
    states.push(`a kill past the budget`)
  if (
    result.overBudget &&
    h.copies[last].rows.some(
      (r) => !countsAt(h, last, r.slot) || r.clocked || r.calls === 0,
    )
  )
    states.push(`a budget cut leaves out uncounted tests`)
  if (
    h.copies
      .slice(0, last + 1)
      .some((c, i) =>
        c.rows.some(
          (r) => (r.clocked || !countsAt(h, i, r.slot)) && (r.calls ?? 0) > 0,
        ),
      )
  )
    states.push(`uncounted work`)
  // The same test name counts, or is a failing law, in another file only.
  if (
    h.copies
      .slice(0, last + 1)
      .some((c, i) =>
        c.rows.some(
          (r) =>
            !r.clocked &&
            (r.calls ?? 0) > 0 &&
            !countsAt(h, i, r.slot) &&
            elsewhere(h.work, i, r.slot),
        ),
      )
  )
    states.push(`a test of the same name counts in another file`)
  if (
    kinds
      .slice(0, last)
      .some(
        (kind, i) =>
          (kind === `spin` || kind === `stalls`) &&
          !failingAt(h, i, h.copies[i].spunBy) &&
          elsewhere(h.failing, i, h.copies[i].spunBy),
      )
  )
    states.push(`a law of the same name fails in another file`)
  if (result.reruns.length > 0 && result.missing === null)
    states.push(`a skipped copy runs again`)
  if (result.missing !== null && h.copies[result.missing].kind === `missing`)
    states.push(`a missing copy`)
  if (result.missing !== null && h.copies[result.missing].kind === `skipped`)
    states.push(
      h.copies[result.missing].rerun === `skipped`
        ? `a rerun skipped again`
        : `a rerun with no unit`,
    )
  if (
    result.counted.length > 1 &&
    !result.overBudget &&
    result.missing === null
  )
    states.push(`several counted copies`)
  return states
}

const runs = (rows = [], extra = {}) => ({
  kind: `runs`,
  rerun: `runs`,
  spunBy: 0,
  rows,
  builtIn: [],
  ...extra,
})
const counts = (slot, calls, extra = {}) => ({
  slot,
  calls,
  clocked: false,
  route: `fixed seed`,
  ...extra,
})

oracleProperty({
  id: `oracle-gaps.copies.counted`,
  owns: [
    `oracle-gaps/plan.mjs#countedCopies`,
    `oracle-gaps/plan.mjs#cutByTime`,
    `oracle-gaps/plan.mjs#lawCut`,
  ],
  law: {
    statement: `For every mutant's copies in its owner files' order, the walk counts each copy, after the count-only rule, up to and including the first that kills, that a failing law cut, or that the backstop, its mutant's limit (L15) or Vitest's limit cut; the copies' work (calls of counted, unclocked tests) adds up, and the copy whose work passes the budget counts as a work-budget cut naming its counted tests, with nothing after it; a skipped copy runs again, and a copy with no unit ends the walk as missing.`,
    authority: `The outcome rule (register 2026-11-14, "Deterministic cuts, outcome rule"); C 2026-11-23, "Count-cut label precedence"; maintainer disposition G1 option A, the work budget (check.mjs); L15, the mutant limit, decided by Kyle Mathews (GitHub KyleAMathews), 2026-12-15 and 2026-12-17: a mutant cut by it is a gap.`,
    limits: `Whether a unit's own verdicts kill is classify.mjs's law and is read here from the history. Up to five copies over three files, four tests each.`,
  },
  histories: {
    arbitrary: walkArbitrary,
    fixedSeeds: [20261215],
    runs: 100,
    states: [
      `a kill ends the walk`,
      `a failing law's cut ends the walk`,
      `a cut by a passing test goes on`,
      `the backstop ends the walk`,
      `the mutant limit ends the walk`,
      `Vitest's limit ends the walk`,
      `a failing test is no cut`,
      `work past the budget`,
      `a cut copy is not charged`,
      `a kill past the budget`,
      `a budget cut leaves out uncounted tests`,
      `uncounted work`,
      `a test of the same name counts in another file`,
      `a law of the same name fails in another file`,
      `a skipped copy runs again`,
      `a missing copy`,
      `a rerun with no unit`,
      `a rerun skipped again`,
      `several counted copies`,
    ],
    measured: [],
    constructed: [
      {
        name: `a kill ends the walk`,
        enters: [
          `a kill ends the walk`,
          `several counted copies`,
          `a failing test is no cut`,
        ],
        build: () => ({
          copies: [
            runs([counts(0, 5)], { kind: `fails` }),
            runs([], { kind: `kills` }),
            runs(),
          ],
          budget: 100,
          work: [0],
          failing: [],
        }),
      },
      {
        name: `a failing law's cut ends the walk`,
        enters: [
          `a failing law's cut ends the walk`,
          `a cut by a passing test goes on`,
          `several counted copies`,
        ],
        build: () => ({
          copies: [
            runs([], {
              kind: `spin`,
              spunBy: 1,
              builtIn: [{ slot: 1, clocked: false }],
            }),
            runs([], { kind: `stalls`, spunBy: 2 }),
            runs([], { kind: `kills` }),
          ],
          budget: 100,
          work: [1],
          failing: [6],
        }),
      },
      {
        name: `the backstop ends the walk`,
        enters: [`the backstop ends the walk`],
        build: () => ({
          copies: [runs([], { kind: `backstop` }), runs([], { kind: `kills` })],
          budget: 100,
          work: [],
          failing: [],
        }),
      },
      {
        // L15 (decided by Kyle Mathews, 2026-12-15 and 2026-12-17).
        name: `the mutant limit ends the walk`,
        enters: [`the mutant limit ends the walk`],
        build: () => ({
          copies: [
            runs([], { kind: `mutant limit` }),
            runs([], { kind: `kills` }),
          ],
          budget: 100,
          work: [],
          failing: [],
        }),
      },
      {
        name: `Vitest's limit ends the walk`,
        enters: [`Vitest's limit ends the walk`],
        build: () => ({
          copies: [
            runs([], { kind: `vitest limit` }),
            runs([], { kind: `kills` }),
          ],
          budget: 100,
          work: [],
          failing: [],
        }),
      },
      {
        // The second copy's counted calls pass the budget, though it kills;
        // its clocked and uncounted tests are not named.
        name: `a kill past the budget`,
        enters: [
          `work past the budget`,
          `a kill past the budget`,
          `a budget cut leaves out uncounted tests`,
          `uncounted work`,
        ],
        build: () => ({
          copies: [
            runs([counts(0, 30), counts(1, 50, { clocked: true })]),
            runs(
              [
                counts(0, 25, { route: `random seed` }),
                counts(2, 60),
                counts(3, 0),
              ],
              { kind: `kills` },
            ),
            runs(),
          ],
          budget: 50,
          work: [0, 4, 7],
          failing: [],
        }),
      },
      {
        // The backstop cuts the second copy, whose counted calls would pass
        // the budget: the cut counts, and no budget cut replaces it.
        name: `a cut copy is not charged`,
        enters: [`a cut copy is not charged`, `the backstop ends the walk`],
        build: () => ({
          copies: [
            runs([counts(0, 30)]),
            runs([counts(0, 60)], { kind: `backstop` }),
            runs(),
          ],
          budget: 50,
          work: [0, 4],
          failing: [],
        }),
      },
      {
        // A failing law's stall cuts the copy whose calls would pass the
        // budget.
        name: `a failing law's cut is not charged`,
        enters: [
          `a cut copy is not charged`,
          `a failing law's cut ends the walk`,
        ],
        build: () => ({
          copies: [
            runs([counts(1, 55)], { kind: `stalls`, spunBy: 2 }),
            runs(),
          ],
          budget: 50,
          work: [1],
          failing: [2],
        }),
      },
      {
        // File b's test of the same name as file a's counted one does not
        // count: its calls would pass the budget.
        name: `a test of the same name counts in another file`,
        enters: [
          `a test of the same name counts in another file`,
          `a kill ends the walk`,
          `several counted copies`,
          `uncounted work`,
        ],
        build: () => ({
          copies: [
            runs([counts(0, 40)]),
            runs([counts(0, 40)]),
            runs([], { kind: `kills` }),
            runs(),
          ],
          budget: 50,
          work: [0],
          failing: [],
        }),
      },
      {
        // File a's stall names its test t0, a failing law only in file b: the
        // walk goes on to the kill.
        name: `a law of the same name fails in another file`,
        enters: [
          `a law of the same name fails in another file`,
          `a cut by a passing test goes on`,
          `a kill ends the walk`,
          `several counted copies`,
        ],
        build: () => ({
          copies: [
            runs([], { kind: `stalls`, spunBy: 0 }),
            runs([], { kind: `kills` }),
            runs(),
          ],
          budget: 100,
          work: [],
          failing: [4],
        }),
      },
      {
        name: `a skipped copy runs again`,
        enters: [`a skipped copy runs again`, `several counted copies`],
        build: () => ({
          copies: [
            runs(),
            runs([], { kind: `skipped`, rerun: `kills` }),
            runs(),
          ],
          budget: 100,
          work: [],
          failing: [],
        }),
      },
      {
        name: `a missing copy`,
        enters: [`a missing copy`],
        build: () => ({
          copies: [runs(), runs([], { kind: `missing` }), runs()],
          budget: 100,
          work: [],
          failing: [],
        }),
      },
      {
        name: `a rerun with no unit`,
        enters: [`a rerun with no unit`],
        build: () => ({
          copies: [runs([], { kind: `skipped`, rerun: `missing` }), runs()],
          budget: 100,
          work: [],
          failing: [],
        }),
      },
      {
        // The rerun's batch skipped the copy again: it ran no test, so it
        // has no unit to count.
        name: `a rerun skipped again`,
        enters: [`a rerun skipped again`],
        build: () => ({
          copies: [
            runs(),
            runs([], { kind: `skipped`, rerun: `skipped` }),
            runs(),
          ],
          budget: 100,
          work: [],
          failing: [],
        }),
      },
    ],
  },
  model: walkModel,
  driver: guarded(async (h, observe) => {
    const reruns = []
    const counted = await countedCopies(
      h.copies.map((copy, i) => ({
        file: copyFile(i),
        unit: unitOf(copy, i, copy.kind),
      })),
      {
        budget: h.budget,
        work: keysOf(h.work),
        failingLaws: keysOf(h.failing),
        kills: (unit) => unit.kill === true,
        rerun: async (index) => {
          reruns.push(index)
          const copy = h.copies[index]
          return unitOf(copy, index, copy.rerun)
        },
      },
    )
    observe(`counted`, counted.units.map(dataOf))
    observe(`over budget`, counted.overBudget)
    observe(`missing`, counted.missing ?? null)
    observe(`reruns`, reruns)
    for (const state of walkReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) => {
    const seen = seenOf(trace)
    return (
      threw(COUNTED, trace) ??
      differs(`counted`, COUNTED, seen(`counted`), expected.counted) ??
      differs(
        `over budget`,
        COUNTED,
        seen(`over budget`),
        expected.overBudget,
      ) ??
      differs(`missing`, COUNTED, seen(`missing`), expected.missing) ??
      differs(`reruns`, COUNTED, seen(`reruns`), expected.reruns) ??
      pass
    )
  },
  calibrations: [
    {
      // The kill read before the budget: the second copy counted as a kill.
      name: `a kill past the budget counts`,
      history: { constructed: `a kill past the budget` },
      law: COUNTED,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `counted`
            ? {
                ...row,
                value: [
                  walkModel(h).counted[0],
                  unitOf(h.copies[1], 1, `kills`),
                ],
              }
            : row,
        ),
    },
    {
      // A walk that goes on past the backstop.
      name: `the backstop does not end the walk`,
      history: { constructed: `the backstop ends the walk` },
      law: COUNTED,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `counted`
            ? {
                ...row,
                value: [
                  ...walkModel(h).counted,
                  unitOf(h.copies[1], 1, `kills`),
                ],
              }
            : row,
        ),
    },
    {
      // The backstop's copy kept at its place, but no longer cut.
      name: `a backstop that is no longer cut`,
      history: { constructed: `the backstop ends the walk` },
      law: COUNTED,
      corrupt: (trace, h) =>
        trace.map((row) =>
          row.checkpoint === `counted`
            ? {
                ...row,
                value: walkModel(h).counted.map((unit) =>
                  dataOf({ ...unit, timedOut: undefined }),
                ),
              }
            : row,
        ),
    },
  ],
})
