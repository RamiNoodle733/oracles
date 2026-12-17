// The parallel CI jobs that split the slow test suites a pull request runs.
//
// Each partition splits one suite's tests between jobs. A shard is either a
// pattern over the test names or `rest`, the selected tests that no other
// shard of its partition takes. The check lists the suite's tests with
// `vitest list` and fails unless every selected test is in exactly one
// shard, no other test is in any shard, and every test that a shard names
// exists. So the jobs together
// run exactly the tests that one job ran before: a test in no shard would
// leave its law out of CI, and a test in two would run twice. A new test
// lands in the `rest` shard, so the jobs' balance can drift, but no test is
// left out.
//
//   node scripts/pr-shards.mjs check                       checks every
//                                                          partition
//   node scripts/pr-shards.mjs pattern <partition> <shard> prints the
//                                                          shard's `-t`
//                                                          pattern
//
// A pattern matches a test's full name, its suite's name and its own,
// joined as Vitest 4 joins them (a space) or as Vitest 5 does (` > `). A
// space followed by `> ` is no separator: otherwise a negative lookahead
// after it would pass on the `> ` of a Vitest 5 name and select every test.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packedShards } from './ci-packed-shards.mjs'

// The constructed histories of the edits of each kind of daemon input
// (gap-report-oracle.property.test.mjs).
const daemonInputUnits = [
  'an edit to a file in the package that keeps its size and modification time',
  'an edit to a file outside the package that a test reads',
  'an edit to a file under node_modules that a test reads',
  'an edit to an environment variable that a test reads',
  "an edit to a file the config's plugin reads when the config resolves",
  "an edit to a file the config's plugin reads when it transforms a test",
  'an edit to a directory listing that a test reads',
  'an edit to a directory a test reads through opendir',
  'an edit to a file a test reads through a stream',
  "an edit to the tsconfig that Vite's own plugin reads",
  'an edit to a directory the config lists when it loads',
  "a hand edit of a file the config's plugin writes",
  // A file the test's child process wrote (own writes of the process tree).
  'a test that reads a file its child process wrote, rechecked through the daemon',
  'an edit to a file the test stats for its size, by statSync',
  'an edit to a file the test stats for its size, by fs/promises stat',
  'an edit to a file the test stats for its size, by the callback stat',
  'an edit to a file a test appends to, then reads',
  'an edit to a file a test appends to with flag a, then reads',
  'an edit to a file a test requires as JSON',
  'an edit to a file that a test child process reads',
  'a test that writes to the console, rechecked through the daemon',
  'an edit to a file a test reads inside a worker thread',
  'an edit to the package.json main that a test requires',
  'an edit to the package.json type that a test requires',
]
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)
const anyOf = (names) => `(?:${names.map(escape).join(`|`)})`
const rest = Symbol(`rest`)
// A partition's shards as packed from CI's measured durations
// (scripts/pack-shards-from-ci.mjs writes ci-packed-shards.mjs).
// The constructed histories that this branch adds, which no CI run has
// measured yet. `pack` (scripts/pack-shards-from-ci.mjs) places a test only
// once `fetch` has its duration, so until the next measured run these are
// dealt out over each packed partition's shards in turn, each under the
// partition's prefix. Once a run measures them, `pack` places them, and this
// list is emptied.
const unmeasuredHistories = [
  'an edit to a file in the package that keeps its size and modification time',
  'an edit to a file outside the package that a test reads',
  'an edit to a file under node_modules that a test reads',
  'an edit to an environment variable that a test reads',
  "an edit to a file the config's plugin reads when the config resolves",
  "an edit to a file the config's plugin reads when it transforms a test",
  'an edit to a directory listing that a test reads',
  'an edit to a directory a test reads through opendir',
  'an edit to a file a test reads through a stream',
  "an edit to the tsconfig that Vite's own plugin reads",
  'an edit to a directory the config lists when it loads',
  "a hand edit of a file the config's plugin writes",
  'a test that reads a file its child process wrote, rechecked through the daemon',
  'an edit to a file the test stats for its size, by statSync',
  'an edit to a file the test stats for its size, by fs/promises stat',
  'an edit to a file the test stats for its size, by the callback stat',
  'an edit to a file a test appends to, then reads',
  'an edit to a file a test appends to with flag a, then reads',
  'an edit to a file a test requires as JSON',
  'an edit to a file that a test child process reads',
  'a test that writes to the console, rechecked through the daemon',
  'an edit to a file a test reads inside a worker thread',
  'an edit to the package.json main that a test requires',
  'an edit to the package.json type that a test requires',
  'an edit to a gate that a test reads, during a check through the daemon',
  'an edit to a file a test reads inside a worker started by a worker',
  'an edit to a file a test tries to create exclusively, then reads',
  'an edit to a file a test opens for update, then reads',
  'an edit to a file that a child process reads when its own log fails',
  'an edit to a file a test reads through a link and dot-dot',
  'an edit to a file a test reads in a worker with strict mode',
  "an unchanged check through the daemon while a config's plugin writes, stats and removes a scratch file",
  'a check through the daemon of a config whose plugin object is frozen',
  'an unchanged check through the daemon while a test made the files it reads: a file its child process makes after the test checks for it',
  'an unchanged check through the daemon while a test made the files it reads: a copy its child process reads, in a directory it removes',
  'an unchanged check through the daemon while a test made the files it reads: a directory it lists before it writes a file into it',
  'an unchanged check through the daemon while a test made the files it reads: a directory its child process makes, checks for, and removes',
  'repeated cold runs through an edit sequence',
  'daemon and store-backed cold checks interleave on one store',
  'a check through the daemon whose analysis outlasts the bound',
  'a check through the daemon whose analysis is stuck past the bound',
  'a recheck after every file was written again with its own text',
  'a gate a test judges by its modification time, edited to a text of the same size',
  'a partial run that names its mutants by their keys',
  'a partial run that names each mutant in an --only of its own',
  'a run of the gaps of an earlier run (--gaps-of)',
  'a recheck after a comment-only edit of every source and oracle file',
  "a flaky test's later part spins past the call budget",
  'a daemon check that audits its reuse',
  'a daemon check whose reuse audit finds stale stored runs',
  'a file-level hook that fails beside another owner',
  'an all-skipped file whose failing hook does not run',
  'a file-level hook that fails beside a failing law in another owner',
  "a file-level hook that fails beside its own file's failing law",
  'a declaration fault: directoryEntry',
  'a run with no --source',
  'a run with --no-mutants',
  'a baseline runs an oracle file that owns only mutant-free code',
  'a run with --no-mutants beside a failing law',
  'a run with --no-mutants and --only',
]
const unmeasuredPrefix = {
  'oracle-gaps-determinism': 'constructed history: ',
}
const packed = (partition) => {
  const entries = Object.entries(packedShards[partition])
  const dealt = entries.map(() => [])
  unmeasuredHistories.forEach((name, index) =>
    dealt[index % entries.length].push(
      (unmeasuredPrefix[partition] ?? '') + name,
    ),
  )
  return Object.fromEntries(
    entries.map(([shard, names], index) => [
      shard,
      anyOf([...names, ...dealt[index]]),
    ]),
  )
}

