/**
 * This oracle owns the CLI's background subcommands' decisions (watch.mjs):
 * which lines of a background run's log are worth acting on, what the watch
 * does next with them over its reads of the log, which arguments each
 * subcommand takes, and where the next watch resumes. It owns
 * `oracle-gaps/watch.mjs#scanLog`, `oracle-gaps/watch.mjs#decideWatchStep`,
 * `oracle-gaps/watch.mjs#planWatch`,
 * `oracle-gaps/watch.mjs#parseWatchArgs`, `oracle-gaps/watch.mjs#parseStopArgs`,
 * `oracle-gaps/watch.mjs#parseStartArgs`, and `oracle-gaps/watch.mjs#resumeLine`.
 *
 * ```ts
 * scanLog('<log>', 1) // → the actionable lines at or after line 1, each with its number, done, and the next line to read
 * scanLog('<log>', 4) // → nothing when the log holds 3 complete lines: the next line to read keeps its place
 * decideWatchStep({ found: [], alive: true, watched: 4242 }) // → wait
 * decideWatchStep({ found: [], alive: false, watched: 4242 }) // → exited: one last read before the exit stands
 * planWatch({ scan, wait, isAlive, pid, fromLine }) // → the first read that holds a line reports it; a read that holds none moves the next read on; a dead run gets one more read, then the exit
 * parseWatchArgs(['--log', 'x']) // → { log, pid, fromLine }, or a refusal that names the option
 * parseStopArgs(['--log', 'x']) // → { log }: the log names the run, or a refusal
 * resumeLine(3, '7') // → 3: a --from-line wins
 * resumeLine(undefined, 'x') // → 1: no cursor names no line, where '12' gives 12
 * ```
 *
 * The hook: a run's `done` line may be written after the watch's last read
 * saw the run's process gone — a watch that reports the exit on the death
 * alone misses the report the run finished with, and a cursor that moves
 * past a line the run has not ended skips the gap that line turns out to
 * hold.
 *
 * The mechanism has three parts. The log is the run's stderr, line for
 * line, its rows complete and a trailing one perhaps still being written.
 * The actionable lines are the ones an author acts on — a failing oracle of
 * the baseline, the baseline's decisive failing line, `blocked`, each
 * `gap`, and `done` — never the heartbeats (`config`, `note`, a passing
 * baseline line, `progress`, `busy`), and never a word that starts like a
 * kind (`doneness`). The cursor is the 1-based line the next watch starts
 * from, held in a file beside the log.
 *
 * The laws. Actionable lines: for every log and every 1-based starting
 * line, the scan returns exactly the complete actionable lines at or after
 * the start, each with its number, `done` only when one of them is a
 * `done` line, and the cursor at the greater of the start and the line
 * after the last complete line — a heartbeat is never returned, and a
 * trailing line the run has not ended is never passed. Next step: for
 * every scan and its run, the watch reports when the scan found an
 * actionable line (with the run alive or ended alike), waits while none is
 * found and either no run is named or the named run is alive, and only when
 * the scan found none and the named run has ended takes the exit path. The
 * plan: for every sequence of reads and every liveness, the first read that
 * holds an actionable line reports those lines, whatever became of the
 * run; a read that holds none moves the next read to the line after the
 * ones it completed; and when the run has ended with nothing found, one
 * more read at the same line decides between a report and the exit — a
 * `done` written as the run died is reported, not missed. A watch that
 * names no run reads until a read reports. Arguments: for every argument
 * list, each subcommand parses its own options (`--log` for watch; `--pid`
 * or the `--log` that names the run for stop; the check's own for start),
 * takes an inline value whole (split
 * at the first `=`), and refuses the rest — an unknown option, an option
 * with no value or one that names another option, a missing required
 * option, or a value that is not a whole number Node can count — naming
 * what to fix. Cursor: for every `--from-line` and cursor file, the watch
 * resumes at the `--from-line` when one is given, else at the countable
 * positive whole number the cursor file names, else at line 1. A caller who
 * breaks the first or third sees heartbeats returned, lines skipped, or a
 * missed `done`; one who breaks the second waits forever after the run
 * died; one who breaks the fourth or fifth runs the wrong lines silently,
 * or stops a stranger's process.
 *
 * The model reads only the history: the log's rows and which trailing row
 * is partial, the lines each read of the plan holds and the liveness
 * answers, the argument list's kind and value, and the cursor's text. The
 * driver writes real log files (a directory of its own per history,
 * removed after), reads the parser's default working directory by
 * comparing a call with none against one given that directory (no path of
 * the process is compared, changed, or patched), and calls the real
 * functions; it starts no process, so the detached spawn, the wait for
 * the log to change, the signal, and the endings are wiring this oracle
 * does not observe.
 *
 * Limits: the wiring — `startCommand`, `watchCommand`, `stopCommand`,
 * `runSubcommand`, `nextChange`, and `signalTree` — is owned by no property
 * here (signalTree by the end-to-end oracle, whose checks run it) and is
 * witnessed end-to-end on Windows and Linux in CI and on macOS by the
 * maintainer's recorded runs, not by this oracle. The log's rows come from
 * a fixed set of the stream's line kinds and the neighboring words that
 * start like them (up to eight per log), so a spelling a mutant forges
 * outside that set is not generated. The plan's reads hold at most two
 * actionable lines each, with liveness answers at most four, and the last
 * read always holds a line (the grammar owes the plan its termination). A
 * `--from-line` is 1 to 5. The argument histories name one fault each,
 * from the subcommands' own options; the check's own argument domain
 * belongs to the static oracle (args.mjs). The fix directive is judged as
 * one nonempty line, not by its text.
 */
import fc from 'fast-check'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { differs, oracleProperty, pass } from '../src/index.js'
import { Refusal } from './ending.mjs'
import {
  decideWatchStep,
  parseStartArgs,
  parseStopArgs,
  parseWatchArgs,
  planWatch,
  resumeLine,
  scanLog,
} from './watch.mjs'

