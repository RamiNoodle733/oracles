// The CLI's background subcommands (index.mjs): `start` runs a gap check
// detached from the caller's shell with its output in a log of its own,
// `watch` blocks until that log holds a line to act on, and `stop` ends the
// run and every process it started. They are the one way to run the check
// from a script that works on every platform (maintainer decision,
// 2026-12-17): the launcher they replace was a POSIX shell script whose pid,
// under Windows Git Bash, named the MSYS2 shell and not the run, and whose
// signals never reached the run.
//
// `start` spawns the CLI's own entry (index.mjs) with the check's
// arguments, detached: on POSIX the child leads a process group of its own,
// which every process the check starts joins, so `stop` ends the whole group
// with one signal; on Windows, which has no groups, `stop` ends its tree
// with taskkill. The child's pid is the run's real pid on every platform,
// the one the caller passes back to `watch --pid` and `stop --pid`. The log
// is the child's stderr alone: every line of the run's stream is written
// there (stream.mjs), once, while stdout repeats the summary and the done
// line a foreground caller sees on both streams (index.mjs).
//
// `watch` never returns for the heartbeats a run writes while it works
// (`progress`, `busy`): it returns for the lines an author acts on — a
// failing oracle of the baseline (`baseline fail`), the baseline's decisive
// failing line, `blocked`, each `gap`, and `done` — or, when the run it
// watches has ended without writing `done`, it says so and exits 1. The
// cursor file beside the log keeps the line the next call starts from, so
// lines already returned are never returned again and lines written between
// calls are never skipped. A trailing line the run has not ended stays
// unread (issue #83): the cursor keeps its place until its newline arrives.
// A subcommand holds no run of its own, so a stop ends it at once, with no
// ending to write (unlike a check, whose stop protocol is index.mjs's).
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { parseArgs, usage } from './args.mjs'
import { endRun, Refusal } from './ending.mjs'
import { alive, posix } from './paths.mjs'

// The lines an author acts on, and no heartbeat: a failing oracle's own
// baseline line or the baseline's decisive failing line, `blocked`, each
// `gap`, and `done`. Each kind ends at a space or the line's end, so a word
// that starts like a kind (`doneness`) is no kind.
const actionable =
  /^oracle-gaps: (baseline (fail|\d+ of \d+ oracle files? failed)|blocked|gap|done)( |$)/

/**
 * The actionable lines of `log` at or after 1-based line `fromLine`: every
 * complete newline-terminated line that matches, with its line number,
 * whether a `done` line is among them, and the line the next call starts
 * from — one past the last complete line, and never past a trailing line
 * the run has not ended. A log that does not exist yet (the run has not
 * begun writing) holds nothing; a log that cannot be read for any other
 * reason (it is a directory, or the caller may not read it) is an error the
 * caller can fix, not an empty log.
 */
export function scanLog(log, fromLine) {
  let text = ``
  try {
    text = readFileSync(log, `utf8`)
  } catch (error) {
    // A read that fails for any reason but the log's absence (it is a
    // directory, or the caller may not read it) is the caller's to fix.
    if (error.code !== `ENOENT`) throw error
    // The run has not created the log yet.
  }
  // A line ends at its newline (issue #83): whatever follows the last
  // newline is a line the run may still be writing, so the next scan starts
  // on it, not past it. CRLF ends lines as LF does.
  const rows = text.split(/\r?\n/)
  const complete = rows.length - 1
  const lines = []
  let done = false
  for (let line = Math.max(1, fromLine); line <= complete; line += 1) {
    const row = rows[line - 1]
    if (actionable.test(row)) {
      lines.push({ line, text: row })
      done ||=
        row === `oracle-gaps: done` || row.startsWith(`oracle-gaps: done `)
    }
  }
  return { lines, done, nextLine: Math.max(fromLine, complete + 1) }
}

/**
 * What `watch` does next with one scan of the log: report the actionable
 * lines it found; wait for the log to change when the run it watches, if it
 * knows one, is still alive; or, when that run has ended and the last scan
 * found nothing, look once more before reporting that it ended without
 * `done` — a `done` written as the run died is not missed. A watch that
 * knows no pid (a log with no run to watch) waits for its lines and never
 * reports an exit.
 */