// The self-oracle's test names, split by the start of the name after its
// kind (`determinism: fixed history: `, `fixed history: `, `calibration: `):
// each list holds the starts of one shard's names, measured in CI.
const detFixedA = [
  'P',
  'U',
  'a U',
  'a b',
  'a cal',
  'a campaign r',
  'a campaign wh',
  'a campaign wi',
  'a cl',
  'a co',
  'a d',
  'a f',
  'a g',
  'a l',
  'a m',
  'a p',
  'a r',
  'a s',
  'a u',
  'a v',
  'an E',
  'an a',
  'an e',
  'an observed a',
]
const detFixedB = [
  'an observed c',
  'an observed d',
  'an observed e',
  'an observed f',
  'an observed m',
  'an observed o',
  'an observed p',
  'an observed s',
  'an observed t',
  'an or',
  'an ow',
  'an u',
  'b',
  'c',
  'd',
  'e',
  'f',
  'h',
  'i',
  'o',
  'p',
  'rea',
  'reg',
  'review a',
  'review c',
  'review d',
  'review e',
  'review f',
  'review o',
  'review s',
  'round10 opaque c',
]
const detFixedC = [
  'round10 opaque r',
  'round11',
  'round2 a',
  'round2 b',
  'round2 c',
  'round2 d',
  'round2 f',
  'round2 g',
  'round2 i',
  'round2 r',
  'round2 s',
  'round2 u',
  'round2 v',
  'round2 w',
  'round3 d',
  'round3 e',
  'round3 f',
  'round3 i',
  'round3 n',
  'round3 o',
  'round3 p',
  'round3 r',
  'round4',
  'round5',
  'round7',
  'round8',
  'round9',
  's',
  'th',
  'ti',
  'tw',
  'u',
]
const fixedA = [
  'P',
  'U',
  'a U',
  'a b',
  'a cal',
  'a campaign r',
  'a campaign wh',
  'a campaign wi',
  'a cl',
  'a co',
  'a d',
  'a f',
  'a g',
  'a l',
  'a m',
  'a p',
  'a r',
  'a s',
  'a u',
  'a v',
  'an E',
  'an a',
  'an e',
  'an observed a',
  'an observed c',
  'an observed d',
  'an observed e',
  'an observed f',
  'an observed m',
  'an observed o',
  'an observed p',
  'an observed s',
  'an observed t',
  'an or',
  'an ow',
  'an u',
  'b',
]
const fixedB = [
  'c',
  'd',
  'e',
  'f',
  'h',
  'i',
  'o',
  'p',
  're',
  'round1',
  'round2',
  'round3',
  'round4',
  'round5',
  'round7',
  'round8',
  'round9',
  's',
  't',
  'u',
]
const calibration1 = [
  'reject a',
  'reject callback b',
  'reject callback e',
  'reject callback r',
  'reject callback s',
  'reject ch',
  'reject duplicate a',
  'reject duplicate b',
  'reject duplicate e',
  'reject duplicate re',
]
const calibration2 = [
  'reject duplicate ru',
  'reject duplicate s',
  'reject duplicate u',
  'reject e',
  'reject l',
  'reject m',
  'reject omit a',
  'reject omit b',
  'reject omit e',
  'reject omit re',
  'reject omit ru',
  'reject omit s',
]
const calibration3 = [
  'reject omit u',
  'reject r',
  'reject s',
  'reject timeout b',
  'reject timeout c',
  'reject timeout e',
  'reject timeout i',
  'reject timeout r',
]
const calibration4 = [
  'reject timeout s',
  'reject too f',
  'reject too m',
  'reject u',
  'reject w',
]
/** Names of a kind whose rest starts with one of `starts`. */
const startsWith = (kind, starts) =>
  `${escape(kind)}(?:${starts.map(escape).join(`|`)}).*`

/**
 * The partitions, with their shards balanced by the costs measured in one
 * local run on an 18-core Mac under other agents' load, at 908b1f9
 * (2026-11-12). CI took about 1.0 times the local time for the framework
 * self-oracle and 1.7 to 2.5 times for the end-to-end oracle.
 */
