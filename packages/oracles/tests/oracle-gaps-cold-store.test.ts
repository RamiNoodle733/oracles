// A cold gap check (no daemon) uses the same on-disk evidence store as the
// daemon, in the same state directory, so a repeated cold check is
// incremental too. These laws hold for the cold path:
//
// - a cold store keeps no unit object: it serializes what it is given and
//   reads through to the disk store, so a cold run's entries are not retained;
// - a cold run resets a store it finds corrupt only under the package's lock,
//   which a live daemon holds: otherwise it runs without reuse, and says so on
//   one note line (without node:sqlite it runs without reuse, silently);
// - a flush that waits on another process's write lock waits (busy timeout),
//   and does not fail the store;
// - `--no-store` makes a cold run compute every unit (the reference of
//   incremental equals cold), and it is refused with `--daemon`;
// - a second unchanged cold run reuses the evidence of the first.
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'
import { socketOf, stateDirOf, storedUnits } from '../oracle-gaps/evidence.mjs'
import { realPathOf as cliPathOf } from '../oracle-gaps/paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, `..`)
const cli = join(root, `oracle-gaps`, `index.mjs`)
// Whether this Node has node:sqlite. Without it a cold run is memory-only by
// design (D-A), so a law of reuse or of a corrupt store is not tested there
// (review CR-9); the fallback test runs instead.
const hasSqlite = (() => {
  try {
    createRequire(import.meta.url)(`node:sqlite`)
    return true
  } catch {
    return false
  }
})()
// The real path of the temporary directory: macOS links it under /var.
const realPathOf = (path: string) => realpathSync(path)

// The environment a CLI run gets: the e2e driver's (gap-report-oracle's
// cleanEnv), with no state from this Vitest worker, so a test-only variable
// set here does not reach the run.
function cleanEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith(`VITEST`) &&
        !name.startsWith(`ORACLE_`) &&
        name !== `TEST` &&
        name !== `NODE_ENV`,
    ),
  ) as Record<string, string>
}

// Runs the CLI cold (or with `extra` flags) on a package, with its own output
// directory, and reads what the run reports.
function runCliSync(
  pkg: string,
  extra: Array<string>,
  env?: Record<string, string>,
  outDir?: string,
) {
  const out = outDir ?? mkdtempSync(join(realPathOf(tmpdir()), `gap-cold-out-`))
  if (outDir === undefined) scratch.push(out)
  const run = spawnSync(
    process.execPath,
    [
      cli,
      `--package`,
      pkg,
      `--source`,
      `src/double.ts`,
      `--out`,
      out,
      ...extra,
    ],
    {
      encoding: `utf8`,
      timeout: 120_000,
      cwd: root,
      env: { ...cleanEnv(), ...env },
    },
  )
  const results = join(out, `results.json`)
  const report = existsSync(results)
    ? JSON.parse(readFileSync(results, `utf8`))
    : undefined
  return {
    exitCode: run.status,
    stderr: run.stderr,
    stdout: run.stdout,
    evidence: report?.evidence as
      { reused: number; computed: number } | undefined,
    runId: report?.run?.id as string | undefined,
    out,
  }
}

// What a run did, for a failure's message (#366): its counts, its stream, and
// the head of its summary and of its tests' output.
const storyOf = (run: ReturnType<typeof runCliSync>) => {
  const head = (name: string) => {
    const path = join(run.out, name)
    return existsSync(path) ? readFileSync(path, `utf8`).slice(0, 2000) : null
  }
  return {
    exitCode: run.exitCode,
    evidence: run.evidence,
    stderr: run.stderr.slice(0, 4000),
    summary: head(`summary.md`),
    testOutput: head(`test-output.log`),
  }
}

// A fresh output directory, named through a link to its real directory: the
// run's own files are then spelled by the real path, and the output
// directory by the link (as win32's short names spell it).
function linkedOutDir(): string {
  const real = mkdtempSync(join(realPathOf(tmpdir()), `gap-cold-real-`))
  const link = `${real}-link`
  symlinkSync(real, link, `dir`)
  scratch.push(link, real)
  return link
}