export function decideWatchStep({ found, alive: runAlive, watched }) {
  if (found.length > 0) return { step: `report`, found }
  if (watched === undefined || runAlive) return { step: `wait` }
  return { step: `exited` }
}

/** A positive whole number, as the shape of an option's value. */
const positive = /^[1-9]\d*$/

/** Whether a whole number is one the watch can count: safe to ask of Node. */
const countable = (value) =>
  positive.test(value) && Number.isSafeInteger(Number(value))

/**
 * The options of a subcommand's arguments: `--key`, `--key=value` (the value
 * is what follows the first `=`, so a path may hold one), or `--key value`.
 * A missing value, an empty one, or one that names another option refuses,
 * so a typo cannot quietly turn into a path the caller waits on forever.
 */
function parseOptions(argv, keys, name) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i].replace(/^--/, ``)
    const at = option.indexOf(`=`)
    const key = at === -1 ? option : option.slice(0, at)
    if (!keys.includes(key))
      throw new Refusal(
        `${name} ${argv[i]} is not an option of ${name}`,
        `Use only ${keys.map((key) => `--${key}`).join(`, `)}, as \`oracle-gaps --help\` shows.`,
      )
    const value = at === -1 ? argv[i + 1] : option.slice(at + 1)
    if (value === undefined || value === `` || value.startsWith(`--`))
      throw new Refusal(
        `${name} --${key} has no value`,
        `Give ${name} --${key} a value, as \`oracle-gaps --help\` shows.`,
      )
    if (at === -1) i += 1
    args[key] = value
  }
  return args
}

/**
 * The options of `watch`: the log to read (`--log`, required, the path
 * `start` printed), the pid of the run to watch (`--pid`, optional, the one
 * `start` printed), and the 1-based line to start from (`--from-line`,
 * optional; without it, the log's cursor file). Any other option refuses,
 * so a misspelled one is not silently ignored.
 */
export function parseWatchArgs(argv, cwd = process.cwd()) {
  const args = parseOptions(argv, [`log`, `pid`, `from-line`], `watch`)
  if (args.log === undefined)
    throw new Refusal(
      `watch --log is required`,
      `Pass watch --log the path of the background run's log, the one oracle-gaps start printed.`,
    )
  for (const key of [`pid`, `from-line`])
    if (args[key] !== undefined && !countable(args[key]))
      throw new Refusal(
        `watch --${key} must be a whole number greater than 0 and at most 2^53 - 1, not "${args[key]}"`,
        `Pass watch --${key} a whole number greater than 0 and at most 2^53 - 1, such as --${key} 1.`,
      )
  return {
    log: resolve(cwd, args.log),
    pid: args.pid === undefined ? undefined : Number(args.pid),
    fromLine:
      args[`from-line`] === undefined ? undefined : Number(args[`from-line`]),
  }
}

/**
 * The options of `stop`: the pid of the run to end, the one `start` printed,
 * or the log that names it (`--log`, the path `start` printed, whose pid
 * file beside it records the run), or both — a pid beside a log that names
 * another run refuses, so a copied pid cannot end a stranger's process.
 * One of the two is required. Any other option refuses.
 */
export function parseStopArgs(argv, cwd = process.cwd()) {
  const args = parseOptions(argv, [`pid`, `log`], `stop`)
  if (args.pid === undefined && args.log === undefined)
    throw new Refusal(
      `stop --pid or --log is required`,
      `Pass stop the pid oracle-gaps start printed, or the log it printed, whose pid file names the run.`,
    )
  if (args.pid !== undefined && !countable(args.pid))
    throw new Refusal(
      `stop --pid must be a whole number greater than 0 and at most 2^53 - 1, not "${args.pid}"`,
      `Pass stop --pid a whole number greater than 0 and at most 2^53 - 1, such as --pid 1234.`,
    )
  return {
    pid: args.pid === undefined ? undefined : Number(args.pid),
    log: args.log === undefined ? undefined : resolve(cwd, args.log),
  }
}