export const partitions = {
  // The oracleProperty self-oracle: 843 tests, 2,258 s in all, measured in
  // CI on main at e2af13a (run 43266105332), where its three shards took
  // 4:12, 16:12, and 18:09. One file whose tests run in sequence, so a
  // shard's time is the sum of its tests. Eight shards of 195 to 330 s:
  // the fixed histories' determinism units in three, the constructed
  // histories' determinism units, the fixed histories and the calibrations
  // in three, and the rest (the seeded units, 312 s, and any new kind).
  'oracle-framework': {
    args: [`--config`, `vitest.oracle-framework.config.mjs`],
    suite: `self-oracle.framework`,
    select: ``,
    // Packed to about 9 minutes a job (register M, 2026-11-17, "Pack CI jobs
    // to about 9 min"), from CI runs 44198893231 (59b5c449), 44279328397
    // (deb5997f) and 44283777367 (cf2bca81). Two determinism shards together
    // ran 8m37s and 9m42s, so each runs alone. The first half of the
    // random-seed campaign units runs alone too (beside a determinism shard
    // it ran 7m59s and 9m42s, run 44297247671), and the last calibrations
    // run beside the second half, in the rest. The campaign
    // units run one fixed base and one drawn from the run's seed (#122).
    shards: {
      1: startsWith(`determinism: fixed history: `, detFixedA),
      2: startsWith(`determinism: fixed history: `, detFixedB),
      3: startsWith(`determinism: fixed history: `, detFixedC),
      4: `determinism: constructed history: .*`,
      5: `(?:${startsWith(`fixed history: `, fixedA)}|${startsWith(`calibration: `, calibration1)})`,
      6: `(?:${startsWith(`fixed history: `, fixedB)}|${startsWith(`calibration: `, calibration2)})`,
      7: `fixed seed 1: .*`,
      // The first half of the random-seed campaign units: its bases vary from
      // run to run, and beside a determinism shard it ran 7m59s and 9m42s.
      8: `random seed: (?:[a-q]|r(?!ound[3-9])).*`,
      // The rest: the second half of the random-seed campaign units (3m59s),
      // the last calibrations (3m19s), and any new kind.
      9: rest,
    },
  },
  // The gap report's static oracle, the slowest of the fast gap suites and
  // a file whose units run one after another: 171 units, 136 s on the gap
  // CLI's runtime branch, against 98 s on main at 09f5b9d, in one local run
  // under other agents' load. CI took 4.5 to 5 times its local time in
  // #39's run, since each history runs the CLI. The first shard takes the
  // two generated units and the calibrations, 66 s; the second the rest,
  // 70 s. The classify, probe-form, and mutant-validity oracles run whole
  // in a third job (`.github/workflows/pr.yml`).
  'oracle-gaps-static': {
    args: [`--config`, `oracle-gaps/vitest.config.mjs`, `gap-report-static`],
    suite: `oracle-gaps.report-static`,
    select: ``,
    shards: {
      // 288 s of measured weight (CI run 45385441692).
      1: anyOf([
        `calibration: a refusal exits 1, as a crash does`,
        `calibration: a refusal names another cause`,
        `calibration: a refusal prints a stack trace, as a crash does`,
        `calibration: an owned mutant is reported uncovered`,
        `calibration: a listed mutant is reported as reached only`,
        `calibration: one of a mutant's owners is omitted from both ownership views`,
        `determinism: constructed history: an owns that is not a literal in a chai assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a node-assert-namespace assertion refuses nothing`,
        `determinism: constructed history: bad arguments: badMutantJson`,
        `determinism: constructed history: bad arguments: directorySource`,
        `determinism: constructed history: bad arguments: mutantLacksField`,
        `determinism: constructed history: bad arguments: outsideSource`,
        `determinism: constructed history: bad arguments: pool`,
        `determinism: constructed history: no owns entry refuses the run`,
        `determinism: constructed history: owns read from both declarations`,
        `determinism: generated 0`,
        `fixed seed 20261105: a bad entry in a run with no owner names the bad entry`,
        `fixed seed 20261105: a derived class calling super after ||`,
        `fixed seed 20261105: a source through a link to the package`,
        `fixed seed 20261105: an owns that is not a literal in a assert assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a expect assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a expect-computed assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a node-assert-default assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a node-assert-namespace assertion refuses nothing`,
        `fixed seed 20261105: bad arguments: count`,
        `fixed seed 20261105: bad arguments: directorySource`,
        `fixed seed 20261105: generated`,
        `fixed seed 20261105: module data owned by readers and by name`,
        `fixed seed 20261105: owns read from oracleProperty`,
        `random seed: a derived class calling super after &&`,
        `random seed: a derived class calling super in an arrow`,
        `random seed: an owns that is not a literal in a assert assertion refuses nothing`,
        `random seed: an owns that is not a literal in a chai assertion refuses nothing`,
        `random seed: an owns that is not a literal in a expect-aliased assertion refuses nothing`,
        `random seed: an owns that is not a literal in a expect-computed assertion refuses nothing`,
        `random seed: an owns that is not a literal in a expect-not assertion refuses nothing`,
        `random seed: an owns that is not a literal in a expect-soft assertion refuses nothing`,
        `random seed: an owns that is not a literal in a node-assert-default assertion refuses nothing`,
        `random seed: bad arguments: directorySource`,
        `random seed: bad arguments: missingMutants`,
        `random seed: bad arguments: missingPackage`,
        `random seed: bad arguments: mutantLacksField`,
        `random seed: bad arguments: noPackage`,
        `random seed: owns read from oracleProperty`,
      ]),
      // 288 s of measured weight (CI run 45385441692).
      2: anyOf([
        `calibration: a derived class's super call is made conditional`,
        `calibration: a key drops its statement`,
        `calibration: a rune is moved from its place`,
        `calibration: an edit moves a key`,
        `calibration: production code is marked as probe code`,
        `calibration: the instrumented derived class differs with no mutant active`,
        `determinism: constructed history: a declaration fault: badEntry`,
        `determinism: constructed history: a source through a link to the package`,
        `determinism: constructed history: a whole-file owner`,
        `determinism: constructed history: an owns that is not a literal in a expect assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a expect-not assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a expect-soft assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a node-assert-default assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a node-assert-named assertion refuses nothing`,
        `determinism: constructed history: bad arguments: count`,
        `determinism: constructed history: bad arguments: missingMutants`,
        `determinism: constructed history: bad arguments: missingPackage`,
        `determinism: constructed history: bad arguments: noValue`,
        `determinism: constructed history: every static state`,
        `determinism: constructed history: owns read from oracleProperty`,
        `fixed seed 20261105: a declaration fault: badEntry`,
        `fixed seed 20261105: a derived class calling super after &&`,
        `fixed seed 20261105: a whole-file owner`,
        `fixed seed 20261105: an owns that is not a literal in a expect-not assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a node-assert-named assertion refuses nothing`,
        `fixed seed 20261105: bad arguments: directoryConfig`,
        `fixed seed 20261105: bad arguments: missingConfig`,
        `fixed seed 20261105: bad arguments: missingMutants`,
        `fixed seed 20261105: bad arguments: missingPackage`,
        `fixed seed 20261105: bad arguments: noPackage`,
        `fixed seed 20261105: bad arguments: noValue`,
        `fixed seed 20261105: bad arguments: outsideSource`,
        `fixed seed 20261105: bad arguments: pool`,
        `fixed seed 20261105: bad arguments: repeatedMutantIds`,
        `fixed seed 20261105: bad arguments: unknownDiffBase`,
        `fixed seed 20261105: bad arguments: gapsOfNoMutants`,
        `fixed seed 20261105: bad arguments: seed`,
        `fixed seed 20261105: owns read from both declarations`,
        `random seed: an owns that is not a literal in a expect-type-of assertion refuses nothing`,
        `random seed: bad arguments: absentSource`,
        `random seed: bad arguments: count`,
        `random seed: bad arguments: directoryConfig`,
        `random seed: bad arguments: pool`,
        `random seed: bad arguments: unknown`,
        `random seed: generated`,
        `random seed: module data named by an entry leaves its methods to their callers`,
      ]),
      // 288 s of measured weight (CI run 45385441692).
      3: anyOf([
        `calibration: a mutant is dropped`,
        `calibration: a refusal ends without its done line`,
        `calibration: a refusal gives no fix`,
        `calibration: a --gaps-of run with no --source judges its check's files`,
        `calibration: --no-mutants with --only refuses`,
        `calibration: with no --source the analysis gives no judged files`,
        `calibration: with no --source the analysis judges an unowned file`,
        `calibration: a crash that names the cause passes as a refusal`,
        `calibration: with no --source the analysis judges nothing`,
        `calibration: --no-mutants is not read`,
        `calibration: a refusal's fix offers a way around it`,
        `determinism: constructed history: a bad entry in a run with no owner names the bad entry`,
        `determinism: constructed history: a derived class calling super after &&`,
        `determinism: constructed history: an owns that is not a literal in a assert assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a expect-aliased assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a expect-argument assertion refuses nothing`,
        `determinism: constructed history: an owns that is not a literal in a expect-computed assertion refuses nothing`,
        `determinism: constructed history: bad arguments: absentSource`,
        `determinism: constructed history: bad arguments: missingConfig`,
        `determinism: constructed history: bad arguments: repeatedMutantIds`,
        `determinism: constructed history: bad arguments: unknownDiffBase`,
        `determinism: constructed history: bad arguments: gapsOfNoMutants`,
        `determinism: constructed history: bad arguments: unknown`,
        `determinism: constructed history: module data owned by readers and by name`,
        `determinism: generated 1`,
        `determinism: generated 2`,
        `fixed seed 20261105: a plain-parameter derived class`,
        `fixed seed 20261105: an owns that is not a literal in a chai assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a expect-aliased assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a expect-argument assertion refuses nothing`,
        `fixed seed 20261105: an owns that is not a literal in a expect-soft assertion refuses nothing`,
        `fixed seed 20261105: bad arguments: absentSource`,
        `fixed seed 20261105: bad arguments: badMutantJson`,
        `fixed seed 20261105: bad arguments: mutantLacksField`,
        `fixed seed 20261105: bad arguments: unknown`,
        `fixed seed 20261105: every static state`,
        `fixed seed 20261105: no owns entry refuses the run`,
        `fixed seed 20261105: unnamed exports owned through an import`,
        `random seed: a bad entry in a run with no owner names the bad entry`,
        `random seed: a declaration fault: badEntry`,
        `random seed: a plain-parameter derived class`,
        `random seed: a source through a link to the package`,
        `random seed: an owns that is not a literal in a expect assertion refuses nothing`,
        `random seed: an owns that is not a literal in a expect-argument assertion refuses nothing`,
        `random seed: an owns that is not a literal in a node-assert-named assertion refuses nothing`,
        `random seed: an owns that is not a literal in a node-assert-namespace assertion refuses nothing`,
        `random seed: bad arguments: badMutantJson`,
        `random seed: bad arguments: envPrefix`,
        `random seed: bad arguments: missingConfig`,
        `random seed: bad arguments: noValue`,
        `random seed: bad arguments: outsideSource`,
        `random seed: bad arguments: repeatedMutantIds`,
        `random seed: bad arguments: unknownDiffBase`,
        `random seed: bad arguments: gapsOfNoMutants`,
        `random seed: every static state`,
        `random seed: owns read from both declarations`,
        `fixed seed 20261105: module data named by an entry leaves its methods to their callers`,
        `fixed seed 20261105: a derived class calling super in an arrow`,
        `fixed seed 20261105: a source in another letter case`,
        `fixed seed 20261105: a declaration fault: missingSource`,
        `fixed seed 20261105: a declaration fault: directoryEntry`,
        `fixed seed 20261105: a declaration fault: nonLiteral`,
        `fixed seed 20261105: a declaration fault: outsideSource`,
        `fixed seed 20261105: no oracle file refuses the run`,
        `fixed seed 20261105: bad arguments: envPrefix`,
        `fixed seed 20261105: a literal owns in an assertion makes no oracle file`,
        `fixed seed 20261105: an owns that is not a literal in a expect-type-of assertion refuses nothing`,
        `random seed: a whole-file owner`,
        `random seed: module data owned by readers and by name`,
        `random seed: unnamed exports owned through an import`,
        `random seed: a derived class calling super after ||`,
        `random seed: a source in another letter case`,
        `random seed: a declaration fault: missingSource`,
        `random seed: a declaration fault: directoryEntry`,
        `random seed: a declaration fault: nonLiteral`,
        `random seed: a declaration fault: outsideSource`,
        `random seed: no oracle file refuses the run`,
        `random seed: no owns entry refuses the run`,
        `random seed: bad arguments: seed`,
        `random seed: a literal owns in an assertion makes no oracle file`,
        `determinism: constructed history: module data named by an entry leaves its methods to their callers`,
        `determinism: constructed history: unnamed exports owned through an import`,
        `determinism: constructed history: a plain-parameter derived class`,
        `determinism: constructed history: a derived class calling super in an arrow`,
        `determinism: constructed history: a derived class calling super after ||`,
        `determinism: constructed history: a source in another letter case`,
        `determinism: constructed history: a declaration fault: missingSource`,
        `determinism: constructed history: a declaration fault: directoryEntry`,
        `determinism: constructed history: a declaration fault: nonLiteral`,
        `determinism: constructed history: a declaration fault: outsideSource`,
        `determinism: constructed history: no oracle file refuses the run`,
        `determinism: constructed history: bad arguments: noPackage`,
        `determinism: constructed history: bad arguments: envPrefix`,
        `determinism: constructed history: bad arguments: seed`,
        `determinism: constructed history: bad arguments: directoryConfig`,
        `determinism: constructed history: a literal owns in an assertion makes no oracle file`,
        `determinism: constructed history: an owns that is not a literal in a expect-type-of assertion refuses nothing`,
      ]),
    },
  },
  // The gap report's TypeScript oracle (gap-report-typecheck-oracle.property.test.mjs):
  // each history runs the CLI on a small package, about 2 to 5 s a history, in
  // one job of its own. One shard, so every test runs in the job.
  'oracle-gaps-typecheck': {
    args: [`--config`, `oracle-gaps/vitest.config.mjs`, `gap-report-typecheck`],
    suite: `oracle-gaps.report-typecheck`,
    select: ``,
    shards: {
      1: rest,
    },
  },
  // The end-to-end gap oracle's fixed-seed units, which a pull request runs
  // (`-t "fixed seed"`), in jobs packed longest-first from the durations
  // CI measured (the job runs with the verbose reporter, so its log prints
  // each test's time), against the maintainer's decision "Pack CI jobs to
  // about 9 min" (2026-11-17; P12: never over 10).
  'oracle-gaps-fixed-seed': {
    args: [`--config`, `oracle-gaps/vitest.config.mjs`, `gap-report-oracle`],
    suite: `oracle-gaps.report`,
    select: `fixed seed 20261105: `,
    // The tests that one job selected before: the shards together must
    // select exactly these.
    previously: `fixed seed`,
    // Every name is checked against the listed tests (partitionErrors).
    exactNames: true,
    // Packed from the durations CI measured (scripts/ci-durations.json),
    // by scripts/pack-shards-from-ci.mjs.
    shards: packed('oracle-gaps-fixed-seed'),
  },
  // The end-to-end gap oracle's random units, which every pull request runs
  // (maintainer decision CI-1; v21.2 P4, R26): each run draws a fresh
  // campaign seed, and a failing unit prints its replay line and its
  // history. The shards are packed longest-first from the durations CI
  // measured (scripts/pack-shards-from-ci.mjs, scripts/ci-durations.json), so
  // each job is predicted under the maintainer's decision "Pack CI jobs to
  // about 9 min" (2026-11-17; P12: never over 10). A unit's cost follows its
  // seed, so each unit takes its longest time across the runs. CI's random
  // units do not shrink (GAP_E2E_SHRINKS=0, gap-e2e-weekly.yml).
  'oracle-gaps-random': {
    args: [`--config`, `oracle-gaps/vitest.config.mjs`, `gap-report-oracle`],
    suite: `oracle-gaps.report`,
    select: `random seed: `,
    // Every name is checked against the listed tests (partitionErrors).
    exactNames: true,
    // Packed from the durations CI measured (scripts/ci-durations.json),
    // by scripts/pack-shards-from-ci.mjs.
    shards: packed('oracle-gaps-random'),
  },
  // The end-to-end gap oracle's determinism units, which every pull request
  // runs, in blocking jobs (the maintainer's decision "#90 job stays
  // blocking", 2026-11-16; v21.2 R55 (a)). Each unit runs one history twice
  // and compares the two traces: results and fixed lines, not the heartbeats,
  // which are progress (maintainer decision, 2026-11-14; v21.2 R52). The
  // witness module's edit sequence runs as two halves (#106). The shards are
  // packed longest-first from the durations CI measured
  // (scripts/pack-shards-from-ci.mjs, scripts/ci-durations.json), against the
  // decision "Pack CI jobs to about 9 min" (2026-11-17; P12: never over 10).
  'oracle-gaps-determinism': {
    args: [`--config`, `oracle-gaps/vitest.config.mjs`, `gap-report-oracle`],
    suite: `oracle-gaps.report`,
    select: `determinism: `,
    // Every name is checked against the listed tests (partitionErrors).
    exactNames: true,
    // Packed from the durations CI measured (scripts/ci-durations.json),
    // by scripts/pack-shards-from-ci.mjs.
    shards: packed('oracle-gaps-determinism'),
  },
  'oracle-gaps-static-windows': {
    args: [`--config`, `oracle-gaps/vitest.config.mjs`, `gap-report-static`],
    suite: `oracle-gaps.report-static`,
    select: ``,
    // Windows runs on its own partition: the same tests, in six shards,
    // because each Linux shard takes 3 to 6 times as long on windows-latest.
    shards: {
      // Packed to about 9 minutes a job (register M, 2026-11-17, "Pack CI
      // jobs to about 9 min"): the six shards took 1m32s to 3m00s each at
      // #122's 59b5c449, so they run as two.
      1: anyOf([
        ...[
          "calibration: a derived class's super call is made conditional",
          'calibration: a refusal names another cause',
          'calibration: production code is marked as probe code',
          'determinism: constructed history: a declaration fault: outsideSource',
          'determinism: constructed history: a source in another letter case',
          'determinism: constructed history: an owns that is not a literal in a expect-aliased assertion refuses nothing',
          'determinism: constructed history: an owns that is not a literal in a node-assert-default assertion refuses nothing',
          'determinism: constructed history: bad arguments: directoryConfig',
          'determinism: constructed history: bad arguments: mutantLacksField',
          'determinism: constructed history: bad arguments: repeatedMutantIds',
          'determinism: constructed history: bad arguments: unknownDiffBase',
          'determinism: constructed history: bad arguments: gapsOfNoMutants',
          'determinism: constructed history: no oracle file refuses the run',
          'determinism: generated 1',
          'fixed seed 20261105: a declaration fault: outsideSource',
          'fixed seed 20261105: a source in another letter case',
          'fixed seed 20261105: an owns that is not a literal in a expect-aliased assertion refuses nothing',
          'fixed seed 20261105: an owns that is not a literal in a node-assert-default assertion refuses nothing',
          'fixed seed 20261105: bad arguments: directoryConfig',
          'fixed seed 20261105: bad arguments: mutantLacksField',
          'fixed seed 20261105: bad arguments: repeatedMutantIds',
          'fixed seed 20261105: bad arguments: unknownDiffBase',
          'fixed seed 20261105: bad arguments: gapsOfNoMutants',
          'fixed seed 20261105: module data owned by readers and by name',
          'random seed: a bad entry in a run with no owner names the bad entry',
          'random seed: a derived class calling super after ||',
          'random seed: a whole-file owner',
          'random seed: an owns that is not a literal in a expect-computed assertion refuses nothing',
          'random seed: an owns that is not a literal in a node-assert-namespace assertion refuses nothing',
          'random seed: bad arguments: envPrefix',
          'random seed: bad arguments: unknown',
          'random seed: no owns entry refuses the run',
        ],
        ...[
          'calibration: a key drops its statement',
          'calibration: a refusal prints a stack trace, as a crash does',
          'calibration: the instrumented derived class differs with no mutant active',
          'determinism: constructed history: a derived class calling super after &&',
          'determinism: constructed history: a source through a link to the package',
          'determinism: constructed history: an owns that is not a literal in a expect-argument assertion refuses nothing',
          'determinism: constructed history: an owns that is not a literal in a node-assert-named assertion refuses nothing',
          'determinism: constructed history: bad arguments: directorySource',
          'determinism: constructed history: bad arguments: noPackage',
          'determinism: constructed history: bad arguments: seed',
          'determinism: constructed history: no owns entry refuses the run',
          'determinism: generated 2',
          'fixed seed 20261105: a derived class calling super after &&',
          'fixed seed 20261105: a source through a link to the package',
          'fixed seed 20261105: an owns that is not a literal in a expect-argument assertion refuses nothing',
          'fixed seed 20261105: an owns that is not a literal in a node-assert-named assertion refuses nothing',
          'fixed seed 20261105: bad arguments: directorySource',
          'fixed seed 20261105: bad arguments: noPackage',
          'fixed seed 20261105: bad arguments: seed',
          'fixed seed 20261105: no oracle file refuses the run',
          'random seed: a declaration fault: badEntry',
          'random seed: a derived class calling super in an arrow',
          'random seed: an owns that is not a literal in a assert assertion refuses nothing',
          'random seed: an owns that is not a literal in a expect-not assertion refuses nothing',
          'random seed: bad arguments: absentSource',
          'random seed: bad arguments: missingConfig',
          'random seed: bad arguments: noValue',
          'random seed: every static state',
          'random seed: owns read from both declarations',
        ],
        ...[
          'calibration: a mutant is dropped',
          "calibration: a refusal's fix offers a way around it",
          'determinism: constructed history: a bad entry in a run with no owner names the bad entry',
          'determinism: constructed history: a derived class calling super after ||',
          'determinism: constructed history: a whole-file owner',
          'determinism: constructed history: an owns that is not a literal in a expect-computed assertion refuses nothing',
          'determinism: constructed history: an owns that is not a literal in a node-assert-namespace assertion refuses nothing',
          'determinism: constructed history: bad arguments: envPrefix',
          'determinism: constructed history: bad arguments: unknown',
          'determinism: constructed history: owns read from both declarations',
          'fixed seed 20261105: a bad entry in a run with no owner names the bad entry',
          'fixed seed 20261105: a derived class calling super after ||',
          'fixed seed 20261105: a whole-file owner',
          'fixed seed 20261105: an owns that is not a literal in a expect-computed assertion refuses nothing',
          'fixed seed 20261105: an owns that is not a literal in a node-assert-namespace assertion refuses nothing',
          'fixed seed 20261105: bad arguments: envPrefix',
          'fixed seed 20261105: bad arguments: unknown',
          'fixed seed 20261105: no owns entry refuses the run',
          'random seed: a declaration fault: missingSource',
          'random seed: a declaration fault: directoryEntry',
          'random seed: a literal owns in an assertion makes no oracle file',
          'random seed: an owns that is not a literal in a chai assertion refuses nothing',
          'random seed: an owns that is not a literal in a expect-soft assertion refuses nothing',
          'random seed: bad arguments: badMutantJson',
          'random seed: bad arguments: missingMutants',
          'random seed: bad arguments: outsideSource',
          'random seed: generated',
          'random seed: owns read from oracleProperty',
        ],
      ]),
      2: anyOf([
        ...[
          'calibration: a refusal ends without its done line',
          'calibration: a rune is moved from its place',
          'determinism: constructed history: a declaration fault: badEntry',
          'determinism: constructed history: a derived class calling super in an arrow',
          'determinism: constructed history: an owns that is not a literal in a assert assertion refuses nothing',
          'determinism: constructed history: an owns that is not a literal in a expect-not assertion refuses nothing',
          'determinism: constructed history: bad arguments: absentSource',
          'determinism: constructed history: bad arguments: missingConfig',
          'determinism: constructed history: bad arguments: noValue',
          'determinism: constructed history: every static state',
          'determinism: constructed history: owns read from oracleProperty',
          'fixed seed 20261105: a declaration fault: badEntry',
          'fixed seed 20261105: a derived class calling super in an arrow',
          'fixed seed 20261105: an owns that is not a literal in a assert assertion refuses nothing',
          'fixed seed 20261105: an owns that is not a literal in a expect-not assertion refuses nothing',
          'fixed seed 20261105: bad arguments: absentSource',
          'fixed seed 20261105: bad arguments: missingConfig',
          'fixed seed 20261105: bad arguments: noValue',
          'fixed seed 20261105: every static state',
          'fixed seed 20261105: owns read from both declarations',
          'random seed: a declaration fault: nonLiteral',
          'random seed: a plain-parameter derived class',
          'random seed: an owns that is not a literal in a expect assertion refuses nothing',
          'random seed: an owns that is not a literal in a expect-type-of assertion refuses nothing',
          'random seed: bad arguments: count',
          'random seed: bad arguments: missingPackage',
          'random seed: bad arguments: pool',
          'random seed: module data named by an entry leaves its methods to their callers',
          'random seed: unnamed exports owned through an import',
        ],
        ...[
          'calibration: a refusal exits 1, as a crash does',
          'calibration: an edit moves a key',
          'determinism: constructed history: a declaration fault: missingSource',
          'determinism: constructed history: a declaration fault: directoryEntry',
          'determinism: constructed history: a literal owns in an assertion makes no oracle file',
          'determinism: constructed history: an owns that is not a literal in a chai assertion refuses nothing',
          'determinism: constructed history: an owns that is not a literal in a expect-soft assertion refuses nothing',
          'determinism: constructed history: bad arguments: badMutantJson',
          'determinism: constructed history: bad arguments: missingMutants',
          'determinism: constructed history: bad arguments: outsideSource',
          'determinism: constructed history: module data named by an entry leaves its methods to their callers',
          'determinism: constructed history: unnamed exports owned through an import',
          'fixed seed 20261105: a declaration fault: missingSource',
          'fixed seed 20261105: a declaration fault: directoryEntry',
          'fixed seed 20261105: a literal owns in an assertion makes no oracle file',
          'fixed seed 20261105: an owns that is not a literal in a chai assertion refuses nothing',
          'fixed seed 20261105: an owns that is not a literal in a expect-soft assertion refuses nothing',
          'fixed seed 20261105: bad arguments: badMutantJson',
          'fixed seed 20261105: bad arguments: missingMutants',
          'fixed seed 20261105: bad arguments: outsideSource',
          'fixed seed 20261105: generated',
          'fixed seed 20261105: owns read from oracleProperty',
          'random seed: a declaration fault: outsideSource',
          'random seed: a source in another letter case',
          'random seed: an owns that is not a literal in a expect-aliased assertion refuses nothing',
          'random seed: an owns that is not a literal in a node-assert-default assertion refuses nothing',
          'random seed: bad arguments: directoryConfig',
          'random seed: bad arguments: mutantLacksField',
          'random seed: bad arguments: repeatedMutantIds',
          'random seed: bad arguments: unknownDiffBase',
          'random seed: bad arguments: gapsOfNoMutants',
          'random seed: module data owned by readers and by name',
        ],
        ...[
          'calibration: a refusal gives no fix',
          "calibration: a --gaps-of run with no --source judges its check's files",
          'calibration: --no-mutants with --only refuses',
          'calibration: with no --source the analysis gives no judged files',
          'calibration: with no --source the analysis judges an unowned file',
          'calibration: a crash that names the cause passes as a refusal',
          'calibration: with no --source the analysis judges nothing',
          'calibration: --no-mutants is not read',
          'calibration: an owned mutant is reported uncovered',
          'calibration: a listed mutant is reported as reached only',
          "calibration: one of a mutant's owners is omitted from both ownership views",
          'determinism: constructed history: a declaration fault: nonLiteral',
          'determinism: constructed history: a plain-parameter derived class',
          'determinism: constructed history: an owns that is not a literal in a expect assertion refuses nothing',
          'determinism: constructed history: an owns that is not a literal in a expect-type-of assertion refuses nothing',
          'determinism: constructed history: bad arguments: count',
          'determinism: constructed history: bad arguments: missingPackage',
          'determinism: constructed history: bad arguments: pool',
          'determinism: constructed history: module data owned by readers and by name',
          'determinism: generated 0',
          'fixed seed 20261105: a declaration fault: nonLiteral',
          'fixed seed 20261105: a plain-parameter derived class',
          'fixed seed 20261105: an owns that is not a literal in a expect assertion refuses nothing',
          'fixed seed 20261105: an owns that is not a literal in a expect-type-of assertion refuses nothing',
          'fixed seed 20261105: bad arguments: count',
          'fixed seed 20261105: bad arguments: missingPackage',
          'fixed seed 20261105: bad arguments: pool',
          'fixed seed 20261105: module data named by an entry leaves its methods to their callers',
          'fixed seed 20261105: unnamed exports owned through an import',
          'random seed: a derived class calling super after &&',
          'random seed: a source through a link to the package',
          'random seed: an owns that is not a literal in a expect-argument assertion refuses nothing',
          'random seed: an owns that is not a literal in a node-assert-named assertion refuses nothing',
          'random seed: bad arguments: directorySource',
          'random seed: bad arguments: noPackage',
          'random seed: bad arguments: seed',
          'random seed: no oracle file refuses the run',
        ],
      ]),
    },
  },
  'oracle-gaps-fixed-seed-windows': {
    args: [`--config`, `oracle-gaps/vitest.config.mjs`, `gap-report-oracle`],
    suite: `oracle-gaps.report`,
    select: `fixed seed 20261105: `,
    previously: `fixed seed`,
    // Every name is checked against the listed tests (partitionErrors).
    exactNames: true,
    // Windows runs on its own partition, in eleven shards packed from the
    // durations CI measured on Windows (scripts/ci-durations.json, read by
    // scripts/pack-shards-from-ci.mjs). Each shard's pattern stays short:
    // cmd.exe limits the command line.
    shards: packed('oracle-gaps-fixed-seed-windows'),
  },
}