const scratch: Array<string> = []
afterAll(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// Each test runs the CLI one to three times, past Vitest's 5 s default on a CI runner.
describe(`cold runs through the CLI`, { timeout: 60_000 }, () => {
  test(`a second unchanged cold run reuses every unit the first computed, and its stderr holds no Node line of its own (CI Node loads node:sqlite)`, () => {
    // Without node:sqlite a cold store is memory-only by design (D-A), so
    // this law has no store to hold there (review CR-9, CR-12 of #364).
    if (!hasSqlite) return
    const pkg = fixturePackage()
    const first = runCliSync(pkg, [])
    expect(first.evidence?.computed).toBeGreaterThan(0)
    const second = runCliSync(pkg, [])
    expect(second.evidence?.reused).toBe(first.evidence?.computed)
    expect(second.evidence?.computed).toBe(0)
    // A warning Node prints when it loads node:sqlite is filtered (evidence.mjs);
    // on the CI Node this test is the one that sees it.
    expect(second.stderr).not.toMatch(/^\(node:\d+\) /m)
  })

  test(`a second unchanged cold run reuses every unit when its output directory is named through a link`, () => {
    // Without node:sqlite a cold store is memory-only by design (D-A), so
    // this law has no store to hold there (review CR-9, CR-12 of #364).
    if (!hasSqlite) return
    const pkg = fixturePackage()
    // A first run warms the fixture: on Linux under Vitest 5, in the full
    // package run, a fresh fixture's first run computed one unit and its
    // second all three, so the two did not do the same work (#366). The law
    // here is reuse through a linked --out, between two runs of one state.
    const warm = runCliSync(pkg, [], undefined, linkedOutDir())
    const first = runCliSync(pkg, [], undefined, linkedOutDir())
    const second = runCliSync(pkg, [], undefined, linkedOutDir())
    expect(
      (first.evidence?.reused ?? 0) + (first.evidence?.computed ?? 0),
    ).toBeGreaterThan(0)
    // On a failure, say what each run did and wrote, so a CI-only miss names
    // its cause (#366: a run of one unchanged state that does less work).
    const story = JSON.stringify(
      { warm: storyOf(warm), first: storyOf(first), second: storyOf(second) },
      null,
      1,
    )
    expect(second.evidence?.computed, story).toBe(0)
    expect(second.evidence?.reused, story).toBe(
      (first.evidence?.reused ?? 0) + (first.evidence?.computed ?? 0),
    )
  })

  test(`--no-store computes every unit and reuses none, and reports the same results`, () => {
    const pkg = fixturePackage()
    const stored = runCliSync(pkg, [])
    const cold = runCliSync(pkg, [`--no-store`])
    expect(cold.evidence?.reused).toBe(0)
    expect(cold.exitCode).toBe(0)
    // The store's choice is not part of the run's identity: a cold run and
    // its reference name the same run (law 9).
    expect(cold.runId).toBeDefined()
    expect(cold.runId).toBe(stored.runId)
  })

  // The analysis's ownership crosses its thread for the selected sources and
  // the authored mutants' sources (analysis-thread.mjs, `asked`): an
  // authored mutant on a source that is not selected is judged by the
  // oracle that owns it, not reported uncovered (review of #383).
  test(`an authored mutant on a source that is not selected keeps its owner`, () => {
    const pkg = fixturePackage()
    writeFileSync(
      join(pkg, `src`, `half.ts`),
      `export function half(n: number): number {\n  return n / 2\n}\n`,
    )
    const oracleFile = join(pkg, `tests`, `double.oracle.test.ts`)
    writeFileSync(
      oracleFile,
      readFileSync(oracleFile, `utf8`).replace(
        `owns: ['src/double.ts#double']`,
        `owns: ['src/double.ts#double', 'src/half.ts#half']`,
      ),
    )
    const mutants = mkdtempSync(join(realPathOf(tmpdir()), `gap-cold-mutants-`))
    scratch.push(mutants)
    writeFileSync(
      join(mutants, `half.json`),
      JSON.stringify({
        id: `third`,
        source: `src/half.ts`,
        find: `n / 2`,
        replace: `n / 3`,
        intent: `a wrong divisor`,
        author: `the analysis-thread review`,
      }),
    )
    const run = runCliSync(pkg, [`--no-store`, `--mutants`, mutants])
    const report = JSON.parse(
      readFileSync(join(run.out, `results.json`), `utf8`),
    )
    const authored = (report.mutants ?? report.results ?? []).filter(
      (result: { authored?: boolean }) => result.authored,
    )
    // Judged under its function, by the oracle that owns it.
    expect(
      authored.map((result: { function?: string; outcome?: string }) => [
        result.function,
        result.outcome,
      ]),
    ).toEqual([[`half`, `survived`]])
  })

  test(`--no-store with --daemon is refused in process, with a fix line`, async () => {
    const { parseArgs } = await import(`../oracle-gaps/args.mjs`)
    const { Refusal } = await import(`../oracle-gaps/ending.mjs`)
    const pkg = fixturePackage()
    let refusal: unknown
    try {
      parseArgs([
        `--package`,
        pkg,
        `--source`,
        `src/double.ts`,
        `--daemon`,
        `--no-store`,
      ])
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(Refusal)
    expect((refusal as InstanceType<typeof Refusal>).message).toMatch(
      /^--no-store with --daemon/,
    )
    expect((refusal as InstanceType<typeof Refusal>).fix).toMatch(
      /^Drop --no-store/,
    )
  })
})

// The daemon's session runs this same check() with its own store, so a store
// whose flush fails is tested in process: the failure is one note line, and
// the results stand (D5, both paths).
describe(`a check whose store fails its flush`, { timeout: 60_000 }, () => {
  test(`reports the failure as one note, and the run's results stand`, async () => {
    const pkg = fixturePackage()
    const out = mkdtempSync(join(realPathOf(tmpdir()), `gap-flush-out-`))
    scratch.push(out)
    const { parseArgs } = await import(`../oracle-gaps/args.mjs`)
    const { openSession } = await import(`../oracle-gaps/check.mjs`)
    const options = parseArgs([
      `--package`,
      pkg,
      `--source`,
      `src/double.ts`,
      `--out`,
      out,
    ])
    const store = {
      get: () => undefined,
      put: () => {},
      flush: () => Promise.reject(new Error(`the disk is full`)),
      close: async () => {},
    }
    const lines: Array<string> = []
    const callerCwd = process.cwd()
    const session = await openSession(pkg)
    let summary: string
    try {
      summary = await session.check(options, store, (line: string) =>
        lines.push(line),
      )
    } finally {
      await session.close()
    }
    // The session leaves the caller's directory as it found it: a directory
    // that is a process's working directory cannot be removed on win32.
    expect(process.cwd()).toBe(callerCwd)
    // The check completes and writes its report whatever its gaps are: the
    // fixture's gap count is not this law's (a loaded CI runner can report a
    // provisional gap here).
    expect(summary.split(`\n`).at(-1)).toMatch(/done completed, /)
    expect(existsSync(join(out, `results.json`))).toBe(true)
    expect(
      lines.filter((line) =>
        line.includes(
          `the evidence store's first write of this check's evidence failed, and the store keeps it for its next write: the disk is full`,
        ),
      ),
    ).toHaveLength(1)
  })
})

// Each test runs the CLI one to three times, past Vitest's 5 s default on a CI runner.
describe(`a corrupt store under a cold run`, { timeout: 60_000 }, () => {
  test(`with no daemon, the cold run starts the store again, and the next run reuses`, () => {
    // Without node:sqlite a cold store is memory-only by design (D-A), so
    // this law has no store to hold there (review CR-9, CR-12 of #364).
    if (!hasSqlite) return
    const pkg = fixturePackage()
    const state = stateDirOf(pkg)
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, `evidence.sqlite`), Buffer.alloc(4096, 0xff))
    const first = runCliSync(pkg, [])
    expect(first.exitCode, first.stderr).toBe(0)
    expect(first.evidence?.computed).toBeGreaterThan(0)
    const second = runCliSync(pkg, [])
    expect(second.evidence?.reused).toBe(first.evidence?.computed)
  })

  test(`while a live daemon holds the lock, the cold run keeps the store and says so once`, () => {
    // Without node:sqlite a cold store is memory-only by design (D-A), so
    // this law has no store to hold there (review CR-9, CR-12 of #364).
    if (!hasSqlite) return
    const pkg = fixturePackage()
    // A live process stands for the daemon: the lock names its pid, and
    // lockHeld counts a live pid as a daemon.
    const holder = spawn(
      process.execPath,
      [`-e`, `setInterval(() => {}, 1000)`],
      {
        stdio: `ignore`,
        cwd: root,
      },
    )
    try {
      const state = stateDirOf(pkg)
      mkdirSync(state, { recursive: true })
      const store = Buffer.alloc(4096, 0xff)
      writeFileSync(join(state, `evidence.sqlite`), store)
      writeFileSync(join(state, `daemon.lock`), `${holder.pid}:held-by-test`)
      const run = runCliSync(pkg, [])
      expect(run.exitCode, run.stderr).toBe(0)
      expect(readFileSync(join(state, `evidence.sqlite`)).equals(store)).toBe(
        true,
      )
      expect(
        run.stderr.match(/the evidence store is not used by this check/g),
      ).toHaveLength(1)
    } finally {
      holder.kill()
    }
  })

  // A check's request goes only to a socket this user owns (CR-6 of #133):
  // with a plain file at the daemon's socket path, the request refuses
  // before it writes a byte, and says why (daemon.mjs send, review of #383).
  // Windows names a pipe, with no owner check (README limits).
  test(`a check through the daemon refuses an endpoint that is not this user's socket`, () => {
    if (process.platform === `win32`) return
    const pkg = fixturePackage()
    const holder = spawn(
      process.execPath,
      [`-e`, `setInterval(() => {}, 1000)`],
      { stdio: `ignore`, cwd: root },
    )
    const endpoint = socketOf(pkg)
    try {
      const state = stateDirOf(pkg)
      mkdirSync(state, { recursive: true })
      writeFileSync(join(state, `daemon.lock`), `${holder.pid}:held-by-test`)
      mkdirSync(dirname(endpoint), { recursive: true })
      writeFileSync(endpoint, `not a socket`)
      const run = runCliSync(pkg, [`--daemon`])
      expect(run.exitCode, run.stderr).not.toBe(0)
      expect(run.stderr).toMatch(/is not a socket this user owns/)
      expect(readFileSync(endpoint, `utf8`)).toBe(`not a socket`)
    } finally {
      holder.kill()
      rmSync(endpoint, { force: true })
    }
  })
})