/**
 * The options of `start`: the check's own arguments (args.mjs), parsed once
 * in this process so a refusal names its cause before anything starts.
 * Help prints the usage text; `--stop-daemon` is another command's and
 * refuses. The working directory is `parseArgs`'s own (its default), not a
 * second one here: a caller that gives none means the process's directory
 * either way.
 */
export function parseStartArgs(argv) {
  const options = parseArgs(argv)
  if (options.stop)
    throw new Refusal(
      `start --stop-daemon begins a check, it does not end a daemon`,
      `Drop --stop-daemon: end a daemon with oracle-gaps --stop-daemon, a background check with oracle-gaps stop.`,
    )
  return options
}

/**
 * The line the next watch starts from: the `--from-line` it was given when
 * that is a positive whole number Node can count, else the line the cursor
 * file names, else 1 — a watch that has never reported starts at the log's
 * first line, and a damaged cursor (no file, an empty file, a number past
 * what can be counted) falls back to it rather than skipping lines.
 */
export function resumeLine(fromLine, text) {
  if (Number.isSafeInteger(fromLine) && fromLine >= 1) return fromLine
  if (typeof text !== `string`) return 1
  const named = text.trim()
  if (!countable(named)) return 1
  return Number(named)
}

/**
 * Signals the process tree of `pid`: its process group on POSIX, where the
 * run's workers are members. win32 has no groups and no signal a process can
 * be sent to end its tree, so there taskkill ends it, and signal 0 asks
 * whether the process runs. False when no process is left.
 */
export function signalTree(pid, signal) {
  if (process.platform !== `win32`) {
    try {
      process.kill(-pid, signal)
      return true
    } catch {
      return false
    }
  }
  if (signal === 0) return alive(pid)
  return (
    spawnSync(`taskkill`, [`/T`, `/F`, `/PID`, String(pid)], {
      stdio: `ignore`,
    }).status === 0
  )
}

/**
 * Starts a gap check detached, with its stderr in a log of its own, and
 * prints its pid and the log's path once it runs: the caller hands both back
 * to `watch` and `stop`. The child runs the CLI's own entry with the
 * arguments the caller gave, so it parses and runs exactly as a foreground
 * check does, and its own refusal and error endings land in the log. On
 * POSIX `detached` puts it at the head of a process group of its own, which
 * every process the check starts joins and which `stop` signals as a whole;
 * on Windows, `stop` ends its tree with taskkill. A run through the daemon
 * (`--daemon`) writes its lines only when the daemon replies at the end, so
 * its watch reports everything at once.
 */
async function startCommand(argv) {
  const options = parseStartArgs(argv)
  if (options.help) {
    console.log(usage)
    return 0
  }
  // A directory of its own under the OS temp directory, so two runs never
  // share a log (the same rule as a run's output, 2026-11-10) and nothing is
  // left in the repository.
  const log = join(mkdtempSync(join(tmpdir(), `oracle-gaps-`)), `log`)
  const fd = openSync(log, `a`)
  let child
  try {
    child = spawn(
      process.execPath,
      [fileURLToPath(new URL(`./index.mjs`, import.meta.url)), ...argv],
      { detached: true, stdio: [`ignore`, `ignore`, fd] },
    )
  } finally {
    closeSync(fd)
  }
  child.unref()
  // The started line names the run only once it runs: a spawn that cannot
  // start ends with its error ending, never with a pid it never had.
  try {
    await new Promise((run, fail) => {
      child.once(`spawn`, run)
      child.once(`error`, fail)
    })
  } catch (error) {
    const ending = endRun(error)
    process.stderr.write(ending.stderr)
    process.stdout.write(`${ending.done}\n`)
    return ending.exitCode
  }
  // The run's own pid, recorded beside its log: `stop --log` names the run
  // by it, and refuses a pid that is not this run's.
  writeFileSync(`${log}.pid`, `${child.pid}\n`)
  console.log(`oracle-gaps: started pid=${child.pid} log=${posix(log)}`)
  return 0
}