/** A shard's pattern over the name that follows the suite's. */
function bodyOf(partition, shard) {
  const own = partition.shards[shard]
  if (own !== rest) return `${escape(partition.select)}(?:${own})`
  // A rest shard takes what no other shard takes.
  const others = Object.values(partition.shards).filter((body) => body !== rest)
  return `(?!${escape(partition.select)}(?:${others.join(`|`)})$)${escape(partition.select)}.*`
}

/** The `-t` pattern that selects exactly a shard's tests. */
export function patternOf(name, shard) {
  const partition = partitions[name]
  if (partition?.shards[shard] === undefined)
    throw new Error(
      `no shard ${JSON.stringify(shard)} of ${JSON.stringify(name)}; the partitions are ${Object.entries(
        partitions,
      )
        .map(
          ([key, { shards }]) => `${key} (${Object.keys(shards).join(`, `)})`,
        )
        .join(`, `)}`,
    )
  return `^${escape(partition.suite)}(?: > | (?!> ))(?:${bodyOf(partition, shard)})$`
}

/**
 * A partition's errors against the tests that `vitest list` reports: a
 * selected test in no shard or in several, another test in a shard, a test
 * that the old single job selected and the shards do not (or the reverse),
 * and a named test or exception that no longer exists.
 */
export function partitionErrors(name, listed) {
  const partition = partitions[name]
  const errors = []
  const prefix = `${partition.suite} > `
  const patterns = Object.keys(partition.shards).map((shard) => ({
    shard,
    pattern: new RegExp(patternOf(name, shard)),
  }))
  for (const full of listed) {
    // `vitest list` joins the names with ` > `; Vitest 4's `-t` reads them
    // joined with a space, so a pattern must select the test both ways.
    const joined = [full, full.replace(/ > /, ` `)]
    // A shard that selects either join owns the test, and it must select
    // both: in each Vitest version, exactly one shard runs the test.
    const owners = patterns.filter(({ pattern }) =>
      joined.some((text) => pattern.test(text)),
    )
    const whole =
      owners.length === 1 &&
      joined.every((text) => owners[0].pattern.test(text))
    const own = full.startsWith(prefix) ? full.slice(prefix.length) : undefined
    const selected = own !== undefined && own.startsWith(partition.select)
    if (selected && !whole)
      errors.push(
        `${JSON.stringify(full)} is in ${owners.length === 0 ? `no shard` : owners.length === 1 ? `shard ${owners[0].shard} under only one of Vitest's name joins` : `shards ${owners.map(({ shard }) => shard).join(`, `)}`}`,
      )
    if (!selected && owners.length > 0)
      errors.push(`${JSON.stringify(full)} is not selected, but is in a shard`)
    if (
      partition.previously !== undefined &&
      selected !== new RegExp(partition.previously).test(full)
    )
      errors.push(
        `${JSON.stringify(full)} is ${selected ? `` : `not `}selected, but -t ${JSON.stringify(partition.previously)} ${selected ? `did not select` : `selected`} it`,
      )
  }
  const names = new Set(listed)
  for (const exception of partition.exceptions ?? [])
    if (!names.has(`${prefix}${exception}`))
      errors.push(`exception ${JSON.stringify(exception)} names no test`)
  for (const [shard, body] of Object.entries(partition.shards))
    if (
      body !== rest &&
      !listed.some((full) => new RegExp(patternOf(name, shard)).test(full))
    )
      errors.push(`shard ${shard} selects no test`)
  // Every name a shard lists must be a listed test: a name that matches no test
  // is a dead entry (a shard that selects one real test still passes the check above).
  const own = (full) =>
    full.startsWith(prefix) ? full.slice(prefix.length) : undefined
  for (const [shard, body] of Object.entries(partition.shards)) {
    if (body === rest || !partition.exactNames) continue
    // A shard's body is `(?:name|name|…)`, every name escaped.
    const names = body
      .slice(3, -1)
      .split(/(?<!\\)\|/)
      .map((alt) => alt.replace(/\\(.)/g, '$1'))
    for (const entry of names) {
      const exists = listed.some(
        (full) => own(full) === partition.select + entry,
      )
      if (!exists)
        errors.push(`shard ${shard} names no test: ${JSON.stringify(entry)}`)
    }
  }
  return errors
}