// The rows a log can hold: the stream's line kinds (stream.mjs), the
// actionable ones and the heartbeats, the decisive line in its singular and
// plural shapes, the neighboring words that start like a kind, a line with
// no prefix, and an empty line. A run's own lines say more, but no law here
// reads past a row's prefix.
const ROWS = [
  `oracle-gaps: config loaded config vitest.fast-self.config.mjs`,
  `oracle-gaps: note the daemon was started`,
  `oracle-gaps: baseline pass oracle-gaps/gap-report-plan-oracle.property.test.mjs: 100 histories`,
  `oracle-gaps: baseline all 3 oracle files pass`,
  `oracle-gaps: progress 12 of 40 mutants judged`,
  `oracle-gaps: busy a slow test runs`,
  `oracle-gaps: baseline fail oracle-gaps/gap-report-watch-oracle.property.test.mjs`,
  `oracle-gaps: baseline 2 of 5 oracle files failed (provisional)`,
  `oracle-gaps: blocked oracle-gaps/gap-report-watch-oracle.property.test.mjs: a failing law judges nothing`,
  `oracle-gaps: gap not-judged L23 watch.mjs:M3 a condition flipped`,
  `oracle-gaps: done completed, 2 gaps, report /tmp/x/summary.md`,
  `oracle-gaps: done refused`,
  `a plain line with no prefix`,
  ``,
  `oracle-gaps: baseline 1 of 1 oracle file failed (provisional)`,
  `oracle-gaps: doneness is not done`,
  `oracle-gaps: blockedage`,
  `oracle-gaps: gapless`,
  `oracle-gaps: baseline failure`,
]

// What an author acts on, as the model states it: the kind's own words, each
// ending at a space or the line's end, so a word that starts like a kind
// (`doneness`) is no kind.
const kindOf = (row, name) =>
  row === `oracle-gaps: ${name}` || row.startsWith(`oracle-gaps: ${name} `)
const decisive = /^oracle-gaps: baseline \d+ of \d+ oracle files? failed( |$)/
const actionableRow = (row) =>
  kindOf(row, `baseline fail`) ||
  decisive.test(row) ||
  kindOf(row, `blocked`) ||
  kindOf(row, `gap`) ||
  kindOf(row, `done`)

const seenOf = (trace) => (checkpoint) =>
  trace.find((row) => row.checkpoint === checkpoint)?.value

// An error production throws is an observation, and no law owes one.
const guarded = (driver) => async (h, observe) => {
  try {
    await driver(h, observe)
  } catch (error) {
    observe(`error`, error instanceof Error ? error.message : String(error))
  }
}
const threw = (law, trace) =>
  differs(`error`, law, seenOf(trace)(`error`) ?? null, null)

// ## Actionable lines and the cursor (scanLog)

// The rows the run has ended: a trailing row it may still be writing is not
// one of them, and a log that does not exist has none.
const completeRowsOf = (h) =>
  h.exists === true ? (h.partial ? h.rows.slice(0, -1) : h.rows) : []

const scanArbitrary = fc.record({
  rows: fc.array(fc.constantFrom(...ROWS), { maxLength: 8 }),
  crlf: fc.boolean(),
  partial: fc.boolean(),
  fromLine: fc.integer({ min: 1, max: 10 }),
  // The log is a readable file, does not exist yet, or is a directory: a
  // path the caller can fix, which the scan must name, not wait on.
  exists: fc.constantFrom(true, false, `directory`),
})

const scanModel = (h) => {
  if (h.exists === `directory`) return { scan: { threw: `EISDIR` } }
  const complete = completeRowsOf(h)
  const lines = []
  let done = false
  for (let line = Math.max(1, h.fromLine); line <= complete.length; line += 1) {
    const row = complete[line - 1]
    if (actionableRow(row)) {
      lines.push({ line, text: row })
      done ||= kindOf(row, `done`)
    }
  }
  return {
    scan: { lines, done, nextLine: Math.max(h.fromLine, complete.length + 1) },
  }
}

