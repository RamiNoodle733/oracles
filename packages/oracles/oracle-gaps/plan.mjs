/**
 * The gap check's run decisions, as pure functions: which test files run,
 * the limits of a mutant's copies, and which of a copy's results count. The
 * check (check.mjs) runs Vitest and stores units; every choice of what to
 * run or what a result means is made here, where a fast oracle of this
 * repository owns it.
 *
 * A key is a test's `<file> > <name>`; a row is the capture's record of one
 * test in one run (capture-setup.mjs); a unit is one run of one file.
 */

const fileOf = (key) => key.split(` > `)[0]

// A copy may make a hundred times its file's most calls, and at least this
// many (G6).
const CALL_FLOOR = 100_000
// A mutant's work budget is at least this many site evaluations (G1).
const WORK_FLOOR = CALL_FLOOR

/**
 * The source files a run judges: the `--source` files, or, with none, every
 * file an `owns` entry names (`entryFiles`), each once, sorted by name.
 */
export const judgedSources = (given, entryFiles) =>
  given ?? [...new Set(entryFiles)].sort()

/**
 * The oracle files that own code in `sources`, from an ownership snapshot
 * (owners.mjs `snapshot`): the owners of each of their units and of each
 * whole file, listing and reaching owners alike.
 */
export function sourceOwnersOf(snapshot, sources) {
  const judged = new Set(sources)
  return new Set(
    snapshot.sources
      .filter(([source]) => judged.has(source))
      .flatMap(([, units, whole]) => [
        ...whole,
        ...units.flatMap((unit) => unit.owners),
      ]),
  )
}

/**
 * The owners the first pass runs (`firstPassFiles`). With `--only` (or
 * `--gaps-of`), the owners of the selected mutants (`mutantOwners`, an
 * authored mutant's too), the documented selection contract. Otherwise, with
 * `--source`, the owners of those files' code (`sourceOwners`), though the
 * code has no mutant, and of the selected mutants; with neither, every oracle
 * file (`oracleFiles`). Decisions by Kyle Mathews, 2026-12-15.
 */
export function firstPassOwners({
  oracleFiles,
  sourced,
  only,
  sourceOwners,
  mutantOwners,
}) {
  if (only) return new Set(mutantOwners)
  if (sourced) return new Set([...sourceOwners, ...mutantOwners])
  return new Set(oracleFiles)
}

/**
 * The test files of the first unmutated pass, sorted by name: the oracle
 * files among `owners` (`firstPassOwners`), and the ordinary test files only
 * with `--ordinary`. An oracle file that owns none of that code cannot judge
 * it (decision by Kyle Mathews, 2026-12-15: "the whole point of having owners
 * is that we skip non-owning oracles"), and an ordinary test never judges a
 * mutant.
 */
export function firstPassFiles({ testFiles, oracleFiles, owners, ordinary }) {
  return testFiles
    .filter((file) => (oracleFiles.has(file) ? owners.has(file) : ordinary))
    .sort()
}

/**
 * The files that run again after the first pass, in its order: every oracle
 * file but one that failed outside its tests (it cannot judge), and an
 * ordinary file only with `--ordinary` and only when it passed ("Block per
 * law", 2026-11-18).
 */
export function judgingFiles({ files, oracleFiles, failed, broken, ordinary }) {
  return files.filter(
    (file) =>
      !broken.has(file) &&
      (oracleFiles.has(file) || (ordinary && !failed.has(file))),
  )
}

/** A copy's call budget from its file's most calls in one unmutated test (G6). */
export const callBudget = (mostCalls = 0) =>
  Math.max(CALL_FLOOR, 100 * mostCalls)

/**
 * A copy's wall-clock backstop, in ms: `--hang-limit` plus 300 times its
 * file's unmutated seconds, 10 s for a file never measured (M 2026-11-23,
 * C 2026-11-30). It only ever makes a gap.
 */
export const backstopMs = (hangLimit, seconds = 10) =>
  hangLimit + 300_000 * seconds

/**
 * A mutant's work budget over its owner files: ten times the sum of each
 * file's most calls in one unmutated test, and at least WORK_FLOOR (G1,
 * option A).
 */
export const workBudget = (mostCalls) =>
  Math.max(
    WORK_FLOOR,
    10 * mostCalls.reduce((sum, calls) => sum + (calls ?? 0), 0),
  )

/**
 * Each file's most calls in one test, over the unmutated passes' rows; a
 * file's background row (its code at load) is no test.
 */