// Vitest writes the listing to a file, so no package manager's own stdout line
// (pnpm prints "Scope: ..." in some workspaces) can reach the JSON.
function listed({ args }) {
  const dir = mkdtempSync(join(tmpdir(), `pr-shards-`))
  try {
    const file = join(dir, `list.json`)
    const run = spawnSync(
      `pnpm`,
      [`exec`, `vitest`, `list`, `--json=${file}`, ...args],
      {
        cwd: join(dirname(fileURLToPath(import.meta.url)), `..`),
        encoding: `utf8`,
        maxBuffer: 64 * 1024 * 1024,
      },
    )
    if (run.status !== 0)
      throw new Error(`vitest list failed:\n${run.stderr}${run.stdout}`)
    return JSON.parse(readFileSync(file, `utf8`)).map((test) => test.name)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The workflow's errors against the partitions. Each job that runs a
 * partition's shard (`pr-shards.mjs pattern <partition> "$SHARD"`) must list
 * every shard of it in its matrix: a missing shard would leave its tests out
 * of CI with no error. The matrix may hold more entries, such as a job that
 * runs other suites (test-oracle-gaps-fast), and an entry that is no shard
 * fails when its job asks for the pattern. A job name that counts its jobs
 * (`${{ matrix.shard }}/<n>`) must give the matrix's length.
 */
export function workflowErrors(text) {
  // A Windows checkout ends the workflow's lines with CRLF.
  const workflow = text.replaceAll(`\r\n`, `\n`)
  const errors = []
  for (const job of workflow.split(/\n(?= {2}[\w-]+:\n)/)) {
    const id = job.match(/^ {2}([\w-]+):$/m)?.[1]
    // A flow list, on the key's line or wrapped onto the next lines.
    const matrix =
      job
        .match(/^ +shard:\s*\[([^\]]*)\]/m)?.[1]
        .split(/[\s,]+/)
        .filter((entry) => entry !== ``) ?? []
    const counted = job.match(/\$\{\{ matrix\.shard \}\}\/(\d+)\)/)?.[1]
    if (counted !== undefined && counted !== String(matrix.length))
      errors.push(
        `${id}: its name counts ${counted} jobs, and its matrix has ${matrix.length}`,
      )
    const used = job.matchAll(/pr-shards\.mjs pattern (\S+) "\$SHARD"/g)
    for (const name of new Set([...used].map((match) => match[1]))) {
      const shards = Object.keys(partitions[name]?.shards ?? {})
      if (shards.length === 0) errors.push(`${id}: ${name} is no partition`)
      const missing = shards.filter((shard) => !matrix.includes(shard))
      if (missing.length > 0)
        errors.push(
          `${id}: its matrix does not run shards ${missing.join(`, `)} of ${name}`,
        )
    }
  }
  return errors
}