/**
 * The pid a run's `start` recorded beside its log, or nothing: the authority
 * `stop --log` names the run by.
 */
function readPidFile(pidFile) {
  try {
    const text = readFileSync(pidFile, `utf8`).trim()
    return countable(text) ? Number(text) : undefined
  } catch {
    return undefined
  }
}

/**
 * What ends one wait for the log to change: a change of the log (fs.watch,
 * when the platform gives it for that path), a watcher that fails (no
 * watcher can be held, on a platform that limits them), or a tick every
 * 500 ms — the backstop for a log that does not exist yet, for a platform
 * that reports no event, and for the pid, which the step after the wait
 * reads again. The tick is one blocked process reading a file, not an agent
 * woken on a timer: the caller waits on this process, and its own next turn
 * begins when the process ends.
 */
function nextChange(log) {
  return new Promise((finish) => {
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      clearInterval(tick)
      try {
        watcher?.close()
      } catch {
        // The watcher is already gone.
      }
      finish()
    }
    let watcher
    try {
      watcher = watch(log, end)
      watcher.on(`error`, end)
    } catch {
      // No log yet (or a platform that will not watch it): the tick takes
      // the wait around again, and the next attempt re-arms the watcher.
    }
    const tick = setInterval(end, 500)
  })
}

/**
 * What the watch does with a log it can read and a run it may watch, over
 * the reads and the liveness it is given (the plan behind `watchCommand`):
 * report the actionable lines of the first read that finds them; wait and
 * read again from the line after the last one the previous read completed
 * while nothing is found and the run, when one is named, is alive; and when
 * that run has ended with nothing found, read once more — at the same line,
 * for the log changed after the last read — before reporting the exit, so a
 * `done` written as the run died is not missed. A watch that names no run
 * waits for its lines and never reports an exit.
 */
export async function planWatch({ scan, wait, isAlive, pid, fromLine }) {
  let line = fromLine
  let seen = scan(line)
  for (;;) {
    const step = decideWatchStep({
      found: seen.lines,
      alive: pid === undefined || isAlive(pid),
      watched: pid,
    })
    if (step.step === `report`)
      return { code: 0, lines: seen.lines, nextLine: seen.nextLine }
    if (step.step === `wait`) {
      // The read found nothing at or after its line, so the next one may
      // start after the lines it completed.
      line = seen.nextLine
      await wait()
      seen = scan(line)
      continue
    }
    const last = scan(line)
    if (last.lines.length > 0)
      return { code: 0, lines: last.lines, nextLine: last.nextLine }
    return {
      code: 1,
      lines: [],
      nextLine: last.nextLine,
      exitedWithoutDone: true,
    }
  }
}

/** The text of a cursor file, or nothing when there is none. */
function readCursor(cursorFile) {
  try {
    return readFileSync(cursorFile, `utf8`)
  } catch {
    return undefined
  }
}

/**
 * Keeps the next line in the log's cursor file: a cursor that cannot be
 * written costs its resume (the caller can pass `--from-line`), never the
 * report itself.
 */
function keepCursor(cursorFile, nextLine) {
  try {
    writeFileSync(cursorFile, `${nextLine}\n`)
  } catch {
    // The report stands without it.
  }
}

/**
 * Blocks until the log holds an actionable line at or after the line the
 * cursor file names (or `--from-line`), or the run (`--pid`) ends, and
 * prints each line it found with its number. Never returns for `progress`
 * or `busy`: those are heartbeats, not results. A log that cannot be read,
 * though the run it names may still write it, refuses.
 */