export function mostCallsOf(passes) {
  const most = new Map()
  for (const rows of passes)
    for (const [key, row] of rows)
      if (!row.background)
        most.set(
          fileOf(key),
          Math.max(most.get(fileOf(key)) ?? 0, row.calls ?? 0),
        )
  return most
}

/**
 * Each file's mutants that changed a value in its unmutated runs, at load or
 * in a test (the rows' `infected` numbers).
 */
export function valueChangesOf(passes) {
  const changes = new Map()
  for (const rows of passes)
    for (const [key, row] of rows) {
      const file = fileOf(key)
      if (!changes.has(file)) changes.set(file, new Set())
      for (const number of row.infected ?? []) changes.get(file).add(number)
    }
  return changes
}

/**
 * Whether a mutant runs exactly as the unmutated code does in all its owner
 * files, so their unmutated units are its own: each owner file has an
 * unmutated unit and changed no value of the mutant there, and no
 * nondeterministic test reaches it.
 */
export const changesNothing = (
  number,
  { oracleTargets, oracleKeys },
  { unmutated, valueChanges, nondeterministic },
) =>
  oracleTargets.every(
    (file) => unmutated.has(file) && !valueChanges.get(file)?.has(number),
  ) && oracleKeys.every((key) => !nondeterministic.has(key))

/**
 * A copy cut by a clock: the backstop, its mutant's limit (L15), or Vitest's
 * own test limit. It is
 * never charged, and it ends the mutant's copies (deterministic cuts, the
 * outcome rule, 2026-11-14).
 */
export const cutByTime = (unit) =>
  unit.cause === `backstop` ||
  unit.cause === `out of time` ||
  (unit.tests ?? []).some(
    (test) => test.state === `failed` && /Test timed out/.test(test.message),
  )

/**
 * A copy's work: the calls of its tests that `work` (the baseline's
 * count-only tests) holds and that read no clock. A copy cut by time ends the
 * walk before its work counts.
 */
const workOf = (unit, work) =>
  (unit.rows ?? []).reduce(
    (sum, [key, row]) =>
      sum + (work.has(key) && !row.clocked ? (row.calls ?? 0) : 0),
    0,
  )

/**
 * A spin judges only by a count the clock cannot move (M 2026-11-16; v21.1
 * R19a): its built-in verdicts stay only when each is from an unclocked test
 * that `work` holds. Otherwise the copy keeps none, and names no test.
 */
export const countOnly = (unit, work) =>
  unit.cause === `spin` &&
  !unit.builtIn?.every((v) => !v.clocked && work.has(v.key))
    ? { ...unit, builtIn: undefined }
    : unit

/**
 * A count or state cut that a failing law caused (C 2026-11-23, "Count-cut
 * label precedence"): the mutant is blocked by that law.
 */
export const lawCut = (unit, failingLaws) =>
  Boolean(unit.timedOut) && failingLaws.has(unit.spunBy)

/**
 * The copies of one mutant that count, in its owner files' order: each copy
 * up to and including the first that kills, that a failing law cut, or that
 * the clock cut. The copies' work adds up, and the copy whose work passes
 * `budget` counts as a work-budget cut instead, naming its counted tests
 * (G1). A copy that a batch skipped is run again by `rerun(index)`; a copy
 * with no unit, or one its rerun skipped again, ends the walk with its index
 * in `missing`.
 */
export async function countedCopies(
  copies,
  { budget, work, failingLaws, kills, rerun },
) {
  const units = []
  let total = 0
  for (const [index, copy] of copies.entries()) {
    const found = copy.unit?.skipped ? await rerun(index) : copy.unit
    if (found === undefined || found.skipped)
      return { units, overBudget: false, missing: index }
    const unit = countOnly(found, work)
    if (lawCut(unit, failingLaws) || cutByTime(unit)) {
      units.push(unit)
      break
    }
    total += workOf(unit, work)
    if (total > budget) {
      units.push({
        file: copy.file,
        timedOut: true,
        seconds: 0,
        cause: `work budget`,
        builtIn: (unit.rows ?? [])
          .filter(
            ([key, row]) =>
              work.has(key) && !row.clocked && (row.calls ?? 0) > 0,
          )
          .map(([key, row]) => ({
            test: key.split(` > `).slice(1).join(` > `),
            route: row.route,
          })),
      })
      return { units, overBudget: true }
    }
    units.push(unit)
    if (kills(unit)) break
  }
  return { units, overBudget: false }
}

// A unit of a generated source's campaign that runs its generated histories
// (oracle-property.ts): `fixed seed N: generated` or `random seed: generated`.
const GENERATED = /(?:^| > )(?:fixed seed \d+|random seed): generated$/