// The workflows whose jobs run the shards: the PR workflow, and the weekly
// workflow of the end-to-end gap oracle, whose mutant runs are too slow for a
// pull request (#420).
const workflowFiles = [`pr.yml`, `gap-e2e-weekly.yml`].map((name) => ({
  name,
  path: join(
    dirname(fileURLToPath(import.meta.url)),
    `../../../.github/workflows`,
    name,
  ),
}))

/**
 * The partitions that no job of the workflows runs: a partition that no job
 * asks for (`pr-shards.mjs pattern <partition> ...`) leaves its tests out of
 * CI with no error.
 */
export function unrunPartitions(texts) {
  const used = new Set(
    texts.flatMap((text) =>
      [...text.matchAll(/pr-shards\.mjs pattern (\S+) /g)].map(
        (match) => match[1],
      ),
    ),
  )
  return Object.keys(partitions).filter((name) => !used.has(name))
}

const main = process.argv[1] === fileURLToPath(import.meta.url)
const [command, ...operands] = main ? process.argv.slice(2) : []
if (command === `pattern`)
  process.stdout.write(`${patternOf(operands[0], operands[1])}\n`)
else if (command === `check`) {
  const errors = Object.keys(partitions).flatMap((name) =>
    partitionErrors(name, listed(partitions[name])).map(
      (error) => `${name}: ${error}`,
    ),
  )
  if (errors.length > 0) {
    process.stderr.write(
      `The CI shards do not partition the tests:\n${errors.map((error) => `- ${error}`).join(`\n`)}\nEdit packages/oracles/scripts/pr-shards.mjs so each selected test is in exactly one shard.\n`,
    )
    process.exit(1)
  }
  const texts = workflowFiles.map((file) => ({
    ...file,
    text: readFileSync(file.path, `utf8`),
  }))
  const unrun = [
    ...texts.flatMap(({ name, text }) =>
      workflowErrors(text).map((error) => `${name}: ${error}`),
    ),
    ...unrunPartitions(texts.map(({ text }) => text)).map(
      (name) => `no job runs the partition ${name}`,
    ),
  ]
  if (unrun.length > 0) {
    process.stderr.write(
      `The CI jobs do not run every shard:\n${unrun.map((error) => `- ${error}`).join(`\n`)}\nEdit the job's matrix and name in .github/workflows/ to the partition's shards.\n`,
    )
    process.exit(1)
  }
  process.stdout.write(
    `${Object.keys(partitions).length} partitions split their tests exactly, and ${workflowFiles.map(({ name }) => name).join(` and `)} run every shard\n`,
  )
} else if (command !== undefined) {
  process.stderr.write(
    `usage: pr-shards.mjs check | pattern <partition> <shard>\n`,
  )
  process.exit(2)
}