async function watchCommand(argv) {
  const { log, pid, fromLine } = parseWatchArgs(argv)
  const cursorFile = `${log}.cursor`
  const line = resumeLine(fromLine, readCursor(cursorFile))
  let plan
  try {
    plan = await planWatch({
      scan: (at) => scanLog(log, at),
      wait: () => nextChange(log),
      isAlive: alive,
      pid,
      fromLine: line,
    })
  } catch (error) {
    if (error?.code === `EISDIR`)
      throw new Refusal(
        `watch --log ${posix(log)} is a directory`,
        `Pass watch --log the path of the background run's log, a file, the one oracle-gaps start printed.`,
      )
    if (error?.code === `EACCES`)
      throw new Refusal(
        `watch --log ${posix(log)} cannot be read`,
        `Pass watch --log a readable log, the one oracle-gaps start printed.`,
      )
    throw error
  }
  for (const found of plan.lines) console.log(`${found.line}: ${found.text}`)
  keepCursor(cursorFile, plan.nextLine)
  if (plan.exitedWithoutDone) {
    process.stderr.write(`oracle-gaps: watch exited without done\n`)
    return 1
  }
  return 0
}

/**
 * Ends the background run by its pid or by its log, with its whole tree,
 * and waits for the tree to end: a stop that says `stopped` has stopped. A
 * pid given beside a log that names another run refuses, so a copied pid
 * cannot end a stranger's process; a log whose pid file is gone or names
 * nothing countable refuses. A run that already ended is a success —
 * `stop` is the caller's way to give up on a run, and a run that is gone
 * needs no giving up on. A pid that runs but cannot be signalled (another
 * user's process, or one this run never was) fails, rather than reporting
 * a stop that did not happen.
 */
async function stopCommand(argv) {
  const { pid: named, log } = parseStopArgs(argv)
  let pid = named
  if (log !== undefined) {
    const recorded = readPidFile(`${log}.pid`)
    if (recorded === undefined)
      throw new Refusal(
        `stop --log ${posix(log)} names no run`,
        `Pass stop the log oracle-gaps start printed, whose pid file beside it names the run.`,
      )
    if (pid === undefined) pid = recorded
    else if (pid !== recorded)
      throw new Refusal(
        `stop --pid ${pid} is not the run of ${posix(log)}, which is pid ${recorded}`,
        `Stop that run with --pid ${recorded}, or drop --log.`,
      )
  }
  const signalled = signalTree(pid, `SIGTERM`)
  // The signal is async; the run ends its own tree within its stop grace
  // (index.mjs), and this wait only sees it done.
  for (let waited = 0; alive(pid) && waited < 3000; waited += 100)
    await new Promise((resolve) => setTimeout(resolve, 100))
  if (!alive(pid)) {
    console.log(`oracle-gaps: stopped pid=${pid}`)
    return 0
  }
  if (signalled)
    process.stderr.write(`oracle-gaps: stop pid=${pid} still runs after 3 s\n`)
  else
    process.stderr.write(
      `oracle-gaps: stop cannot signal pid=${pid}: it runs, but it is not this run\n`,
    )
  return 1
}

/**
 * Runs one background subcommand of the CLI (index.mjs dispatches here
 * before a check's own path) and exits with its code: 0 for a report, 1 when
 * a watched run ended without `done` or a stop did not end its run, 2 for a
 * refusal (the same `refused:`/`fix:` block a check's arguments print), 3
 * for a bug in this code — never a bare stack trace (ending.mjs). A stop
 * ends a subcommand at once, with no ending to write: unlike a check, it
 * holds no run to end first.
 */
export async function runSubcommand(name, argv) {
  const stop = (signal) => process.exit(128 + SIGNALS[signal])
  process.on(`SIGINT`, stop)
  process.on(`SIGTERM`, stop)
  try {
    const code =
      name === `start`
        ? await startCommand(argv)
        : name === `watch`
          ? await watchCommand(argv)
          : await stopCommand(argv)
    process.exitCode = code
  } catch (error) {
    // The same ending a check's own arguments print (ending.mjs): the block
    // on stderr, the done line last on both streams.
    const ending = endRun(error)
    process.stderr.write(ending.stderr)
    process.stdout.write(`${ending.done}\n`)
    process.exitCode = ending.exitCode
  }
}

// The exit code a stop names (the same numbers a check's stop takes).
const SIGNALS = { SIGINT: 2, SIGTERM: 15 }