// The witnesses of the review of 2026-12-04 (ledger R1 to R10, S2, S7, D-A).
// Each one is shown RED on the code it names before its fix.
// Each test runs the CLI and a daemon one after another, past Vitest's 5 s default on a CI runner.
describe(
  `a corrupt store reset that races a daemon`,
  { timeout: 60_000 },
  () => {
    test(`a cold run's reset does not delete a store that a daemon takes and writes meanwhile (R6, D-B)`, async () => {
      // Without node:sqlite a cold store is memory-only by design (D-A), so
      // this law has no store to hold there (review CR-9, CR-12 of #364).
      if (!hasSqlite) return
      const pkg = fixturePackage()
      const gate = mkdtempSync(join(realPathOf(tmpdir()), `gap-cold-gate-`))
      scratch.push(gate)
      const state = stateDirOf(pkg)
      mkdirSync(state, { recursive: true })
      writeFileSync(join(state, `evidence.sqlite`), Buffer.alloc(4096, 0xff))
      // The cold run stops at the point of its reset (the test-only pause).
      const cold = spawn(
        process.execPath,
        [
          cli,
          `--package`,
          pkg,
          `--source`,
          `src/double.ts`,
          `--out`,
          join(gate, `out`),
        ],
        {
          cwd: root,
          env: { ...process.env, ORACLE_GAPS_TEST_PAUSE_RESET: gate },
          stdio: `pipe`,
        },
      )
      const coldExit = new Promise<number | null>((resolve) =>
        cold.once(`exit`, (code) => resolve(code)),
      )
      try {
        await waitFor(() => existsSync(join(gate, `paused`)))
        // A daemon takes the lock as the daemon does, opens its store (which
        // starts a corrupt store again), and writes one unit.
        const daemon = join(gate, `daemon.mjs`)
        writeFileSync(
          daemon,
          [
            `import { takeLock } from ${JSON.stringify(pathToFileURL(join(root, `oracle-gaps`, `daemon.mjs`)).href)}`,
            `import { diskStore, socketOf } from ${JSON.stringify(pathToFileURL(join(root, `oracle-gaps`, `evidence.mjs`)).href)}`,
            `import { rmSync, writeFileSync } from 'node:fs'`,
            `import { join } from 'node:path'`,
            `const [pkg, state, gate] = process.argv.slice(2)`,
            `const lock = join(state, 'daemon.lock')`,
            `if (!(await takeLock(lock, socketOf(pkg)))) process.exit(4)`,
            `const store = await diskStore(state)`,
            `store.put('daemon', { inputs: [['/daemon', '1']], unit: { n: 'daemon' } })`,
            `await store.flush()`,
            `await store.close()`,
            `rmSync(lock, { force: true })`,
            `writeFileSync(join(gate, 'daemon-done'), 'x')`,
          ].join(`\n`),
        )
        const daemonRun = spawnSync(
          process.execPath,
          [daemon, pkg, state, gate],
          {
            encoding: `utf8`,
            timeout: 60_000,
          },
        )
        expect(daemonRun.status, daemonRun.stderr).toBe(0)
        writeFileSync(join(gate, `go`), `x`)
        expect(await coldExit).toBe(0)
        expect(
          storedUnits(state).map((unit: { id: string }) => unit.id),
        ).toContain(`daemon`)
      } finally {
        // A cold run that a failed expectation left paused still holds the
        // store open, which keeps the package from being removed (win32): end it
        // and wait for its exit.
        if (cold.exitCode === null && cold.signalCode === null) cold.kill()
        await coldExit
      }
    })
  },
)

