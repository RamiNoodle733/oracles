// The check report: the gaps an oracle's author must answer.
//
// The report is evidence, not a fix. A surviving mutant or an unreached
// branch does not say which model rule to add; it says the oracle cannot see
// some difference in production. Each gap has one directive message (decision
// 10 of the v20 design grammar: messages leave no outs). The message names
// the run's data, and it never offers an equivalence, an approval, or a
// question. The author then states the law the gap reveals and re-plans the
// oracle around it, and runs the check again.
//
// Two renderings. The full report (`renderReport`, written to summary.md)
// lists every gap with its key, owners, and data. The stdout summary
// (`renderStdout`) prints the totals, one legend line per class present (its
// directive, with placeholders), and every gap once, one line each, grouped
// by function, with owners printed once per function as package-relative
// paths. Uncovered warnings are counted per function. A gap is identified by an
// anchor that survives unrelated edits and reformatting: the source file, the
// function (`name`, or `Class.method`), the operator, and the tokens of the
// innermost statement or declaration that holds the site, joined by single
// spaces and kept in full, with `~n` for the nth repeat of one anchor in a
// function. An authored mutant's key is its source and id (`source#authored:id`).
import {
  baselineLines,
  blockedLines,
  change,
  codeSpan,
  commandLine,
  escapeControls,
  gapLine,
  kindOf,
  replayPattern,
  streamLine,
  verdictLine,
} from './stream.mjs'
import { posix, relativeWithin } from './paths.mjs'
import { MUTANT_LIMIT_MS } from './plan.mjs'

/** Outcomes that are gaps. Only a law verdict on a reproducible route kills. */
export const gapOutcomes = new Set([
  `survived`,
  `crashed`,
  `unreached`,
  `random-only-kill`,
  `agreement-only-kill`,
  `unregistered-kill`,
  `framework-error`,
  `timeout`,
  `setup-error`,
  `does-not-apply`,
  `blocked`,
])

/** An authored mutant's key: its source and its id. */
export const authoredKey = (source, id) => `${source}#authored:${id}`

/**
 * Numbers each operator mutant's key over the list it is given: a repeat of
 * one anchor in one function gets `~n`. Call it on the whole mutant list,
 * before any selection, so a key does not depend on what a run selects.
 */
