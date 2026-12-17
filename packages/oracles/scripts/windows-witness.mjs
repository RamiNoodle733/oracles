// Windows witnesses for the gap CLI and the framework's replay lines. Each
// subcommand is one check that CI runs on windows-latest, and each exits
// non-zero when the check fails. Node runs them on every platform.
//
//   node scripts/windows-witness.mjs done <stdout> <stderr> <exit-code>
//     The done line (P10): each stream has exactly one `oracle-gaps: done`
//     line, and it is the stream's last line; its status matches the exit
//     code (completed 0, refused 2, error 3, a stop 130 or 143).
//
//   node scripts/windows-witness.mjs replay <vitest-output> <dir>
//     Every printed command in a failing property's output: each `Replay` and
//     `Rerun` line for PowerShell and for cmd. Each PowerShell line runs in
//     pwsh and in Windows PowerShell 5.1 (powershell.exe), each cmd line in
//     cmd. A line must reproduce the failure, except a cmd line that says cmd
//     has no form for its name (a word with a double quote, `%`, or `!`). Each
//     line runs as printed (here `npx --no -- oracle-replay`, since no package
//     manager runs the fixture), from <dir>, which the witness makes a project
//     with the package's bin, as an install does. A
//     run whose output has no per-shell line for a failure fails.
//
//   node scripts/windows-witness.mjs stop <dir> <cli-args...>
//     One stop: the CLI runs with the test-only hook ORACLE_GAPS_TEST_STOP, and
//     the witness writes that file on the CLI's first stderr line (its progress
//     streams there; stdout gets the summary only at the end). The run must end
//     with its stopped line on both streams and exit 130 (SIGINT). A run that
//     completes first, or ends with another line or code, fails.
//
//   node scripts/windows-witness.mjs background <dir>
//     The background subcommands (watch.mjs), which replaced a POSIX-only
//     launcher whose pid, under Windows Git Bash, named the MSYS2 shell and
//     not the run. A watch with no --log refuses (exit 2, its refused block
//     and done line), and a watch whose --log is a directory refuses rather
//     than waiting forever. start runs a check of a fixture package (<dir>,
//     which the witness writes into the repository) detached, printing its
//     pid and its log's path once it runs; watch blocks until the log's done
//     completed line, prints it with its line number and exits 0; stop ends
//     a second run and every process it started, and the run must be gone
//     within its stop grace and a margin, after which a watch of it returns
//     telling the truth: with the run's done line (exit 0, its own ending,
//     whether it stopped gracefully or completed first) or saying the run
//     ended without done (exit 1, a forceful taskkill on Windows, which
//     writes no ending). A watch that does not return fails. Node runs this
//     witness on every platform: CI runs it on windows-latest and on the
//     POSIX shard, so both halves of the launcher's replacement are seen.
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL(`.`, import.meta.url))
const cli = resolve(here, `../oracle-gaps/index.mjs`)
const [command, ...args] = process.argv.slice(2)

const fail = (message) => {
  console.error(`windows-witness ${command}: ${message}`)
  process.exitCode = 1
}

// A watch that must return on its own: its collected streams and exit, or
// nothing when, past `ms`, it still runs (a watch that hangs).
const bounded = (child, ms = 300_000) => {
  const collected = new Promise((resolve) => {
    let stdout = ``
    let stderr = ``
    child.stdout.on(`data`, (chunk) => {
      stdout += chunk
    })
    child.stderr.on(`data`, (chunk) => {
      stderr += chunk
    })
    child.on(`close`, (code) => resolve({ status: code, stdout, stderr }))
  })
  const timed = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    timer.unref()
  })
  return Promise.race([collected, timed]).finally(() => {
    child.kill()
  })
}

// The done status each exit code names (P10).
const statusOf = { completed: 0, refused: 2, error: 3 }
const exitCodeOf = (status) => {
  if (status in statusOf) return statusOf[status]
  return undefined
}

function doneLinesOf(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`oracle-gaps: done `))
}

function checkDone(stream, text, exitCode) {
  const lines = text.split(/\r?\n/).filter((line) => line !== ``)
  const done = doneLinesOf(text)
  if (done.length !== 1)
    return `${stream}: ${done.length} done lines, want exactly 1`
  if (!lines.at(-1).startsWith(`oracle-gaps: done `))
    return `${stream}: the done line is not the last line`
  const status = done[0].slice(`oracle-gaps: done `.length).split(/[ ,]/)[0]
  // A stop names no exit status of its own: it ends with 130 or 143.
  const want = exitCodeOf(status)
  const ok =
    want === undefined ? [130, 143].includes(exitCode) : want === exitCode
  return ok ? undefined : `${stream}: done ${status} but exit code ${exitCode}`
}