// Each test runs the CLI one to three times, past Vitest's 5 s default on a CI runner.
describe(
  `cold runs through the CLI, with their keys and environment`,
  { timeout: 60_000 },
  () => {
    test(`a run under another --env-prefix with the same seed reuses no unit (R7)`, () => {
      const pkg = fixturePackage()
      const first = runCliSync(pkg, [`--env-prefix`, `ORACLE`, `--seed`, `7`])
      expect(first.evidence?.computed).toBeGreaterThan(0)
      const other = runCliSync(pkg, [`--env-prefix`, `FOO`, `--seed`, `7`])
      expect(other.evidence?.reused).toBe(0)
    })

    test(`a cold run's environment is the e2e driver's: a test-only abort set in this process does not reach it (S7)`, () => {
      const before = process.env.ORACLE_GAPS_TEST_ABORT_AT
      process.env.ORACLE_GAPS_TEST_ABORT_AT = `check`
      const pkg = fixturePackage()
      try {
        const run = runCliSync(pkg, [])
        expect(run.exitCode, run.stderr).toBe(0)
      } finally {
        if (before === undefined) delete process.env.ORACLE_GAPS_TEST_ABORT_AT
        else process.env.ORACLE_GAPS_TEST_ABORT_AT = before
      }
    })

    test(`without node:sqlite, a cold run runs without reuse and says nothing about the store (D-A)`, () => {
      // A Node with node:sqlite runs the CLI with it turned off; a Node
      // without it (20, 22.0 to 22.12) runs the CLI as it is (review CR-9).
      if (
        hasSqlite &&
        !process.allowedNodeEnvironmentFlags.has(`--no-experimental-sqlite`)
      )
        return
      const pkg = fixturePackage()
      const env: Record<string, string> = hasSqlite
        ? { NODE_OPTIONS: `--no-experimental-sqlite` }
        : {}
      const first = runCliSync(pkg, [], env)
      expect(first.exitCode, first.stderr).toBe(0)
      expect(first.stderr).not.toMatch(/evidence store/)
      const second = runCliSync(pkg, [], env)
      expect(second.exitCode, second.stderr).toBe(0)
      expect(second.stderr).not.toMatch(/evidence store/)
      expect(second.evidence?.reused).toBe(0)
    })
  },
)