/** Whether a test key names a generated unit, not a named history (L16). */
export const isGenerated = (key) => GENERATED.test(key)

// A property's calibration, which judges its oracle and kills no mutant, and
// its determinism unit, which runs a history twice (oracle-property.ts).
const CALIBRATION = /(?:^| > )calibration: /
const DETERMINISM = /(?:^| > )determinism: /

// The time of a mutant's first chunk of tests, in ms (L3, 2026-12-17).
export const FIRST_CHUNK_MS = 1_000

/**
 * A test time's coarse step, in ms: under 100 ms it is 0, and a longer time
 * is the largest of 100, 200, 400, ... that it reaches, so noise in a fast
 * test's time orders nothing (decision by Kyle Mathews, 2026-12-17).
 */
export const stepOf = (ms) => {
  if (!(ms >= 100)) return 0
  let step = 100
  while (step * 2 <= ms) step *= 2
  return step
}

/**
 * The tests of one owner file that a mutant's copies run, as a sequence of
 * chunks, one copy each (L3 and the order, decisions by Kyle Mathews,
 * 2026-12-17): named histories, then generated units, then determinism
 * units, each fastest first by its time's coarse step (`stepOf`), ties in
 * file order; calibrations never run. `tests` are the file's tests in file order, each with its
 * key and its unmutated time (`ms`); `reaching` the keys of the tests that
 * reached the mutant's site; `background` whether the file's own load did.
 * Null runs the whole file.
 */
export function judgeSequence({ tests, reaching, background }) {
  if (background) return null
  const reached = new Set(reaching)
  const indexed = tests
    .map((test, index) => ({ key: test.key, ms: stepOf(test.ms), index }))
    .filter((test) => reached.has(test.key))
  const byTime = (x, y) => x.ms - y.ms || x.index - y.index
  const chunks = []
  // The time of every chunk so far: a later chunk runs at least as long.
  let before = 0
  // A calibration never judges; a determinism unit judges last (decision by
  // Kyle Mathews, 2026-12-17, after the evidence run). A key is of one kind,
  // the first that its name matches.
  const kindOf = (key) =>
    CALIBRATION.test(key)
      ? `calibration`
      : DETERMINISM.test(key)
        ? `determinism`
        : isGenerated(key)
          ? `generated`
          : `named`
  for (const group of [`named`, `generated`, `determinism`].map((kind) =>
    indexed.filter((test) => kindOf(test.key) === kind),
  )) {
    let chunk = []
    let time = 0
    for (const test of group.sort(byTime)) {
      chunk.push(test)
      time += test.ms
      if (time >= Math.max(FIRST_CHUNK_MS, before)) {
        chunks.push(chunk)
        before += time
        chunk = []
        time = 0
      }
    }
    if (chunk.length > 0) {
      chunks.push(chunk)
      before += time
    }
  }
  // Vitest runs a file's selected tests in file order.
  return chunks.map((chunk) =>
    chunk.sort((x, y) => x.index - y.index).map((test) => test.key),
  )
}

// A mutant's limit, in ms of its copies' run time (L15, decided by Kyle
// Mathews, 2026-12-15 and 2026-12-17).
export const MUTANT_LIMIT_MS = 10_000

/** What is left of a mutant's limit once its copies spent `spentMs`. */
export const leftOf = (spentMs, limitMs = MUTANT_LIMIT_MS) =>
  Math.max(0, limitMs - spentMs)

/** A copy's limit: the smaller of its backstop and what is left. */
export const copyLimitMs = (backstop, leftMs) => Math.min(backstop, leftMs)

/**
 * Whether a stored copy is reused under what is left of its mutant's limit
 * (`reuse`), or runs again (`rerun`): a copy cut by time is the cut it was
 * only when no more is left than its limit; any other copy is reused when
 * its time fits what is left. A skipped copy runs again.
 */
export const storedFits = (unit, leftMs) => {
  if (unit.skipped) return `rerun`
  const ms = spentBy(unit)
  if (cutByTime(unit)) return leftMs <= ms ? `reuse` : `rerun`
  return ms <= leftMs ? `reuse` : `rerun`
}

/**
 * The run time a copy spends of its mutant's limit, in ms: its run time, for
 * a cut copy the limit it was cut at (its `seconds`), and none for a skipped
 * copy.
 */
export const spentBy = (unit) =>
  unit.skipped ? 0 : Math.round((unit.seconds ?? 0) * 1000)