const scanDriver = (h, observe) => {
  const dir = mkdtempSync(join(tmpdir(), `watch-oracle-`))
  try {
    const log = join(dir, `log`)
    if (h.exists === `directory`) mkdirSync(log)
    else if (h.exists) {
      // The world, not the expectation: the complete rows, each ended by a
      // newline (CRLF when the history says so), and the trailing partial
      // row with none.
      const complete = h.partial ? h.rows.slice(0, -1) : h.rows
      writeFileSync(
        log,
        `${complete.map((row) => `${row}${h.crlf ? `\r\n` : `\n`}`).join(``)}${h.partial ? (h.rows.at(-1) ?? ``) : ``}`,
      )
    }
    try {
      observe(`scan`, scanLog(log, h.fromLine))
    } catch (error) {
      observe(`scan`, { threw: error.code })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The neighboring words that start like a kind, none of them a kind.
const NEIGHBORS = new Set([ROWS[15], ROWS[16], ROWS[17], ROWS[18]])

const scanReach = (h) => {
  const states = []
  const complete = completeRowsOf(h)
  const start = Math.max(1, h.fromLine)
  const returned = complete.filter(
    (row, i) => i + 1 >= start && actionableRow(row),
  )
  if (h.exists === false) states.push(`no log yet`)
  else if (h.exists === `directory`) states.push(`an unreadable log`)
  else if (h.partial) states.push(`a partial trailing line`)
  else if (complete.length === 0) states.push(`an empty log`)
  if (h.crlf && complete.length > 0) states.push(`CRLF rows`)
  if (returned.some((row) => kindOf(row, `baseline fail`)))
    states.push(`an actionable baseline line`)
  if (returned.some((row) => decisive.test(row) && row.includes(` 1 of 1 `)))
    states.push(`the singular decisive line`)
  else if (returned.some((row) => decisive.test(row)))
    states.push(`the decisive baseline line`)
  if (returned.some((row) => kindOf(row, `blocked`)))
    states.push(`a blocked line`)
  if (returned.some((row) => kindOf(row, `gap`))) states.push(`a gap line`)
  if (returned.some((row) => kindOf(row, `done`))) states.push(`a done line`)
  if (returned.length === 0 && complete.some((row) => !actionableRow(row)))
    states.push(`heartbeats only`)
  if (complete.some((row) => NEIGHBORS.has(row)))
    states.push(`neighboring non-events`)
  if (h.fromLine > complete.length) states.push(`a cursor past every line`)
  return states
}

const SCAN = `actionable lines`
const scanHistoryOf = (over) => ({
  rows: [ROWS[0], ROWS[4]],
  crlf: false,
  partial: false,
  fromLine: 1,
  exists: true,
  ...over,
})

// ## What the watch does next (decideWatchStep)

const stepArbitrary = fc.record({
  found: fc.array(
    fc.record({
      line: fc.integer({ min: 1, max: 9 }),
      text: fc.constantFrom(ROWS[6], ROWS[7], ROWS[8], ROWS[9], ROWS[10]),
    }),
    { maxLength: 2 },
  ),
  watched: fc.boolean(),
  alive: fc.boolean(),
})

const stepModel = (h) => ({
  step:
    h.found.length > 0
      ? { step: `report`, found: h.found }
      : h.watched && !h.alive
        ? { step: `exited` }
        : { step: `wait` },
})

const stepDriver = (h, observe) => {
  // The pid the run start printed, when the history names a run to watch.
  observe(
    `step`,
    decideWatchStep({
      found: h.found,
      alive: h.alive,
      watched: h.watched ? 4242 : undefined,
    }),
  )
}

const stepReach = (h) => {
  const states = []
  if (h.found.length > 0) states.push(`actionable lines to report`)
  else if (h.watched)
    states.push(h.alive ? `a live run to wait on` : `a dead run to exit on`)
  else states.push(`no run to wait on`)
  return states
}

const STEP = `the next step`

// ## The watch's plan over its reads (planWatch)

// One read's outcome, as the plan sees it: the log holds nothing new to act
// on, a gap, a done line, or both.
const READS = [`empty`, `gap`, `done`, `gap and done`]

const planArbitrary = fc.record({
  // The reads before the last: any shape, in order.
  prefix: fc.array(fc.constantFrom(...READS), { maxLength: 3 }),
  // The last read always holds something to act on, so a watch whose run
  // never ends still returns: the grammar owes the plan its termination.
  last: fc.constantFrom(`gap`, `done`, `gap and done`),
  // The run's liveness, one answer per look: true while it runs. Answers
  // past the list are false: the run is gone.
  alive: fc.array(fc.boolean(), { maxLength: 4 }),
  watched: fc.boolean(),
  fromLine: fc.integer({ min: 1, max: 5 }),
})

// The history's reads, in call order.
const readsOf = (h) => [...h.prefix, h.last]

// The scan result of one read's `outcome` at 1-based line `at`, as the
// history defines its world: one complete line for each line the outcome
// holds, and one completed heartbeat row besides, so the next read moves.
const readAt = (outcome, at) => {
  const lines = []
  if (outcome === `gap` || outcome === `gap and done`)
    lines.push({ line: at, text: ROWS[9] })
  if (outcome === `done` || outcome === `gap and done`)
    lines.push({
      line: at + (outcome === `gap and done` ? 1 : 0),
      text: ROWS[10],
    })
  return {
    lines,
    done: lines.some((found) => kindOf(found.text, `done`)),
    nextLine: at + Math.max(lines.length, 1),
  }
}

const planModel = (h) => {
  const reads = readsOf(h)
  const scans = []
  const waits = []
  let line = h.fromLine
  let look = 0
  for (let call = 0; call < reads.length; call += 1) {
    // One read at the line the plan has reached. A read that holds a line
    // to act on reports it, the run's liveness aside.
    const read = readAt(reads[call], line)
    scans.push(line)
    if (read.lines.length > 0)
      return {
        plan: { code: 0, lines: read.lines, nextLine: read.nextLine },
        scans,
        waits,
      }
    // The run it watches decides the next read: no run, or a live one,
    // waits once and reads on from the line after the ones this read
    // completed.
    const runs = h.watched ? (h.alive[look++] ?? false) : true
    if (!h.watched || runs) {
      waits.push(1)
      line = read.nextLine
      continue
    }
    // The run has ended: one more read, at the same line and with no wait
    // before it, and if that holds nothing to act on, the exit stands.
    const after = readAt(reads[call + 1], line)
    const lastScans = [...scans, line]
    if (after.lines.length > 0)
      return {
        plan: { code: 0, lines: after.lines, nextLine: after.nextLine },
        scans: lastScans,
        waits,
      }
    return {
      plan: {
        code: 1,
        lines: [],
        nextLine: after.nextLine,
        exitedWithoutDone: true,
      },
      scans: lastScans,
      waits,
    }
  }
  throw new Error(`the grammar owes the plan its termination`)
}

const planDriver = async (h, observe) => {
  const reads = readsOf(h)
  let calls = 0
  let looks = 0
  const scans = []
  const waits = []
  const plan = await planWatch({
    fromLine: h.fromLine,
    pid: h.watched ? 4242 : undefined,
    isAlive: () => h.alive[looks++] ?? false,
    scan: (at) => {
      scans.push(at)
      return readAt(reads[calls++], at)
    },
    // The wait is part of the plan the watch owes: one between each read
    // while the run lives, none before the post-death look.
    wait: () => {
      waits.push(1)
    },
  })
  observe(`plan`, plan)
  observe(`scans`, scans)
  observe(`waits`, waits)
}

const planReach = (h) => {
  const expected = planModel(h)
  const states = []
  if (!h.watched) states.push(`a watch with no run`)
  if (expected.plan.code === 0) {
    if (
      expected.scans.length >= 2 &&
      expected.scans.at(-1) === expected.scans.at(-2)
    )
      states.push(`a report from the post-death look`)
    else states.push(`a report while the run lives`)
  } else states.push(`an exit without done`)
  if (expected.scans.some((at, i) => i > 0 && at > expected.scans[i - 1]))
    states.push(`reads that advance`)
  return states
}

const PLAN = `the watch's plan`

// ## Each subcommand's arguments (parseWatchArgs, parseStopArgs, parseStartArgs)

// The cwd the watch's path resolves against: a spelling no process owns, so
// the model resolves the same way the driver does without a fixture of its
// own.
const WATCH_CWD = `/watch-cwd`
const LOG = `log.txt`
const ARGUMENT_KINDS = [
  `watch valid`,
  `watch valid alone`,
  `watch default cwd`,
  `watch log equals`,
  `watch log empty inline`,
  `watch log option value`,
  `watch no log`,
  `watch unknown`,
  `watch log no value`,
  `watch bad pid`,
  `watch bad from-line`,
  `stop valid`,
  `stop by its log`,
  `stop by its log on the default cwd`,
  `stop by log and pid`,
  `stop no pid`,
  `stop pid no value`,
  `stop log no value`,
  `stop bad pid`,
  `stop unknown`,
  `start no package`,
  `start help`,
  `start stop daemon`,
]
const parsedKinds = new Set([
  `watch valid`,
  `watch valid alone`,
  `watch default cwd`,
  `watch log equals`,
  `stop valid`,
  `stop by its log`,
  `stop by its log on the default cwd`,
  `stop by log and pid`,
  `start help`,
])

// A number past what Node can count, and one that rounds when it does.
const BEYOND = `9007199254740993`
const UNCOUNTABLE = `9`.repeat(310)

const argumentArbitrary = fc.record({
  kind: fc.constantFrom(...ARGUMENT_KINDS),
  value: fc.constantFrom(`0`, `-3`, `1.5`, `x`, ``, BEYOND, UNCOUNTABLE),
  inline: fc.boolean(),
})

/** The fixture package `start --stop-daemon` needs: a directory with a manifest. */
function fixturePackage() {
  const dir = mkdtempSync(join(tmpdir(), `watch-oracle-pkg-`))
  writeFileSync(join(dir, `package.json`), `{}`)
  return dir
}

/** The argument list of a history's kind, with the fixture's path when it needs one. */
function argumentFaultOf(h, dir) {
  const value = h.value
  switch (h.kind) {
    case `watch valid`:
      return {
        argv: h.inline
          ? [`--log=${LOG}`, `--pid=7`, `--from-line=3`]
          : [`--log`, LOG, `--pid`, `7`, `--from-line`, `3`],
      }
    case `watch valid alone`:
      return { argv: [`--log`, LOG] }
    case `watch default cwd`:
      return { argv: [`--log`, LOG] }
    case `watch log equals`:
      return { argv: [`--log=run=7.log`] }
    case `watch log empty inline`:
      return { argv: [`--log=`] }
    case `watch log option value`:
      return { argv: [`--log`, `--pid=7`] }
    case `watch no log`:
      return { argv: [`--pid`, `7`] }
    case `watch unknown`:
      return { argv: [`--log`, LOG, `--wait`, `1`] }
    case `watch log no value`:
      return { argv: [`--pid`, `7`, `--log`] }
    case `watch bad pid`:
      return { argv: [`--log`, LOG, `--pid`, value] }
    case `watch bad from-line`:
      return { argv: [`--log`, LOG, `--from-line`, value] }
    case `stop valid`:
      return { argv: [`--pid`, `4242`] }
    case `stop by its log`:
      return { argv: [`--log`, LOG] }
    case `stop by its log on the default cwd`:
      return { argv: [`--log`, LOG] }
    case `stop by log and pid`:
      return { argv: [`--pid`, `4242`, `--log`, LOG] }
    case `stop no pid`:
      return { argv: [] }
    case `stop pid no value`:
      return { argv: [`--pid`] }
    case `stop log no value`:
      return { argv: [`--log`] }
    case `stop bad pid`:
      return { argv: [`--pid`, value] }
    case `stop unknown`:
      return { argv: [`--pid`, `4242`, `--wait`, `1`] }
    case `start no package`:
      return { argv: [`--source`, `src/x.ts`] }
    case `start help`:
      return { argv: [`--help`] }
    case `start stop daemon`:
      return { argv: [`--stop-daemon`, `--package`, dir] }
  }
}

const argumentModel = (h) => {
  const refused = (refused) => ({ refused: { cause: refused, fixed: true } })
  // An empty value is no value: the parser refuses it before it can judge
  // the number it is not.
  const notWhole = (option) =>
    h.value === ``
      ? refused(`${option} has no value`)
      : refused(
          `${option} must be a whole number greater than 0 and at most 2^53 - 1, not "${h.value}"`,
        )
  switch (h.kind) {
    case `watch valid`:
      return {
        parsed: { log: resolve(WATCH_CWD, LOG), pid: 7, fromLine: 3 },
      }
    case `watch valid alone`:
      return { parsed: { log: resolve(WATCH_CWD, LOG) } }
    case `watch default cwd`:
      // The named file, resolved against the caller's own working
      // directory, is what a call given that directory resolves, and is a
      // path of its own.
      return { parsed: { same: true, absolute: true } }
    case `watch log equals`:
      return { parsed: { log: resolve(WATCH_CWD, `run=7.log`) } }
    case `watch log empty inline`:
      return refused(`watch --log has no value`)
    case `watch log option value`:
      return refused(`watch --log has no value`)
    case `watch no log`:
      return refused(`watch --log is required`)
    case `watch unknown`:
      return refused(`watch --wait is not an option of watch`)
    case `watch log no value`:
      return refused(`watch --log has no value`)
    case `watch bad pid`:
      return notWhole(`watch --pid`)
    case `watch bad from-line`:
      return notWhole(`watch --from-line`)
    case `stop valid`:
      return { parsed: { pid: 4242 } }
    case `stop by its log`:
      return { parsed: { log: resolve(WATCH_CWD, LOG) } }
    case `stop by its log on the default cwd`:
      // The log, resolved against the caller's own working directory, is
      // what a call given that directory resolves, and is a path of its
      // own.
      return { parsed: { same: true, absolute: true } }
    case `stop by log and pid`:
      return { parsed: { pid: 4242, log: resolve(WATCH_CWD, LOG) } }
    case `stop no pid`:
      return refused(`stop --pid or --log is required`)
    case `stop pid no value`:
      return refused(`stop --pid has no value`)
    case `stop log no value`:
      return refused(`stop --log has no value`)
    case `stop bad pid`:
      return notWhole(`stop --pid`)
    case `stop unknown`:
      return refused(`stop --wait is not an option of stop`)
    case `start no package`:
      return refused(`--package is required`)
    case `start help`:
      return { parsed: { help: true } }
    case `start stop daemon`:
      return refused(
        `start --stop-daemon begins a check, it does not end a daemon`,
      )
  }
}

// An observation holds only data the check can compare, so a key whose value
// is undefined (an option the arguments do not give) drops out of it: the
// absence of the option is the absence of its key.
const plainOf = (value) => JSON.parse(JSON.stringify(value))

const refusalOf = (error) => ({
  cause:
    error instanceof Refusal
      ? error.message
      : `threw ${String(error?.message ?? error)}`,
  fixed: typeof error.fix === `string` && error.fix.length > 0,
})

const argumentDriver = (h, observe) => {
  const dir = h.kind === `start stop daemon` ? fixturePackage() : undefined
  try {
    const { argv } = argumentFaultOf(h, dir)
    if (h.kind.startsWith(`watch`)) {
      try {
        if (h.kind === `watch default cwd`) {
          // The parser's default working directory is the process's own: a
          // call with no directory must resolve the named file exactly as a
          // call given that directory does. The observation holds that
          // relation and the path's shape, never the process's own path
          // (neither a change of directory nor a patched cwd is possible
          // beside the check's workers).
          const given = parseWatchArgs(argv, process.cwd())
          const onDefault = parseWatchArgs(argv)
          observe(`parsed`, {
            same: onDefault.log === given.log,
            absolute: isAbsolute(onDefault.log),
          })
        } else {
          observe(`parsed`, plainOf(parseWatchArgs(argv, WATCH_CWD)))
        }
      } catch (error) {
        observe(`refused`, refusalOf(error))
      }
    } else if (h.kind.startsWith(`stop`)) {
      try {
        if (h.kind === `stop by its log on the default cwd`) {
          // The parser's default working directory is the process's own: a
          // call with no directory must resolve the named log exactly as a
          // call given that directory does (the same relation the watch's
          // default-cwd history judges).
          const given = parseStopArgs(argv, process.cwd())
          const onDefault = parseStopArgs(argv)
          observe(`parsed`, {
            same: onDefault.log === given.log,
            absolute: isAbsolute(onDefault.log),
          })
        } else {
          observe(`parsed`, plainOf(parseStopArgs(argv, WATCH_CWD)))
        }
      } catch (error) {
        observe(`refused`, refusalOf(error))
      }
    } else {
      try {
        observe(`parsed`, plainOf(parseStartArgs(argv)))
      } catch (error) {
        observe(`refused`, refusalOf(error))
      }
    }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

const argumentReach = (h) => {
  const part = h.kind.startsWith(`watch`)
    ? `watch`
    : h.kind.startsWith(`stop`)
      ? `stop`
      : `start`
  return [parsedKinds.has(h.kind) ? `${part} parsed` : `${part} refused`]
}

const ARGUMENTS = `each subcommand's arguments`

// ## Where the next watch resumes (resumeLine)

const cursorArbitrary = fc.record({
  // The --from-line a direct caller can give: one the option validated, or
  // one nothing validates (0, a negative, a fraction).
  fromLine: fc.integer({ min: -2, max: 9 }),
  given: fc.boolean(),
  cursor: fc.constantFrom(
    `7`,
    `x`,
    `0`,
    `-3`,
    `1.5`,
    ``,
    `missing`,
    UNCOUNTABLE,
  ),
})

// The line a cursor text names, as the model states it: a number in decimal,
// with no sign and no leading zero, that Node can count.
const namesLine = (text) => {
  const trimmed = text.trim()
  if (!/^[1-9]\d*$/.test(trimmed)) return 1
  const line = Number(trimmed)
  return Number.isSafeInteger(line) ? line : 1
}

const cursorModel = (h) => ({
  line:
    h.given && Number.isSafeInteger(h.fromLine) && h.fromLine >= 1
      ? h.fromLine
      : h.cursor === `missing`
        ? 1
        : namesLine(h.cursor),
})

const cursorDriver = (h, observe) => {
  observe(
    `line`,
    resumeLine(
      h.given ? h.fromLine : undefined,
      h.cursor === `missing` ? undefined : h.cursor,
    ),
  )
}

const cursorReach = (h) => {
  // A from-line nothing validated (0, a negative) is the cursor's business,
  // not an override.
  if (h.given) {
    if (Number.isSafeInteger(h.fromLine) && h.fromLine >= 1)
      return [`a --from-line override`]
    return [`a --from-line nothing validated`]
  }
  if (h.cursor === `missing`) return [`a missing cursor`]
  if (namesLine(h.cursor) === 1) return [`a damaged cursor`]
  return [`a cursor naming a line`]
}

const CURSOR = `the resume line`

oracleProperty({
  id: `oracle-gaps.watch.scan`,
  owns: [`oracle-gaps/watch.mjs#scanLog`],
  law: {
    statement: `For every log (a readable file, LF or CRLF, with or without a trailing line the run has not ended; none yet created; or a directory, a path the caller can fix) and every 1-based starting line, the scan returns exactly the complete lines at or after the start that are actionable — a failing oracle of the baseline (baseline fail), the baseline's decisive failing line in its singular or plural shape (baseline <k> of <n> oracle file(s) failed), blocked, a gap, or done, each kind ending at a space or the line's end — each with its line number, done only when one of them is a done line, and the next line at the greater of the start and the line after the last complete line; a heartbeat (config, note, a passing baseline line, the decisive passing baseline line, progress, busy), a word that starts like a kind, a line before the start, and a trailing line the run has not ended are never returned, and the next line never passes such a trailing line; a log that is a directory cannot be scanned: the scan throws its error (EISDIR) rather than reporting the directory's lines or none.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: "Let's do it right in this PR. A native cli command is much better" — the actionable lines are the ones the oracles-setup skill's step-7 wait wakes on, the partial-line rule is the capture's (issue #83), and an unreadable log is the caller's to fix, not an empty one (the review of this pull request, three families).`,
    limits: `Up to eight rows from a fixed set of the stream's line kinds and the neighboring words that start like them; the spelling of a row past its kind is not judged. The starting line is 1 to 10. A directory is the one unreadable shape a history builds; other read errors follow the same branch in production.`,
  },
  histories: {
    arbitrary: scanArbitrary,
    fixedSeeds: [20261217],
    runs: 100,
    states: [
      `an actionable baseline line`,
      `the decisive baseline line`,
      `the singular decisive line`,
      `a blocked line`,
      `a gap line`,
      `a done line`,
      `heartbeats only`,
      `neighboring non-events`,
      `a partial trailing line`,
      `no log yet`,
      `an unreadable log`,
      `CRLF rows`,
      `an empty log`,
      `a cursor past every line`,
    ],
    measured: [],
    constructed: [
      {
        name: `a failing oracle's line`,
        enters: [`an actionable baseline line`, `a done line`],
        build: () =>
          scanHistoryOf({
            rows: [ROWS[0], ROWS[4], ROWS[6], ROWS[4], ROWS[10]],
          }),
      },
      {
        name: `the decisive baseline line`,
        enters: [`the decisive baseline line`, `a gap line`],
        build: () =>
          scanHistoryOf({ rows: [ROWS[4], ROWS[7], ROWS[5], ROWS[9]] }),
      },
      {
        name: `the singular decisive line`,
        enters: [`the singular decisive line`],
        build: () => scanHistoryOf({ rows: [ROWS[4], ROWS[14]] }),
      },
      {
        name: `a blocked line`,
        enters: [`a blocked line`],
        build: () => scanHistoryOf({ rows: [ROWS[8]] }),
      },
      {
        name: `heartbeats only`,
        enters: [`heartbeats only`],
        build: () =>
          scanHistoryOf({ rows: [ROWS[0], ROWS[1], ROWS[4], ROWS[5]] }),
      },
      {
        name: `neighboring non-events`,
        enters: [`neighboring non-events`, `heartbeats only`],
        build: () =>
          scanHistoryOf({
            rows: [ROWS[4], ROWS[15], ROWS[16], ROWS[17], ROWS[18]],
          }),
      },
      {
        name: `a partial trailing line`,
        enters: [`a partial trailing line`, `heartbeats only`],
        build: () =>
          scanHistoryOf({
            rows: [ROWS[4], ROWS[9]],
            partial: true,
          }),
      },
      {
        name: `an unreadable log`,
        enters: [`an unreadable log`],
        build: () => scanHistoryOf({ exists: `directory`, rows: [ROWS[9]] }),
      },
      {
        name: `no log yet`,
        enters: [`no log yet`, `a cursor past every line`],
        build: () => scanHistoryOf({ exists: false, rows: [ROWS[4]] }),
      },
      {
        name: `CRLF rows`,
        enters: [`CRLF rows`, `an actionable baseline line`],
        build: () => scanHistoryOf({ rows: [ROWS[6]], crlf: true }),
      },
      {
        name: `an empty log`,
        enters: [`an empty log`, `a cursor past every line`],
        build: () => scanHistoryOf({ rows: [] }),
      },
      {
        name: `a cursor past every line`,
        enters: [`a cursor past every line`],
        build: () => scanHistoryOf({ rows: [ROWS[10]], fromLine: 5 }),
      },
    ],
  },
  model: scanModel,
  driver: guarded((h, observe) => {
    scanDriver(h, observe)
    for (const state of scanReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(SCAN, trace) ??
    differs(`scan`, SCAN, seenOf(trace)(`scan`), expected.scan) ??
    pass,
  calibrations: [
    {
      // A heartbeat returned: the wait wakes on progress, the very thing
      // the subcommands exist to avoid.
      name: `a heartbeat returned`,
      history: { constructed: `heartbeats only` },
      law: SCAN,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `scan`
            ? {
                ...row,
                value: { ...row.value, lines: [{ line: 1, text: ROWS[4] }] },
              }
            : row,
        ),
    },
    {
      // The cursor moved past a line the run has not ended: the gap that
      // line turns out to hold is skipped.
      name: `the cursor passed a partial line`,
      history: { constructed: `a partial trailing line` },
      law: SCAN,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `scan`
            ? {
                ...row,
                value: { ...row.value, nextLine: row.value.nextLine + 1 },
              }
            : row,
        ),
    },
    {
      // The done line is returned but not said: a caller re-arms a watch
      // whose run is over.
      name: `a done line not said`,
      history: { constructed: `a failing oracle's line` },
      law: SCAN,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `scan`
            ? { ...row, value: { ...row.value, done: false } }
            : row,
        ),
    },
    {
      // A word that starts like a kind returned: `doneness` is no done.
      name: `a neighboring word returned`,
      history: { constructed: `neighboring non-events` },
      law: SCAN,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `scan`
            ? {
                ...row,
                value: { ...row.value, lines: [{ line: 1, text: ROWS[15] }] },
              }
            : row,
        ),
    },
  ],
})

oracleProperty({
  id: `oracle-gaps.watch.step`,
  owns: [`oracle-gaps/watch.mjs#decideWatchStep`],
  law: {
    statement: `For every scan of a log and the run it watches, the watch reports the actionable lines the scan found (with the run alive or ended alike), waits while the scan found none and either no run is named or the named run is alive, and only when the scan found none and the named run has ended takes the exit path, which the plan's law says looks once more before the exit stands.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: the watch replaces a shell wait that hung on the done line and woke on heartbeats.`,
    limits: `Up to two found lines from a fixed set of actionable texts; the pid, when one is named, is 4242.`,
  },
  histories: {
    arbitrary: stepArbitrary,
    fixedSeeds: [20261217],
    runs: 100,
    states: [
      `actionable lines to report`,
      `a live run to wait on`,
      `a dead run to exit on`,
      `no run to wait on`,
    ],
    measured: [],
    constructed: [
      {
        name: `a gap to report`,
        enters: [`actionable lines to report`],
        build: () => ({
          found: [{ line: 2, text: ROWS[9] }],
          watched: true,
          alive: true,
        }),
      },
      {
        name: `a live run`,
        enters: [`a live run to wait on`],
        build: () => ({ found: [], watched: true, alive: true }),
      },
      {
        name: `a dead run`,
        enters: [`a dead run to exit on`],
        build: () => ({ found: [], watched: true, alive: false }),
      },
      {
        name: `no run to wait on`,
        enters: [`no run to wait on`],
        build: () => ({ found: [], watched: false, alive: false }),
      },
    ],
  },
  model: stepModel,
  driver: guarded((h, observe) => {
    stepDriver(h, observe)
    for (const state of stepReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(STEP, trace) ??
    differs(`step`, STEP, seenOf(trace)(`step`), expected.step) ??
    pass,
  calibrations: [
    {
      // A dead run waited on: the wait never ends, the caller hangs.
      name: `a dead run waited on`,
      history: { constructed: `a dead run` },
      law: STEP,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `step` ? { ...row, value: { step: `wait` } } : row,
        ),
    },
    {
      // A report waited on: the lines the run already wrote are never given.
      name: `a report waited on`,
      history: { constructed: `a gap to report` },
      law: STEP,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `step` ? { ...row, value: { step: `wait` } } : row,
        ),
    },
  ],
})

oracleProperty({
  id: `oracle-gaps.watch.plan`,
  owns: [`oracle-gaps/watch.mjs#planWatch`],
  law: {
    statement: `For every sequence of reads of a log and every liveness of the run it watches, the first read that holds an actionable line reports those lines with the line after the last one they ended, whatever became of the run; a read that holds none waits once and moves the next read to the line after the ones it completed; and when the run has ended with nothing found, one more read at the same line, with no wait before it, decides between a report and the exit — a done written as the run died is reported, not missed — while a watch that names no run reads (and waits) until a read reports. The reads and waits the watch makes, in order, are part of what it owes.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: the watch replaces a shell wait that hung on the done line; the look-once-more keeps a done written as the run died, and the reads advance past the lines they completed (the review of this pull request, three families).`,
    limits: `Up to four reads, each holding at most two actionable lines from a fixed set, with at most four liveness answers (answers past them are false, the run is gone); the last read always holds a line, so the grammar owes the plan its termination. The pid, when one is named, is 4242.`,
  },
  histories: {
    arbitrary: planArbitrary,
    fixedSeeds: [20261217],
    runs: 100,
    states: [
      `a report while the run lives`,
      `a report from the post-death look`,
      `an exit without done`,
      `reads that advance`,
      `a watch with no run`,
    ],
    measured: [],
    constructed: [
      {
        name: `a report while the run lives`,
        enters: [`a report while the run lives`, `reads that advance`],
        build: () => ({
          prefix: [`empty`],
          last: `gap`,
          alive: [true],
          watched: true,
          fromLine: 2,
        }),
      },
      {
        name: `a report from the post-death look`,
        enters: [`a report from the post-death look`],
        build: () => ({
          prefix: [`empty`],
          last: `done`,
          alive: [false],
          watched: true,
          fromLine: 1,
        }),
      },
      {
        name: `an exit without done`,
        enters: [`an exit without done`],
        build: () => ({
          prefix: [`empty`, `empty`, `empty`],
          last: `gap`,
          alive: [true, false],
          watched: true,
          fromLine: 1,
        }),
      },
      {
        name: `a watch with no run`,
        enters: [`a watch with no run`, `a report while the run lives`],
        build: () => ({
          prefix: [],
          last: `done`,
          alive: [],
          watched: false,
          fromLine: 1,
        }),
      },
    ],
  },
  model: planModel,
  driver: guarded(async (h, observe) => {
    await planDriver(h, observe)
    for (const state of planReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(PLAN, trace) ??
    differs(`plan`, PLAN, seenOf(trace)(`plan`), expected.plan) ??
    differs(`scans`, PLAN, seenOf(trace)(`scans`), expected.scans) ??
    differs(`waits`, PLAN, seenOf(trace)(`waits`), expected.waits) ??
    pass,
  calibrations: [
    {
      // The post-death look removed: the done written as the run died is
      // never reported, the caller is told the run ended without it.
      name: `the post-death look removed`,
      history: { constructed: `a report from the post-death look` },
      law: PLAN,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `plan`
            ? {
                ...row,
                value: {
                  ...row.value,
                  code: 1,
                  lines: [],
                  nextLine: row.value.nextLine,
                  exitedWithoutDone: true,
                },
              }
            : row,
        ),
    },
    {
      // The reads never advance: every read starts where the first did, so
      // a long run's watch reads its whole log again and again.
      name: `the reads never advance`,
      history: { constructed: `a report while the run lives` },
      law: PLAN,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `scans`
            ? { ...row, value: row.value.map(() => 2) }
            : row,
        ),
    },
  ],
})

oracleProperty({
  id: `oracle-gaps.watch.arguments`,
  owns: [
    `oracle-gaps/watch.mjs#parseWatchArgs`,
    `oracle-gaps/watch.mjs#parseStopArgs`,
    `oracle-gaps/watch.mjs#parseStartArgs`,
  ],
  law: {
    statement: `For every argument list, watch parses --log (required), --pid and --from-line (whole numbers greater than 0 and at most 2^53 - 1, each also inline with =, whose value is what follows the first =), stop parses --pid (the same number rule) or --log (one of the two required), and start parses the check's own arguments (args.mjs) and refuses --stop-daemon; any other option, an option with no value or one whose value names another option, a missing required option, or a value that is not a countable whole number refuses the subcommand, naming the option and the value as written, and a refusal carries one nonempty fix line.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: the subcommands are the CLI's interface, and a misspelled option must not be silently ignored (the usage text's own rule, args.mjs); the value rules come from the review of this pull request (three families): a path may hold an =, an empty or option-like value waits forever, and a number Node cannot count moves the cursor by a rounded amount.`,
    limits: `One fault per history, from the subcommands' own options; a bad value is one of 0, -3, 1.5, x, empty, 2^53 + 1 (which rounds when Node counts it), or 310 nines (which it cannot). The check's own argument domain (its options, paths, and fixtures) belongs to the static oracle (args.mjs); the fix directive is judged as one nonempty line, not by its text.`,
  },
  histories: {
    arbitrary: argumentArbitrary,
    fixedSeeds: [20261217],
    runs: 100,
    states: [
      `watch parsed`,
      `watch refused`,
      `stop parsed`,
      `stop refused`,
      `start parsed`,
      `start refused`,
    ],
    measured: [],
    constructed: [
      {
        name: `watch parsed`,
        enters: [`watch parsed`],
        build: () => ({ kind: `watch valid`, value: `0`, inline: false }),
      },
      {
        name: `watch parsed inline`,
        enters: [`watch parsed`],
        build: () => ({ kind: `watch valid`, value: `0`, inline: true }),
      },
      {
        name: `watch parsed alone`,
        enters: [`watch parsed`],
        build: () => ({ kind: `watch valid alone`, value: `0`, inline: false }),
      },
      {
        name: `watch parsed on the default cwd`,
        enters: [`watch parsed`],
        build: () => ({
          kind: `watch default cwd`,
          value: `0`,
          inline: false,
        }),
      },
      {
        name: `watch parsed a log with an = in it`,
        enters: [`watch parsed`],
        build: () => ({
          kind: `watch log equals`,
          value: `0`,
          inline: false,
        }),
      },
      {
        name: `watch no log`,
        enters: [`watch refused`],
        build: () => ({ kind: `watch no log`, value: `0`, inline: false }),
      },
      {
        name: `watch unknown option`,
        enters: [`watch refused`],
        build: () => ({ kind: `watch unknown`, value: `0`, inline: false }),
      },
      {
        name: `watch log empty inline`,
        enters: [`watch refused`],
        build: () => ({
          kind: `watch log empty inline`,
          value: `0`,
          inline: false,
        }),
      },
      {
        name: `watch log option value`,
        enters: [`watch refused`],
        build: () => ({
          kind: `watch log option value`,
          value: `0`,
          inline: false,
        }),
      },
      {
        name: `watch pid beyond counting`,
        enters: [`watch refused`],
        build: () => ({
          kind: `watch bad pid`,
          value: BEYOND,
          inline: false,
        }),
      },
      {
        name: `stop parsed`,
        enters: [`stop parsed`],
        build: () => ({ kind: `stop valid`, value: `0`, inline: false }),
      },
      {
        name: `stop no pid`,
        enters: [`stop refused`],
        build: () => ({ kind: `stop no pid`, value: `0`, inline: false }),
      },
      {
        name: `stop by its log`,
        enters: [`stop parsed`],
        build: () => ({ kind: `stop by its log`, value: `0`, inline: false }),
      },
      {
        name: `stop by its log on the default cwd`,
        enters: [`stop parsed`],
        build: () => ({
          kind: `stop by its log on the default cwd`,
          value: `0`,
          inline: false,
        }),
      },
      {
        name: `stop log no value`,
        enters: [`stop refused`],
        build: () => ({ kind: `stop log no value`, value: `0`, inline: false }),
      },
      {
        name: `stop pid that is no number`,
        enters: [`stop refused`],
        build: () => ({ kind: `stop bad pid`, value: `0`, inline: false }),
      },
      {
        name: `stop pid no value`,
        enters: [`stop refused`],
        build: () => ({
          kind: `stop pid no value`,
          value: `0`,
          inline: false,
        }),
      },
      {
        name: `start help`,
        enters: [`start parsed`],
        build: () => ({ kind: `start help`, value: `0`, inline: false }),
      },
      {
        name: `start no package`,
        enters: [`start refused`],
        build: () => ({ kind: `start no package`, value: `0`, inline: false }),
      },
      {
        name: `start stop daemon`,
        enters: [`start refused`],
        build: () => ({ kind: `start stop daemon`, value: `0`, inline: false }),
      },
    ],
  },
  model: argumentModel,
  driver: guarded((h, observe) => {
    argumentDriver(h, observe)
    for (const state of argumentReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(ARGUMENTS, trace) ??
    differs(
      `parsed`,
      ARGUMENTS,
      seenOf(trace)(`parsed`) ?? null,
      expected.parsed ?? null,
    ) ??
    differs(
      `refused`,
      ARGUMENTS,
      seenOf(trace)(`refused`) ?? null,
      expected.refused ?? null,
    ) ??
    pass,
  calibrations: [
    {
      // An unknown option parsed: a misspelled option is silently ignored.
      name: `an unknown option parsed`,
      history: { constructed: `watch unknown option` },
      law: ARGUMENTS,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `refused` ? { ...row, value: null } : row,
        ),
    },
    {
      // A value that is no number parsed: stop signals whatever Number
      // made of it, or a stranger's process.
      name: `a value that is not a number parsed`,
      history: { constructed: `stop parsed` },
      law: ARGUMENTS,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `parsed` ? { ...row, value: { pid: 0 } } : row,
        ),
    },
    {
      // An inline value cut at its own =: the log watches a path that is
      // no path.
      name: `an inline value cut at an =`,
      history: { constructed: `watch parsed a log with an = in it` },
      law: ARGUMENTS,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `parsed`
            ? { ...row, value: { log: resolve(WATCH_CWD, `run`) } }
            : row,
        ),
    },
  ],
})

oracleProperty({
  id: `oracle-gaps.watch.cursor`,
  owns: [`oracle-gaps/watch.mjs#resumeLine`],
  law: {
    statement: `For every --from-line and every cursor file, the next watch resumes at the --from-line when it names a positive whole number Node can count (as the option's own rule guarantees), else at the positive countable whole number the cursor file names, else at line 1: a --from-line nothing validated (0, a negative, a number past counting), no file, an empty file, or a text that names no such countable number falls to the cursor's line or the first one, never skipping one.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: the cursor keeps the watch's place between calls, and a damaged cursor falls back to the log's start rather than skipping lines (the skill's step-7 rule for the saved line); a number Node cannot count is damaged, not a line (the review of this pull request).`,
    limits: `The cursor text is one of 7, x, 0, -3, 1.5, an empty line, 310 nines, or no file; a --from-line, when given, is -2 to 9 (the option itself validates to 1 or more; the other values reach the function only as a direct call).`,
  },
  histories: {
    arbitrary: cursorArbitrary,
    fixedSeeds: [20261217],
    runs: 100,
    states: [
      `a --from-line override`,
      `a --from-line nothing validated`,
      `a cursor naming a line`,
      `a missing cursor`,
      `a damaged cursor`,
    ],
    measured: [],
    constructed: [
      {
        name: `a --from-line override`,
        enters: [`a --from-line override`],
        build: () => ({ fromLine: 5, given: true, cursor: `x` }),
      },
      {
        name: `a --from-line nothing validated`,
        enters: [`a --from-line nothing validated`],
        build: () => ({ fromLine: 0, given: true, cursor: `7` }),
      },
      {
        name: `a cursor naming a line`,
        enters: [`a cursor naming a line`],
        build: () => ({ fromLine: 1, given: false, cursor: `7` }),
      },
      {
        name: `a missing cursor`,
        enters: [`a missing cursor`],
        build: () => ({ fromLine: 1, given: false, cursor: `missing` }),
      },
      {
        name: `a damaged cursor`,
        enters: [`a damaged cursor`],
        build: () => ({ fromLine: 1, given: false, cursor: `0` }),
      },
      {
        name: `a cursor beyond counting`,
        enters: [`a damaged cursor`],
        build: () => ({ fromLine: 1, given: false, cursor: UNCOUNTABLE }),
      },
    ],
  },
  model: cursorModel,
  driver: guarded((h, observe) => {
    cursorDriver(h, observe)
    for (const state of cursorReach(h)) observe(`reach`, state)
  }),
  check: (_h, trace, expected) =>
    threw(CURSOR, trace) ??
    differs(`line`, CURSOR, seenOf(trace)(`line`), expected.line) ??
    pass,
  calibrations: [
    {
      // A damaged cursor read as a line: the watch starts past the log's
      // first lines, and lines are skipped.
      name: `a damaged cursor read as a line`,
      history: { constructed: `a damaged cursor` },
      law: CURSOR,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `line` ? { ...row, value: 0 } : row,
        ),
    },
    {
      // A cursor beyond counting read as its rounded digits: every real
      // line lands before the starting point.
      name: `a cursor beyond counting read as a line`,
      history: { constructed: `a cursor beyond counting` },
      law: CURSOR,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `line` ? { ...row, value: 1e310 } : row,
        ),
    },
  ],
})