// The stop's own line (law #57): one done line, last, `done stopped (SIGINT)`,
// and exit 130.
function checkStop(stream, text, exitCode) {
  const lines = text.split(/\r?\n/).filter((line) => line !== ``)
  const done = doneLinesOf(text)
  if (done.length !== 1)
    return `${stream}: ${done.length} done lines, want exactly 1`
  if (done[0] !== `oracle-gaps: done stopped (SIGINT)`)
    return `${stream}: the done line is ${JSON.stringify(done[0])}, not a SIGINT stop`
  if (lines.at(-1) !== done[0])
    return `${stream}: the done line is not the last line`
  return exitCode === 130 ? undefined : `${stream}: exit ${exitCode}, want 130`
}

if (command === `done`) {
  const [stdoutFile, stderrFile, code] = args
  const exitCode = Number(code)
  const problems = [
    checkDone(`stdout`, readFileSync(stdoutFile, `utf8`), exitCode),
    checkDone(`stderr`, readFileSync(stderrFile, `utf8`), exitCode),
  ].filter(Boolean)
  if (problems.length > 0) fail(problems.join('; '))
  else console.log(`done line ok on both streams, exit ${exitCode}`)
} else if (command === `replay`) {
  // Every printed command of a failing property: the Replay and Rerun lines for
  // PowerShell and for cmd. Each PowerShell line runs in pwsh and in Windows
  // PowerShell 5.1; each cmd line runs in cmd. A cmd line that says cmd has no
  // form (an environment value with `"`, `%`, or `!`) is the only line that may
  // not run. Every failing unit must print its line, and each Replay line's
  // ORACLE_PROPERTY and ORACLE_UNIT must be exactly a failing unit's names.
  const [outputFile, dir] = args
  const output = readFileSync(outputFile, `utf8`).replace(/\x1b\[[0-9;]*m/g, ``)
  const lines = output.split(/\r?\n/)
  const after = (label) =>
    lines
      .filter((text) => text.includes(label))
      .map((text) => text.slice(text.indexOf(label) + label.length))
  // Vitest repeats a failing unit's error text, so its replay lines repeat too:
  // each distinct line counts once, in the order it first printed.
  // Each printed PowerShell line pairs with the cmd line that follows it (the
  // framework prints the two together). A random unit's violation prints its
  // replay under the Rerun label too, so a line is a replay when it carries the
  // ORACLE_ variables; a line without them is a rerun. Both run as printed.
  // Each distinct PowerShell line counts once.
  const pairs = []
  const seen = new Set()
  lines.forEach((text, at) => {
    const head = text.match(/(Replay|Rerun) \(PowerShell\): (.*)$/)
    if (head === null || seen.has(head[2])) return
    seen.add(head[2])
    const cmdAt = lines.findIndex(
      (other, j) =>
        j > at &&
        j <= at + 6 &&
        new RegExp(`${head[1]} \\(cmd\\): `).test(other),
    )
    const cmd =
      cmdAt < 0
        ? undefined
        : lines[cmdAt].replace(new RegExp(`^.*${head[1]} \\(cmd\\): `), ``)
    pairs.push({
      kind: head[1],
      ps: head[2],
      cmd,
      replay: head[2].includes(`$env:`),
    })
  })
  const replayPs = pairs.filter((pair) => pair.replay).map((pair) => pair.ps)
  const replayCmd = pairs.filter((pair) => pair.replay).map((pair) => pair.cmd)
  const rerunPs = pairs.filter((pair) => !pair.replay).map((pair) => pair.ps)
  const rerunCmd = pairs.filter((pair) => !pair.replay).map((pair) => pair.cmd)
  // The failing units, as vitest prints them: `FAIL <file> > <property> > <unit>`.
  const failing = new Map()
  for (const text of lines) {
    const match = text.match(
      /FAIL\s+\S+ > (.*?) > ((?:random seed: |fixed seed \d+: ).*)$/,
    )
    if (match)
      failing.set(`${match[1]}\0${match[2]}`, {
        property: match[1],
        unit: match[2],
      })
  }
  // The PowerShell value of $env:NAME='...', decoded: a doubled quote (of any
  // PowerShell single-quote character) is that character.
  const decodePs = (line, name) => {
    const head = `$env:${name}='`
    const at = line.indexOf(head)
    if (at < 0) return undefined
    let value = ``
    for (let i = at + head.length; i < line.length; i += 1) {
      const c = line[i]
      if (/['\u2018\u2019\u201A\u201B]/.test(c)) {
        if (line[i + 1] === c) {
          value += c
          i += 1
          continue
        }
        return value
      }
      value += c
    }
    return undefined
  }
  // The cmd value of set "NAME=value". A value with a double quote, `%`, or `!`
  // has no cmd form, so its line says so and no set line is decoded.
  const decodeSet = (line, name) => {
    const match = line.match(new RegExp(`set "${name}=([^"]*)" &&`))
    return match === null ? undefined : match[1]
  }
  // The line a cmd line prints when its words have no cmd form.
  const noForm = `use the PowerShell line for this name`
  // <dir> is a project with the package's bin, as an install makes it, so
  // `npx --no -- oracle-replay` finds the command and downloads nothing: npm
  // writes a shell, a cmd and a PowerShell shim.
  const bin = resolve(here, `../oracle-replay/index.mjs`)
  writeFileSync(
    join(dir, `package.json`),
    `{ "name": "ci-replay", "private": true }\n`,
  )
  mkdirSync(join(dir, `node_modules`, `.bin`), { recursive: true })
  writeFileSync(
    join(dir, `node_modules`, `.bin`, `oracle-replay`),
    `#!/bin/sh\nexec node "${bin}" "$@"\n`,
  )
  writeFileSync(
    join(dir, `node_modules`, `.bin`, `oracle-replay.cmd`),
    `@node "${bin}" %*\r\n`,
  )
  writeFileSync(
    join(dir, `node_modules`, `.bin`, `oracle-replay.ps1`),
    `& node "${bin}" @args\r\nexit $LASTEXITCODE\r\n`,
  )
  // The package's own binaries are on the PATH too.
  const env = {
    ...process.env,
    PATH: [
      resolve(here, `../node_modules/.bin`),
      join(dir, `node_modules`, `.bin`),
      process.env.PATH,
    ].join(delimiter),
  }
  const runIn = (shell, line) => {
    // PowerShell reads the line from stdin (`-Command -`), as a typed line
    // arrives: an argument would pass through Node's quoting. cmd reads its line
    // as it is (verbatim arguments).
    if (shell === `cmd`)
      return spawnSync(`cmd`, [`/d`, `/s`, `/c`, line], {
        cwd: dir,
        env,
        encoding: `utf8`,
        windowsVerbatimArguments: true,
      })
    return spawnSync(
      shell === `pwsh` ? `pwsh` : `powershell.exe`,
      // The execution policy is the machine's, not the line's: a client
      // Windows refuses npm's .ps1 shims by default.
      [`-NoProfile`, `-ExecutionPolicy`, `Bypass`, `-Command`, `-`],
      {
        cwd: dir,
        env,
        encoding: `utf8`,
        input: line,
      },
    )
  }
  const reproduces = (result) =>
    result.status !== 0 &&
    /violated|failed/.test(`${result.stdout}${result.stderr}`)
  // Every line runs as printed: a Rerun line is a whole command too.
  const failures = []
  let checked = 0
  // The -t argument of a PowerShell line, decoded (a PowerShell single-quoted
  // value): the coarse filter a Rerun line applies to test names.
  const tArgument = (line) => {
    const at = line.indexOf(`-t '`)
    if (at < 0) return undefined
    return decodePs(`$env:X='${line.slice(at + 4)}`, `X`)
  }
  // The failing fixed units a Rerun line's filter selects, by exact full name,
  // and whose own FAIL line its output must show.
  const rerunTargets = (line) => {
    const pattern = tArgument(line)
    if (pattern === undefined) return undefined
    let filter
    try {
      filter = new RegExp(pattern)
    } catch {
      return undefined
    }
    return [...failing.values()].filter(
      (f) =>
        f.unit.startsWith(`fixed seed `) &&
        filter.test(`${f.property} > ${f.unit}`),
    )
  }
  const runEach = (name, psLines, cmdLines, prefix) => {
    psLines.forEach((line, i) => {
      const targets = name === `Rerun` ? rerunTargets(line) : undefined
      if (name === `Rerun` && (targets === undefined || targets.length === 0)) {
        failures.push(`Rerun ${i + 1} selects no failing fixed unit: ${line}`)
        return
      }
      // A target's own FAIL line, whole: it must end the line, so `generated2`
      // does not satisfy `generated`. Vitest colors its output, so the color codes
      // are removed first, and the names are regular-expression escaped.
      const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)
      const shownBy = (result) => {
        if (targets === undefined) return true
        const text = `${result.stdout}${result.stderr}`.replace(
          /\x1b\[[0-9;]*m/g,
          ``,
        )
        return targets.every((f) =>
          new RegExp(
            `FAIL\\s+\\S+ > ${escapeRe(f.property)} > ${escapeRe(f.unit)}$`,
            `m`,
          ).test(text),
        )
      }
      for (const shell of [`pwsh`, `powershell`]) {
        checked += 1
        const result = runIn(shell, `${prefix}${line}`)
        if (!reproduces(result) || !shownBy(result))
          failures.push(
            `${name} ${i + 1} did not reproduce in ${shell} (exit ${result.status}: ${`${result.stderr}${result.stdout}`.trim().slice(0, 400)}): ${line}`,
          )
      }
      const cmdLine = cmdLines[i]
      if (cmdLine === undefined) {
        failures.push(`${name} ${i + 1} has no cmd line`)
        return
      }
      if (cmdLine === noForm) return
      checked += 1
      const result = runIn(`cmd`, `${prefix}${cmdLine}`)
      if (!reproduces(result) || !shownBy(result))
        failures.push(`${name} ${i + 1} did not reproduce in cmd: ${cmdLine}`)
    })
  }
  // Every failing unit is covered by a printed replay whose ORACLE_PROPERTY and
  // ORACLE_UNIT decode to exactly its names: a random unit by its own unit name,
  // a fixed unit by the random unit it replays (`random seed: <name>`).
  const replayNames = new Set(
    replayPs.map(
      (line) =>
        `${decodePs(line, `ORACLE_PROPERTY`)}\0${decodePs(line, `ORACLE_UNIT`)}`,
    ),
  )
  for (const f of failing.values()) {
    const unit = f.unit.startsWith(`random seed: `)
      ? f.unit
      : `random seed: ${f.unit.replace(/^fixed seed \d+: /, ``)}`
    if (!replayNames.has(`${f.property}\0${unit}`))
      failures.push(
        `no printed replay names the failing unit ${JSON.stringify([f.property, f.unit])}`,
      )
  }
  // A Replay line's cmd line sets the same names.
  replayPs.forEach((line, i) => {
    const property = decodePs(line, `ORACLE_PROPERTY`)
    const unit = decodePs(line, `ORACLE_UNIT`)
    const cmdLine = replayCmd[i]
    if (cmdLine !== undefined && cmdLine !== noForm) {
      const cmdProperty = decodeSet(cmdLine, `ORACLE_PROPERTY`)
      const cmdUnit = decodeSet(cmdLine, `ORACLE_UNIT`)
      if (cmdProperty !== property || cmdUnit !== unit)
        failures.push(
          `Replay ${i + 1}: cmd names ${JSON.stringify([cmdProperty, cmdUnit])}, PowerShell ${JSON.stringify([property, unit])}`,
        )
    }
  })
  if (replayPs.length + rerunPs.length === 0)
    fail(`the failure printed no PowerShell replay or rerun line`)
  else {
    runEach(`Replay`, replayPs, replayCmd, ``)
    runEach(`Rerun`, rerunPs, rerunCmd, ``)
    if (failures.length > 0) fail(failures.join(`; `).slice(0, 1500))
    else
      console.log(
        `${checked} printed commands reproduce the failure (PowerShell 7, Windows PowerShell 5.1, cmd)`,
      )
  }
} else if (command === `background`) {
  // The background subcommands, on the platform whose shell broke the
  // launcher they replace. The fixture is a package of one passing oracle
  // (its framework from the built dist, as an install serves it), so a
  // check of it completes in seconds.
  const [dir] = args
  const run = (subcommand, ...subArgs) =>
    spawnSync(process.execPath, [cli, subcommand, ...subArgs], {
      encoding: `utf8`,
    })
  // A watch with no --log refuses, as a check's own arguments do, and a
  // log that is a directory is refused, not waited on forever.
  const refused = run(`watch`)
  mkdirSync(join(dir, `log-as-directory`), { recursive: true })
  const notALog = run(`watch`, `--log`, join(dir, `log-as-directory`))
  const refusedProblems = [
    refused.status !== 2 ? `watch exited ${refused.status}, want 2` : undefined,
    /^refused: watch --log is required$/m.test(refused.stderr)
      ? undefined
      : `the refusal does not name --log`,
    checkDone(`stdout`, refused.stdout, refused.status),
    checkDone(`stderr`, refused.stderr, refused.status),
    notALog.status !== 2
      ? `watch of a directory exited ${notALog.status}, want 2`
      : undefined,
    /is a directory/.test(notALog.stderr)
      ? undefined
      : `the directory refusal does not say so: ${notALog.stderr}`,
  ].filter(Boolean)
  // Whether a pid still runs, and whether it ends within `ms` of a stop (the
  // witness's own check, so a stop that reports success is seen true).
  const runsNow = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error.code === `EPERM`
    }
  }
  const endsWithin = async (pid, ms) => {
    for (let waited = 0; runsNow(pid) && waited < ms; waited += 100)
      await new Promise((resolve) => setTimeout(resolve, 100))
    return !runsNow(pid)
  }
  // The fixture package, written into the repository (the oracle's framework
  // and fast-check resolve from its node_modules, as .ci-replay's do).
  mkdirSync(dir, { recursive: true })
  rmSync(join(dir, `src`), { recursive: true, force: true })
  rmSync(join(dir, `tests`), { recursive: true, force: true })
  writeFileSync(
    join(dir, `package.json`),
    `{ "name": "ci-background", "private": true }\n`,
  )
  writeFileSync(
    join(dir, `vitest.config.mjs`),
    `export default { test: { include: ['tests/**/*.test.ts'], environment: 'node', coverage: { enabled: false } } }\n`,
  )
  mkdirSync(join(dir, `tests`), { recursive: true })
  mkdirSync(join(dir, `src`), { recursive: true })
  writeFileSync(
    join(dir, `tests`, `one.property.test.ts`),
    `import fc from 'fast-check'
import { differs, oracleProperty, pass } from '../../packages/oracles/dist/esm/index.js'

oracleProperty({
  id: 'one',
  owns: ['src/x.ts'],
  law: {
    statement: 'x is x',
    authority: 'the CI witness for the background subcommands',
    limits: 'integers 0 to 9',
  },
  histories: {
    arbitrary: fc.integer({ min: 0, max: 9 }),
    runs: 10,
    fixedSeeds: [1],
    states: [],
    measured: [],
  },
  model: (x: number) => x,
  driver: (x: number, observe: (checkpoint: string, value: unknown) => void) => {
    observe('x', x)
  },
  check: (
    x: number,
    trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
    expected: number,
  ) =>
    differs(
      'x',
      'one',
      trace.find((row) => row.checkpoint === 'x')?.value,
      expected,
    ) ?? pass,
})
`,
  )
  writeFileSync(join(dir, `src`, `x.ts`), `export const x = (n: number) => n\n`)
  // start: one line, the run's pid and its log's path.
  const started = run(
    `start`,
    `--package`,
    dir,
    `--source`,
    `src/x.ts`,
    `--config`,
    `vitest.config.mjs`,
    `--contexts`,
    `1`,
  )
  const head = started.stdout.match(
    /^oracle-gaps: started pid=(\d+) log=(.*)$/m,
  )
  const startedProblems = [
    started.status !== 0
      ? `start exited ${started.status}: ${started.stderr}`
      : undefined,
    head === null
      ? `start printed no started line: ${started.stdout}`
      : undefined,
  ].filter(Boolean)
  // watch, bounded: it must return on its own, with the done line.
  const problems = [...refusedProblems, ...startedProblems]
  if (problems.length === 0) {
    const [, pidText, log] = head
    const watched = await bounded(
      spawn(process.execPath, [cli, `watch`, `--log`, log, `--pid`, pidText], {
        stdio: [`ignore`, `pipe`, `pipe`],
      }),
    )
    const watchProblems = [
      watched === undefined ? `watch did not return` : undefined,
      watched?.status !== 0
        ? `watch exited ${watched?.status}, want 0`
        : undefined,
      /^\d+: oracle-gaps: done completed,/m.test(watched?.stdout ?? ``)
        ? undefined
        : `watch printed no done completed line: ${watched?.stdout ?? ``}`,
    ].filter(Boolean)
    problems.push(...watchProblems)
    // stop: a second run, ended by its pid with its whole tree.
    const second = run(
      `start`,
      `--package`,
      dir,
      `--source`,
      `src/x.ts`,
      `--config`,
      `vitest.config.mjs`,
      `--contexts`,
      `1`,
    )
    const secondHead = second.stdout.match(
      /^oracle-gaps: started pid=(\d+) log=(.*)$/m,
    )
    if (second.status !== 0 || secondHead === null) {
      problems.push(`the second start failed: ${second.stdout}${second.stderr}`)
    } else {
      const [, pid2, log2] = secondHead
      // By the log, which names the run by the pid start recorded beside
      // it: a copied pid cannot end a stranger's process.
      const stopped = run(`stop`, `--log`, log2)
      if (stopped.status !== 0)
        problems.push(`stop exited ${stopped.status}, want 0`)
      // A stop that says stopped has stopped: the run ends within its stop
      // grace and a margin, whatever the watch finds in the log after it.
      if (!(await endsWithin(Number(pid2), 8000)))
        problems.push(`the stopped run's tree still runs after 8 s`)
      // The watch of it returns and tells the truth: with a done line (the
      // run's own ending, whether it stopped gracefully or completed before
      // the stop landed) and exit 0, or with the ended-without-done report
      // and exit 1 (a forceful taskkill writes no ending).
      const after = await bounded(
        spawn(process.execPath, [cli, `watch`, `--log`, log2, `--pid`, pid2], {
          stdio: [`ignore`, `pipe`, `pipe`],
        }),
      )
      if (after === undefined)
        problems.push(`the watch of the stopped run did not return`)
      else if (!(
        (after.status === 0 &&
          /^\d+: oracle-gaps: done /m.test(after.stdout)) ||
        (after.status === 1 && /exited without done/.test(after.stderr))
      ))
        problems.push(
          `the watch of the stopped run exited ${after.status} (stdout ${JSON.stringify(after.stdout)}, stderr ${JSON.stringify(after.stderr)})`,
        )
    }
  }
  if (problems.length > 0) fail(problems.join('; ').slice(0, 1500))
  else
    console.log(
      `background subcommands ok: two refusals, a watched run to its done completed line, and a stopped run`,
    )
} else if (command === `stop`) {
  // The stop is the CLI's test-only hook (ORACLE_GAPS_TEST_STOP): a file that
  // appears takes the same stop as a SIGINT. Node on Windows cannot deliver a
  // Ctrl+C from a non-console parent, and child.kill('SIGINT') there is
  // TerminateProcess, a limit like SIGKILL, so no line is owed for it.
  const [dir, ...cliArgs] = args
  // Absolute: the CLI runs with `dir` as its cwd, so a relative name is read
  // from `dir/dir/...` and the stop never lands (review F1).
  const stopFile = resolve(dir, `.stop-requested`)
  rmSync(stopFile, { force: true })
  const child = spawn(process.execPath, [cli, ...cliArgs], {
    cwd: dir,
    env: { ...process.env, ORACLE_GAPS_TEST_STOP: stopFile },
    stdio: [`ignore`, `pipe`, `pipe`],
  })
  let stdout = ``
  let stderr = ``
  // The stop lands on an event, not a clock: the CLI's first live line. Its
  // progress lines stream on stderr as the run goes; stdout gets the done
  // summary only at the end (measured, 2026-11-14), so stdout is no start
  // marker. A run that ends before its first line is a failure.
  let requested = false
  child.stdout.on(`data`, (chunk) => {
    stdout += chunk
  })
  child.stderr.on(`data`, (chunk) => {
    stderr += chunk
    if (!requested) {
      requested = true
      writeFileSync(stopFile, ``)
    }
  })
  child.on(`close`, (code, signal) => {
    if (!requested) {
      fail(
        `the run ended before the stop landed (exit ${code}, signal ${signal})`,
      )
      return
    }
    // A stop must end with its stopped line on both streams, and exit 130
    // (SIGINT). A completed run is no stop, however its done line reads.
    const problems = [
      checkStop(`stdout`, stdout, code),
      checkStop(`stderr`, stderr, code),
    ].filter(Boolean)
    if (problems.length > 0)
      fail(
        `the stop did not end with its stopped line on both streams and exit 130 (signal ${signal}, exit ${code}): ${problems.join('; ')}`,
      )
    else
      console.log(
        `stop outcome (a): stopped line on both streams, exit ${code}`,
      )
  })
} else {
  fail(`unknown command ${command}`)
}