export function assignKeys(mutants) {
  const seen = new Map()
  for (const mutant of mutants) {
    const base = `${mutant.source}#${mutant.function ?? `<module>`}:${mutant.operator}:${mutant.anchor}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    mutant.key = count === 1 ? base : `${base}~${count}`
  }
}

/**
 * What a run with `--diff-base` judges: `judged` of the `all` mutants it
 * would judge without the option, the ones on lines changed since
 * `diffBase.rev` (the stream's note and summary.md say it alike).
 */
export const diffNote = (diffBase, judged, all) =>
  `--diff-base ${escapeControls(diffBase.rev)}: ${judged} of ${all} mutants are on changed lines; the others are not judged in this run`

/**
 * The mutants a run selects, keyed over the whole list first: keys are the
 * same in a partial run (`only`, a set of ids, or `sample`, a fixed-seed
 * count per source) and in a full one.
 */
export function keyAndSelect(mutants, { only, sample, sources }) {
  assignKeys(mutants)
  // A mutant is named by its id or by its key (`--only`, `--gaps-of`).
  const queue = mutants.filter(
    (m) => !only || only.has(m.id) || only.has(m.key),
  )
  if (sample === undefined) return queue
  // A fixed-seed shuffle, so a survey samples the same mutants every run.
  let seed = 20251102
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
  return sources.flatMap((source) => {
    const own = queue.filter((m) => m.source === source)
    for (let i = own.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1))
      ;[own[i], own[j]] = [own[j], own[i]]
    }
    return own.slice(0, sample)
  })
}

// The evidence tag a mutant may carry (schemata.mjs), and the sentence it adds.
const BOUNDARY = `boundary: -0`
const BOUNDARY_SENTENCE = `Add a boundary history with -0 and 0.`

// The name of the test a key names: its path after the file.
// A test's name prints on one line: a control character as its escape.
const testName = (key) =>
  key ? escapeControls(key.split(` > `).slice(1).join(` > `)) : `(background)`
const first = (names) =>
  names?.[0] === undefined ? `(none)` : escapeControls(names[0])
// A failing law or file a message names, by its key, on one line.
const lawNames = (keys) =>
  keys.map((key) => `\`${escapeControls(key)}\``).join(`, `)
// The error a crash threw, as one short line that fits a code span.
const errorText = (text = `(no message)`) =>
  text.replace(/`/g, `'`).split(`\n`)[0].slice(0, 120)

// Each gap kind's directive, from the run's data. The legend prints each one
// with placeholders (`legendOf`), and the messages print it with the data.
const directive = {
  unreached: (g) =>
    `Add an owner test that runs line ${g.line} and asserts on its result.`,
  'branch-never-taken': (g) =>
    `Add an owner history where the condition on line ${g.line} is ${g.wanted}, so the branch it guards runs.`,
  'not-infected': (g) =>
    `Add a history whose operands are equal, where \`${g.original}\` and \`${g.replacement}\` disagree. Operands seen: ${g.operands?.length ? g.operands.join(`; `) : `none recorded`}.`,
  // Infected, and no observation changed: a value nothing observed, or a
  // forced branch that computed the same result as the original (F22).
  'not-observed': (g) =>
    `Observe the value this code changes in ${g.infectedBy === undefined ? `the owner tests` : `\`${testName(g.infectedBy)}\``}, and assert on it. Where the mutated code computes the same result as the original, add a history where it computes something different.`,
  'not-distinguished': (g) => distinguishingDirective(g),
  'not-judged': (g) =>
    `Make a law in \`${testName(g.changedTests?.[0])}\` reject the changed value.`,
  // No observation changed, and a test did more work: a shortcut for speed,
  // which only a cost law sees (maintainer decision, 2026-11-12).
  'extra-work': ({ work }) =>
    `Declare \`work: { ratio: ${work.bound} }\` on the \`oracleProperty\` that registers \`${testName(work.test)}\`, so that its work bound rejects this mutant: there it changed no observation, and its work rose from ${work.before} to ${counted(work.after, `site evaluation`)}${work.ratio === undefined ? `` : ` (${work.ratio}× the unmodified run's)`}.`,
  indeterminate: (g) =>
    g.nondeterministicBy?.length
      ? `Make \`${g.nondeterministicBy.map(testName).join(`, `)}\` deterministic: control its clock and its random seed, so its failures judge this code.`
      : `Add an owner test that runs line ${g.line} and asserts on its result.`,
  'dead-code': (g) => `Remove the redundant code on line ${g.line}.`,
  'outside-annotation': (g) =>
    `Add an owner history that reaches line ${g.line} with ${g.input}, which the annotation excludes, so that it changes an asserted result, and assert on the result.`,
  'random-only-kill': (g) =>
    `Keep the counterexample that \`${first(g.by)}\` found in the random campaign as a fixed history.`,
  'agreement-only-kill': (g) =>
    `Assert on the value this path produces in \`${first(g.by)}\`.`,
  'unregistered-kill': (g) =>
    `Register the route of \`${first(g.by)}\` through the framework, so its failure counts as a kill.`,
  'framework-error': (g) =>
    `The framework check \`${first(g.by)}\` failed with \`${errorText(g.detail)}\`, and a calibration judges no behavior: state the oracle law that decides this input's outcome, and let it reject the change.`,
  crashed: (g) =>
    `Production threw \`${errorText(g.detail)}\` in \`${first(g.by)}\`; record the error as an observation in the driver, and state the law that decides this input's outcome.`,
  // A mutant its limit cut (L15, law D, decisions by Kyle Mathews,
  // 2026-12-15 and 2026-12-17): the oracle needs help to reach the site
  // sooner.
  timeout: (g) =>
    g.detail === `out of time`
      ? `Its copies ran for ${MUTANT_LIMIT_MS / 1000} s without a kill${g.cut ? `, after ${g.cut.ran} of ${g.cut.of} reaching tests; the next was \`${escapeControls(g.cut.next)}\`` : ``}. Give the property a named history that reaches this code sooner, change its generator so its histories reach it, or add a check that rejects this change.`
      : `Bound the run of the owner tests so that they end, and let a law reject a run that does not.`,
  'setup-error': () =>
    `Run an owner test that loads this module and asserts on its exports, so a failed load rejects the mutant.`,
  'does-not-apply': () =>
    `Update the \`find\` text of this authored mutant so that it occurs exactly once in the source.`,
  // Its owners' failing laws, by file and test names, and the owner files
  // that failed outside their tests: no passing owner test judges it.
  blocked: (g) =>
    `Make ${lawNames(g.blockedBy)} pass with no mutant active, then check again: this mutant waits for ${g.blockedBy.length === 1 ? `it` : `them`}.`,
}

// What a legend line says a class is, before its directive, where the
// class's name alone misleads (maintainer disposition G3, 2026-11-11): a
// crash is a gap, not a kill (the v20 freeze, P3 and C1).
const meanings = {
  crashed: `Production threw where no law judged it: a gap, not a kill. Its error is on the gap's Detail line in summary.md, and in its \`detail\` in results.json. `,
  // A builtin counts as one site, so a tight bound is a poor witness of its
  // cost (maintainer, 2026-11-12).
  'extra-work': `A call to a builtin counts as one site evaluation, whatever it costs (\`Object.defineProperty\`): where a shortcut's cost is in one, make that cost an observation of the driver, such as a count of those calls, and let a law judge it, in place of a very tight bound. `,
}

// The directive for an operator whose infection is not measured: the input
// that makes its value differ, built from the operator (classify.mjs).
function distinguishingDirective(g) {
  const line = g.line
  if (g.operator === `loop-false`)
    return `Add an owner history that enters the loop on line ${line}, so that forcing its condition to false changes an asserted result, and assert on the result.`
  if (g.operator === `value-undefined`)
    return `Add an owner history where the call on line ${line} returns a value that changes an asserted result when it is \`undefined\`, and assert on the result.`
  if (g.operator === `field-drop`)
    return `Add an owner history that reads the property dropped on line ${line}, so that its absence changes an asserted result, and assert on the result.`
  if (g.operator === `delete-call`)
    return `Add an owner history where the call on line ${line} changes an asserted result when it does not run, and assert on the result.`
  if (g.operator === `return-undefined`)
    return `Add an owner history that uses the value returned on line ${line}, so that \`undefined\` in its place changes an asserted result, and assert on the result.`
  if (g.operator === `optional-chain`)
    return `Add an owner history where the object read with \`?.\` on line ${line} is \`undefined\`, so that a plain read throws, and assert on the result.`
  if (g.original === `??`)
    return `Add an owner history where the left operand of \`??\` on line ${line} is truthy, so \`??\` and \`&&\` give different results, and assert on the result.`
  if (g.original === `&&` || g.original === `||`)
    return `Add an owner history where one operand of \`${g.original}\` on line ${line} is falsy and the other is truthy, so \`&&\` and \`||\` give different results, and assert on the result.`
  return `Add an owner history where the input that changes the value on line ${line} gives a different result, and assert on the result.`
}

/** The gap's message: its kind's directive, with the boundary sentence if any. */
export function messageOf(gap) {
  const text = directive[kindOf(gap)](gap)
  return gap.evidence === BOUNDARY && gap.outcome === `survived`
    ? `${text} ${BOUNDARY_SENTENCE}`
    : text
}

// The legend: each kind's directive with placeholders for its run data.
const placeholders = {
  line: `N`,
  wanted: `<outcome>`,
  original: `<operator>`,
  replacement: `<operator>`,
  operands: [`<a> and <b>`],
  infectedBy: `<file> > <test>`,
  changedTests: [`<file> > <test>`],
  nondeterministicBy: [`<file> > <test>`],
  by: [`<test>`],
  detail: `<error>`,
  operator: `<operator>`,
  input: `<input>`,
  blockedBy: [`<file>`],
  work: {
    bound: `<ratio>`,
    test: `<file> > <test>`,
    before: `<n>`,
    after: `<m>`,
    ratio: `<m/n>`,
  },
}
const legendOf = (kind) =>
  `${meanings[kind] ?? ``}${directive[kind]({ ...placeholders, outcome: kind })}`

// A count of things, as the report words it.
const counted = (n, thing) => `${n} ${thing}${n === 1 ? `` : `s`}`

/**
 * The baseline's lines that lead both reports (the v20 freeze's one loop:
 * test results and gaps together): each test file's result, a line for
 * each failing law of an oracle file, or the file when it failed outside
 * its tests (G13), and, when one failed, the provisional status with how
 * many mutants are blocked (the freeze's decision 2; Block per law).
 */
function baselineSection(results, baseline, config) {
  const blocking = blockedLines(baseline)
  const blocked = gapsOf(results).filter((r) => r.outcome === `blocked`).length
  return {
    lines: [
      ...baselineLines(baseline, config),
      verdictLine(baseline),
      ...blocking,
    ],
    provisional:
      blocking.length === 0
        ? undefined
        : `Provisional: ${counted(blocked, `mutant`)} ${blocked === 1 ? `is` : `are`} blocked by failing laws; the rest are judged.`,
  }
}

// What the author does about a law that rejects no mutant: one next step.
// The table credits each history's first rejecting law only: a check returns
// its first violation, so a later law on the same history is never judged.
// The count says which law rejected first, not which laws can reject.
const killsDirective = `Each count credits only the first law that rejected a history: a later law on the same history is not checked. To test a law with no count, add a history that varies the input the law judges, and run the check again.`

export function gapsOf(results) {
  return results.filter(
    (result) => !result.probeGuard && gapOutcomes.has(result.outcome),
  )
}

// Entries of a list, grouped by a key, in first-seen order.
function groupBy(list, keyOf) {
  const groups = new Map()
  for (const item of list) {
    const key = keyOf(item)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  return groups
}

// A group of gaps: the authored mutants, or one function, named with its
// source file, since two files can each have a function of one name.
const groupOf = (gap) =>
  gap.authored
    ? `authored mutants (${gap.source})`
    : `fn ${gap.function} (${gap.source})`

export function renderReport({
  results,
  run,
  excluded,
  baseline = [],
  config,
  typecheck,
  judgedOnly,
  platform = process.platform,
}) {
  const gaps = gapsOf(results)
  const guards = results.filter((r) => r.probeGuard)
  const uncovered = results.filter(
    (r) => !r.probeGuard && r.outcome === `uncovered`,
  )
  const killed = results.filter((r) => r.outcome === `killed` && !r.probeGuard)
  const crashed = results.filter(
    (r) => r.outcome === `crashed` && !r.probeGuard,
  )
  const lines = [
    `# Oracle check report`,
    ``,
    `Run ${run.id}. Inputs: ${run.inputs}.`,
    ``,
    `${results.length} mutants (${results.filter((r) => r.authored).length} authored). ` +
      `${killed.length} killed by a law on a reproducible route, ` +
      `${crashed.length} crashed production, ` +
      `**${gaps.length} gaps**.` +
      (uncovered.length > 0
        ? ` ${uncovered.length} mutants are in code no oracle property lists and no reachable property kills (warnings).`
        : ``) +
      (guards.length > 0
        ? ` ${guards.length} mutants of state-probe code (guards, helpers, and calls to them) are left out; reach agreement and the bundle check own them.`
        : ``),
    ``,
  ]
  if (judgedOnly) lines.push(`${judgedOnly}.`, ``)
  if (excluded.length > 0)
    lines.push(
      `Ordinary test files left out because they fail with no mutant active: ${excluded.join(`, `)}.`,
      ``,
    )
  // The baseline, before the gaps, in a fence that no backtick in it closes.
  const section = baselineSection(results, baseline, config)
  const longest = Math.max(
    0,
    ...section.lines.flatMap((line) =>
      (line.match(/`+/g) ?? []).map((run) => run.length),
    ),
  )
  const fence = `\``.repeat(Math.max(3, longest + 1))
  lines.push(
    `## Baseline`,
    ``,
    ...(section.provisional ? [section.provisional, ``] : []),
    `${fence}text`,
    ...section.lines,
    fence,
    ``,
  )
  if (typecheck?.notes?.length > 0) {
    lines.push(`## Typecheck notes`, ``)
    for (const item of typecheck.skipped ?? [])
      lines.push(
        `- Skipped ${codeSpan(item.config)}: ${escapeControls(item.reason)}`,
      )
    for (const file of typecheck.uncovered ?? [])
      lines.push(
        `- ${codeSpan(file)} is not included in ${codeSpan(typecheck.config)}; \`tsc\` will not typecheck it.`,
      )
    for (const diag of typecheck.diagnostics ?? [])
      lines.push(
        `- ${codeSpan(`${diag.file}:${diag.line}:${diag.column}`)} TS${diag.code}: ${escapeControls(diag.message)}`,
      )
    lines.push(``)
  }
  lines.push(
    `## How to use this report`,
    ``,
    `A gap is evidence that the oracle cannot see some difference in production. It does not say which model rule to add. For each gap:`,
    ``,
    `1. State the law it reveals: one that is missing, misstated, or not enforced. Several gaps often reveal one law.`,
    `2. Name the law's authority: a contract document and section, or a maintainer decision.`,
    `3. Re-plan the oracle around that law: its grammar or domain, model, observations, or comparison. Do not patch the line, except dead code, whose gap says to remove the code.`,
    `4. Run the check again.`,
    ``,
    `Rerun one mutant with \`--only <id>\`, or every gap of this report with \`--gaps-of <this report's directory>\`.`,
    ``,
    `## Gaps`,
    ``,
  )
  if (gaps.length === 0) lines.push(`None.`, ``)
  for (const [group, rows] of groupBy(gaps, groupOf)) {
    lines.push(`### ${group}`, ``)
    for (const gap of rows) {
      lines.push(
        `- **${kindOf(gap)}**, line ${gap.line}: ${change(gap)}`,
        `  - Key: ${codeSpan(gap.key)}; rerun: \`--only ${gap.id}\``,
        `  - ${messageOf(gap)}`,
      )
      // A mutant its limit cut: the command that runs its next test with no
      // mutant, so its author can time that test (decision by Kyle Mathews,
      // 2026-12-18). It runs from the package, as the baseline's replay does.
      if (gap.detail === `out of time` && gap.cut?.names)
        lines.push(
          `  - Time the next test with no mutant: ${codeSpan(
            commandLine(
              [
                `oracle-replay`,
                ...(config === undefined ? [] : [`--config`, config]),
                gap.cut.file,
                `-t`,
                escapeControls(replayPattern(gap.cut.names)),
              ],
              platform,
            ),
          )}`,
        )
      if (gap.oracleFiles?.length)
        lines.push(`  - Owners: ${gap.oracleFiles.join(`, `)}`)
      if (gap.changedTests?.length)
        lines.push(
          `  - Changed observations in: ${gap.changedTests
            .slice(0, 3)
            .map(testName)
            .join(`; `)}`,
        )
      if (gap.laws?.length)
        lines.push(`  - Laws that rejected it: ${gap.laws.join(`, `)}`)
      if (gap.detail) lines.push(`  - Detail: ${gap.detail.slice(0, 200)}`)
    }
    lines.push(``)
  }
  if (uncovered.length > 0) {
    lines.push(
      `## Uncovered (warnings)`,
      ``,
      `No oracle property lists this code, and no property that reaches it through a static call tree kills these mutants. This is uncovered design, not an enforcement gap. Decide whether to design its guarantees now; never narrow an \`owns\` list to remove a gap.`,
      ``,
    )
    for (const [group, rows] of groupBy(uncovered, groupOf)) {
      lines.push(
        `### ${group}: ${rows.length} ${rows.length === 1 ? `mutant` : `mutants`}`,
        ``,
      )
      for (const r of rows)
        lines.push(
          `- Uncovered: ${codeSpan(r.key)}`,
          ...(r.failedBy?.length
            ? [
                `  - Reached by failing laws (not kills): ${lawNames(r.failedBy)}`,
              ]
            : []),
          // A judged outcome, never `uncovered`: a mutant that no owner
          // reached has none.
          ...(r.detectedOutcome
            ? [`  - Reached outcome (not a kill): ${r.detectedOutcome}`]
            : []),
        )
      lines.push(``)
    }
  }
  const byLaw = new Map()
  for (const result of killed)
    for (const law of result.laws ?? [])
      byLaw.set(law, (byLaw.get(law) ?? 0) + 1)
  lines.push(
    `## First law to reject, by law`,
    ``,
    killsDirective,
    ``,
    `| Law | Mutants it rejected first |`,
    `|---|---|`,
    ...[...byLaw]
      .sort((a, b) => b[1] - a[1])
      .map(([law, count]) => `| ${law} | ${count} |`),
  )
  return lines.join(`\n`)
}

/**
 * The stdout summary: the totals, one legend line per class present, every
 * gap once under its function (owners printed once per function), the
 * uncovered warnings counted per function, and the paths of the full report
 * and the results.
 */
export function renderStdout({
  results,
  run,
  excluded,
  pkg,
  paths,
  baseline = [],
  config,
  typecheck,
}) {
  const gaps = gapsOf(results)
  const uncovered = results.filter(
    (r) => !r.probeGuard && r.outcome === `uncovered`,
  )
  const killed = results.filter((r) => r.outcome === `killed` && !r.probeGuard)
  const relative = (file) => relativeWithin(pkg, file) ?? file
  const section = baselineSection(results, baseline, config)
  // Every line is a line of the stream (stream.mjs): the totals, one
  // directive per gap class, each function's heading over its gap lines,
  // and notes; summary.md holds the report for reading.
  const lines = [
    ...section.lines,
    ...(section.provisional
      ? [
          streamLine(
            `note`,
            `provisional: ${section.provisional.replace(/^Provisional: /, ``)}`,
          ),
        ]
      : []),
    streamLine(
      `summary`,
      `${run.id}: ${results.length} mutants, ${killed.length} killed, ${gaps.length} gaps, ${uncovered.length} uncovered (warnings). ${run.inputs}.`,
    ),
  ]
  for (const kind of new Set(gaps.map(kindOf)))
    lines.push(streamLine(`legend`, `${kind}: ${legendOf(kind)}`))
  for (const [group, rows] of groupBy(gaps, groupOf)) {
    const owners = [
      ...new Set(rows.flatMap((g) => g.oracleFiles ?? []).map(relative)),
    ].sort()
    lines.push(
      streamLine(
        `function`,
        `${group}${owners.length > 0 ? ` (owners: ${owners.join(`, `)})` : ``}`,
      ),
    )
    for (const gap of rows) lines.push(gapLine(gap))
  }
  for (const [group, rows] of groupBy(uncovered, groupOf))
    lines.push(
      streamLine(
        `note`,
        `uncovered ${group}: ${rows.length} ${rows.length === 1 ? `mutant` : `mutants`}`,
      ),
    )
  if (excluded.length > 0)
    lines.push(
      streamLine(
        `note`,
        `left out, failing with no mutant active: ${excluded.join(`, `)}`,
      ),
    )
  for (const note of typecheck?.notes ?? []) lines.push(note)
  lines.push(
    streamLine(`note`, `results ${escapeControls(posix(paths.results))}`),
  )
  // The last line says the check ran to its end, how many gaps it found,
  // and where its full report is (G6, and the stream's done line): exit 0
  // means the run completed, not that it found none.
  lines.push(
    streamLine(
      `done`,
      `completed, ${counted(gaps.length, `gap`)}${section.provisional ? ` (provisional)` : ``}, report ${paths.report}`,
    ),
  )
  return lines.join(`\n`)
}