async function waitFor(ready: () => boolean) {
  for (let waited = 0; !ready(); waited += 50) {
    if (waited >= 60_000) throw new Error(`the test's wait ended`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// A fixture package with one owned function and one oracle file, as in the
// e2e oracle's smallest history. Each test gets its own package path, so its
// state directory is its own.
function fixturePackage(): string {
  // The package's path as the CLI names it (paths.mjs realPathOf): the state
  // directory is keyed by that spelling, so the fixture must use it too.
  const pkg = cliPathOf(mkdtempSync(join(tmpdir(), `gap-cold-pkg-`)))
  scratch.push(pkg, stateDirOf(pkg))
  mkdirSync(join(pkg, `src`), { recursive: true })
  mkdirSync(join(pkg, `tests`), { recursive: true })
  writeFileSync(
    join(pkg, `package.json`),
    `{"name":"cold-fixture","private":true,"type":"module"}\n`,
  )
  writeFileSync(
    join(pkg, `src`, `double.ts`),
    `export function double(n: number): number {\n  return n + n\n}\n`,
  )
  writeFileSync(
    join(pkg, `tests`, `double.oracle.test.ts`),
    [
      `import fc from 'fast-check'`,
      `import { differs, oracleProperty, pass } from '@tanstack/oracles'`,
      `import { double } from '../src/double'`,
      `oracleProperty({`,
      `  id: 'fixture.double',`,
      `  owns: ['src/double.ts#double'],`,
      `  law: { statement: 'double(n) is n plus n', authority: 'a test fixture', limits: 'integers only' },`,
      `  histories: { arbitrary: fc.integer({ min: -20, max: 20 }), runs: 5, fixedSeeds: [1], states: [], measured: [] },`,
      `  model: (n: number) => n + n,`,
      `  driver: (n: number, observe: (c: string, v: unknown) => void) => { observe('value', double(n)) },`,
      `  check: (_n: number, trace: any, expected: number) => {`,
      `    const seen = trace.find(({ checkpoint }: { checkpoint: string }) => checkpoint === 'value')?.value`,
      `    return differs('value', 'double is n plus n', seen, expected) ?? pass`,
      `  },`,
      `})`,
      ``,
    ].join(`\n`),
  )
  // The package resolves Vitest, fast-check and this package, as a user's does.
  const packageRoot = join(here, `..`)
  mkdirSync(join(pkg, `node_modules`, `@tanstack`), { recursive: true })
  symlinkSync(
    join(packageRoot, `node_modules`, `vitest`),
    join(pkg, `node_modules`, `vitest`),
    `dir`,
  )
  symlinkSync(
    join(packageRoot, `node_modules`, `fast-check`),
    join(pkg, `node_modules`, `fast-check`),
    `dir`,
  )
  symlinkSync(
    packageSnapshot(),
    join(pkg, `node_modules`, `@tanstack`, `oracles`),
    `dir`,
  )
  return pkg
}

// This package as a fixture loads it: its package.json and a copy of its
// build, with its own node_modules. A copy, because tests/package.test.ts
// builds the package again while this file runs, and the build empties dist
// first: a fixture that loaded dist then failed its baseline, so two runs of
// one unchanged state did different work (#366). The copy is kept only once
// its entry imports, so a copy made during a build is made again.
let snapshot: string | undefined
function packageSnapshot(): string {
  if (snapshot !== undefined) return snapshot
  const made = mkdtempSync(join(realPathOf(tmpdir()), `gap-cold-oracles-`))
  scratch.push(made)
  writeFileSync(
    join(made, `package.json`),
    readFileSync(join(root, `package.json`)),
  )
  symlinkSync(join(root, `node_modules`), join(made, `node_modules`), `dir`)
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (let waited = 0; ; waited += 500) {
    rmSync(join(made, `dist`), { recursive: true, force: true })
    try {
      cpSync(join(root, `dist`), join(made, `dist`), { recursive: true })
      const loaded = spawnSync(
        process.execPath,
        [
          `--input-type=module`,
          `-e`,
          `await import(${JSON.stringify(pathToFileURL(join(made, `dist`, `esm`, `index.js`)).href)})`,
        ],
        { encoding: `utf8`, timeout: 30_000 },
      )
      if (loaded.status === 0) return (snapshot = made)
    } catch {
      // dist is being built: copy it again.
    }
    if (waited >= 60_000)
      throw new Error(`the package's build did not load within 60 s`)
    Atomics.wait(wait, 0, 0, 500)
  }
}
