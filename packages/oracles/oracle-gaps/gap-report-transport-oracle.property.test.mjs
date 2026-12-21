/**
 * Native children must not turn uncertain work into a kill, or erase a
 * behavioral verdict that the owning law recorded before a later child cut.
 * This oracle owns the capture/preload boundary and checks the real CLI's
 * selected-mutant report, after both clean baselines and the mutant complete.
 *
 * ```sh
 * oracle-gaps --package pkg --source source.mjs // → a child's work-only mutant that reads Date.now: no kill
 * oracle-gaps --package pkg --source source.mjs // → a changed return value: a kill, kept when a child budget cut comes after it
 * oracle-gaps --package pkg --source source.mjs // → a child budget cut before the verdict: no kill
 * ```
 *
 * A child reading Date.now can do the same public work while its site count
 * changes. Counting its sites does not prove that its work was independent of
 * clocks. Conversely, a changed return value remains a behavioral violation.
 *
 * The twenty-three histories exhaust clocked/unclocked work-only and value mutations,
 * plus the two orders of a behavioral verdict and a child budget cut. The
 * independent model predicts kill certainty from that causal order; it never
 * calls the production classifier. Child process startup, loading, mutation,
 * attribution, baseline selection and report classification are all real.
 * Existing worker witnesses cover receiving this preload in file, eval and
 * nested workers. Persistent children and concurrent tests are not generated.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript-for-tanstack-oracles'
import { differs, oracleProperty, pass } from '../src/index.js'
import { instrument } from './schemata.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = dirname(here)
const histories = [
  { scenario: `work`, clocked: false },
  { scenario: `work`, clocked: true },
  { scenario: `work`, clocked: true, inline: true },
  ...[
    `spawn`,
    `spawnSync`,
    `exec`,
    `execSync`,
    `execFile`,
    `execFileSync`,
    `fork`,
    `Worker`,
  ].map((api) => ({
    scenario: `work`,
    clocked: true,
    inline: true,
    background: true,
    api,
  })),
  ...[`exec`, `execFile`].map((promisified) => ({
    scenario: `work`,
    clocked: true,
    inline: true,
    background: true,
    promisified,
  })),
  { scenario: `work`, clocked: true, inline: true, lost: true },
  { scenario: `work`, clocked: true, inline: true, drop: true },
  { scenario: `value`, clocked: false },
  { scenario: `value`, clocked: true },
  { scenario: `value`, clocked: false, inline: true },
  { scenario: `value`, clocked: true, inline: true },
  { scenario: `value`, clocked: false, inline: true, falseBranch: true },
  { scenario: `value`, clocked: true, inline: true, falseBranch: true },
  { scenario: `verdict before cut`, clocked: false },
  { scenario: `cut before verdict`, clocked: false },
]
const states = [
  `clocked child`,
  `unclocked child`,
  `work-only mutation`,
  `value mutation`,
  `verdict before cut`,
  `cut before verdict`,
  `inline child clock`,
  `background child clock`,
  `lost native telemetry`,
  `discarded preload`,
  `promisified launch`,
  `inline value operation`,
  `truthy value branch`,
  `falsy value branch`,
  ...[
    `spawn`,
    `spawnSync`,
    `exec`,
    `execSync`,
    `execFile`,
    `execFileSync`,
    `fork`,
    `Worker`,
  ].map((api) => `api ${api}`),
]

// A clocked child's work cannot establish a kill. For the unclocked neighbor,
// either a sound work kill or conservative non-killing is allowed: the model
// must not freeze the implementation's present precision. A value violation
// is decisive unless the child was cut before the law recorded it.
const model = ({ scenario, clocked }) => ({
  baseline: true,
  allowedKills:
    scenario === `work` && !clocked
      ? [false, true]
      : scenario === `value` || scenario === `verdict before cut`
        ? [true]
        : [false],
  cut: scenario === `verdict before cut` || scenario === `cut before verdict`,
})

// Each native API has a different call shape. These fixture fragments are
// driver mechanics only; every API feeds the same count-soundness model.
function nativeLaunch(history, clockFile) {
  const api = history.promisified ?? history.api ?? `spawnSync`
  const quote = (value) => `'${value.replaceAll(`'`, `'\\''`)}'`
  const command =
    process.platform === `win32`
      ? `"${process.execPath}" -e "Date.now()"`
      : `${quote(process.execPath)} -e ${quote(`Date.now()`)}`
  const imports =
    api === `Worker`
      ? `import { Worker as launch } from 'node:worker_threads';`
      : `import { ${api} as launch } from 'node:child_process';`
  const fileArgs = `process.execPath, ['-e', 'Date.now()'], { env: {} }`
  if (history.promisified)
    return {
      imports: imports + `import { promisify } from 'node:util';`,
      call: `await promisify(launch)(${api === `exec` ? `${JSON.stringify(command)}, { env: {} }` : fileArgs});`,
    }
  if (api === `execSync`)
    return { imports, call: `launch(${JSON.stringify(command)}, { env: {} });` }
  if (api === `execFileSync`) return { imports, call: `launch(${fileArgs});` }
  if (api === `exec` || api === `execFile`)
    return {
      imports,
      call: `await new Promise((resolve, reject) => launch(${api === `exec` ? `${JSON.stringify(command)}, { env: {} }` : fileArgs}, error => error ? reject(error) : resolve()));`,
    }
  if (api === `spawn` || api === `fork` || api === `Worker`) {
    const child =
      api === `spawn`
        ? `launch(${fileArgs})`
        : api === `fork`
          ? `launch(${JSON.stringify(clockFile)}, [], { env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })`
          : `new launch('Date.now()', { eval: true, env: {}, execArgv: [] })`
    return {
      imports,
      call: `await new Promise((resolve, reject) => { const child = ${child}; child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error('native child exit '+code))); });`,
    }
  }
  return {
    imports,
    call: `launch(process.execPath, ['-e', 'Date.now()']${history.drop ? `, { env: {} }` : ``});`,
  }
}

async function driver(history, observe) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `gap-transport-oracle-`)))
  let result
  try {
    symlinkSync(
      join(packageRoot, `..`, `..`, `node_modules`),
      join(dir, `node_modules`),
      process.platform === `win32` ? `junction` : `dir`,
    )
    writeFileSync(join(dir, `package.json`), JSON.stringify({ type: `module` }))
    writeFileSync(
      join(dir, `vitest.config.mjs`),
      `export default { test: { include: ['owner.test.mjs'] } }`,
    )
    const marker = join(dir, `entered-cut`)
    const clock = history.clocked ? `Date.now();` : ``
    const importFs = `import { writeFileSync } from 'node:fs';`
    const clockFile = join(dir, `native-clock.cjs`)
    writeFileSync(clockFile, `Date.now()`)
    const launch = nativeLaunch(history, clockFile)
    let source
    if (history.inline)
      source = `${launch.imports} ${history.background ? launch.call : ``} export function run(){ ${history.background ? `` : launch.call} let x=0; for(let i=0;i<2;i++){x++} ${history.scenario === `value` ? (history.falseBranch ? `if (x === 3) return false; return true` : `if (x === 2) return true; return false`) : `return true`} }`
    else if (history.scenario === `work`)
      source = `export function run(){ ${clock} let x=0; for(let i=0;i<2;i++){x++} return true }`
    else if (history.scenario === `cut before verdict`)
      source = `${importFs} export function run(){ const value=true; if(!value){writeFileSync(${JSON.stringify(marker)}, 'entered'); while(true){}} return true }`
    else
      source = `${importFs} export function run(){ ${clock} return true } export function spin(){writeFileSync(${JSON.stringify(marker)}, 'entered');while(true){}}`
    const sourceFile = join(dir, `source.mjs`)
    writeFileSync(sourceFile, source)
    // The instrumenter chooses the input mutation, never the expected verdict.
    const mutants = instrument(ts, sourceFile, source, `source.mjs`).mutants
    const selected = mutants.find((m) =>
      history.scenario === `work`
        ? m.operator === `binary-swap` && m.original === `<`
        : m.operator === `bool-flip` && m.original === `true`,
    )
    if (!selected) throw new Error(`fixture has no selected mutation`)
    writeFileSync(
      join(dir, `owner.test.mjs`),
      `
import { afterEach } from 'vitest'
import { rmSync, mkdirSync } from 'node:fs'
${history.inline ? `import { run } from './source.mjs'` : ``}
import { spawnSync } from 'node:child_process'
import { oracleProperty, differs, pass } from ${JSON.stringify(join(packageRoot, `dist/esm/index.js`))}
const source = new URL('./source.mjs', import.meta.url).href
let wrong = false
const invoke = (method) => spawnSync(process.execPath, ['--input-type=module', '-e', 'import('+JSON.stringify(source)+').then(m=>console.log(m['+JSON.stringify(method)+']()))'], { encoding: 'utf8' })
afterEach(() => { if (${JSON.stringify(history.scenario === `verdict before cut`)} && wrong) invoke('spin') })
oracleProperty({
  id: 'native transport fixture', owns: ['source.mjs'], work: { ratio: 1 },
  law: { statement: 'The native operation returns true.', authority: 'transport fixture contract', limits: 'The fixture supplies one native operation.' },
  histories: { enumerated: [0], states: [] }, model: () => true,
  driver: (_history, observe) => {
    ${history.lost ? `const log = process.env.ORACLE_GAPS_CHILD_WRITES; rmSync(log, { recursive: true, force: true }); mkdirSync(log);` : ``}
    const result = ${history.inline ? `{ status: 0, stdout: String(run()) }` : `invoke('run')`}
    const value = result.status === 0 && result.stdout.trim() === 'true'
    wrong = !value
    observe('value', value)
  },
  check: (_history, trace, expected) => differs('value', 'native output', trace[0]?.value, expected) ?? pass,
})
`,
    )
    const out = join(dir, `report`)
    const cli = spawnSync(
      process.execPath,
      [
        join(here, `index.mjs`),
        `--package`,
        dir,
        `--source`,
        `source.mjs`,
        `--only`,
        selected.id,
        `--contexts`,
        `1`,
        `--no-store`,
        `--out`,
        out,
      ],
      { encoding: `utf8`, timeout: 60_000 },
    )
    if (cli.status !== 0) throw new Error(`CLI ${cli.status}: ${cli.stderr}`)
    result = JSON.parse(readFileSync(join(out, `results.json`), `utf8`))
    observe(`report`, {
      baseline:
        result.baseline.length > 0 &&
        result.baseline.every((file) => file.failed === 0),
      selectedId: selected.id,
      results: result.results.map(({ id, outcome }) => ({ id, outcome })),
      killed:
        result.results.length === 1 && result.results[0].outcome === `killed`,
      cut: existsSync(marker) && result.evidence.spin > 0,
    })
  } catch (error) {
    if (process.env.ORACLE_TRANSPORT_EVIDENCE)
      try {
        writeFileSync(
          join(
            process.env.ORACLE_TRANSPORT_EVIDENCE,
            `${history.scenario.replaceAll(` `, `-`)}-${history.clocked}.json`,
          ),
          JSON.stringify({ report: result, error: String(error) }, null, 2),
        )
      } catch (evidenceError) {
        // Preserve the primary CLI failure even if diagnostics cannot be saved.
        observe(`evidence`, { error: String(evidenceError) })
      }
    observe(`report`, { error: error.message })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

oracleProperty({
  id: `oracle-gaps.native-transport-certainty`,
  owns: [
    `oracle-gaps/capture-setup.mjs`,
    `oracle-gaps/child-schemata.cjs`,
    `oracle-gaps/inputs.mjs#patchWorkerThreads`,
  ],
  law: {
    statement: `A native process boundary preserves which verdicts can kill: clock-dependent native work cannot earn a count-only kill, a behavioral return-value violation can, and an earlier recorded behavioral verdict survives a later child cut while a cut before that verdict does not establish a kill.`,
    authority: `README.md, deterministic work counts: a count that could follow a clock judges no work; check.mjs, earlyVerdictsOf: a recorded verdict before a later cut still kills. Conservative native work marking approved by the issue #387 implementation task.`,
    limits: `Twenty-three bounded native-child histories. Existing worker witnesses exercise the same receiving preload. Persistent children, concurrent tests and native clock API parity are not established; native work is conservatively clock-dependent.`,
  },
  histories: { enumerated: histories, states },
  label: (h) =>
    `${h.scenario}; ${h.clocked ? `clocked` : `unclocked`}${h.inline ? `; inline child` : ``}${h.background ? `; background clock` : ``}${h.lost ? `; lost telemetry` : ``}${h.drop ? `; discarded preload` : ``}${h.api ? `; api ${h.api}` : ``}${h.promisified ? `; promisified ${h.promisified}` : ``}${h.falseBranch ? `; false branch` : ``}`,
  model,
  driver,
  reached: (history, trace) => {
    if (!trace.some((row) => row.checkpoint === `report` && row.value.baseline))
      return []
    return [
      history.clocked ? `clocked child` : `unclocked child`,
      history.scenario === `work`
        ? `work-only mutation`
        : history.scenario === `value`
          ? `value mutation`
          : history.scenario,
      ...(history.inline ? [`inline child clock`] : []),
      ...(history.inline && history.scenario === `value`
        ? [
            `inline value operation`,
            history.falseBranch ? `falsy value branch` : `truthy value branch`,
          ]
        : []),
      ...(history.background ? [`background child clock`] : []),
      ...(history.lost ? [`lost native telemetry`] : []),
      ...(history.drop ? [`discarded preload`] : []),
      ...(history.api ? [`api ${history.api}`] : []),
      ...(history.promisified ? [`promisified launch`] : []),
    ]
  },
  check: (history, trace, expected) => {
    const actual = trace.find((row) => row.checkpoint === `report`)?.value
    return (
      differs(
        `report`,
        `native verdict certainty`,
        !actual?.killed ||
          (actual.results?.length === 1 &&
            actual.results[0].id === actual.selectedId),
        true,
      ) ??
      differs(
        `report`,
        `native verdict certainty`,
        history.scenario !== `work` ||
          (actual?.results?.length === 1 &&
            actual.results[0].id === actual.selectedId &&
            [`killed`, `survived`].includes(actual.results[0].outcome)),
        true,
      ) ??
      differs(
        `report`,
        `native verdict certainty`,
        actual?.baseline,
        expected.baseline,
      ) ??
      differs(
        `report`,
        `native verdict certainty`,
        actual?.cut,
        expected.cut,
      ) ??
      differs(
        `report`,
        `native verdict certainty`,
        expected.allowedKills.includes(actual?.killed),
        true,
      ) ??
      pass
    )
  },
  calibrations: [
    ...[`value`, `verdict before cut`].map((scenario) => ({
      name: `wrong selected result in ${scenario}`,
      law: `native verdict certainty`,
      history: {
        enumerated: histories.findIndex((h) => h.scenario === scenario),
      },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `report`
            ? {
                ...row,
                value: {
                  ...row.value,
                  results: [{ id: `unselected`, outcome: `killed` }],
                },
              }
            : row,
        ),
    })),
    ...[`crashed`, `unreached`, `missing`, `wrong selection`].map(
      (outcome) => ({
        name: `incomplete work result: ${outcome}`,
        law: `native verdict certainty`,
        history: { enumerated: 1 },
        corrupt: (trace) =>
          trace.map((row) =>
            row.checkpoint === `report`
              ? {
                  ...row,
                  value: {
                    ...row.value,
                    killed: false,
                    results:
                      outcome === `missing`
                        ? []
                        : [
                            {
                              id:
                                outcome === `wrong selection`
                                  ? `unselected`
                                  : row.value.selectedId,
                              outcome:
                                outcome === `wrong selection`
                                  ? `survived`
                                  : outcome,
                            },
                          ],
                  },
                }
              : row,
          ),
      }),
    ),
    {
      name: `uncertain work is counted as a kill`,
      law: `native verdict certainty`,
      history: { enumerated: 1 },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `report`
            ? { ...row, value: { ...row.value, killed: true } }
            : row,
        ),
    },
  ],
  timeout: 90_000,
})

// A cached native module load is an input just as an in-process import is.
// Editing either the selected source or a dependency can reverse the law's
// outcome; restoring its bytes can reuse the earlier answer. The finite
// grammar crosses both file roles with both original truth values. A failing
// baseline is retained as a law failure, not mistaken for a broken setup.
const cacheHistories = [
  ...[`selected source`, `native dependency`, `package exports`].flatMap(
    (target) => [false, true].map((initial) => ({ target, initial })),
  ),
  { target: `missing native dependency`, initial: false },
  // A child launched with a clean environment drops the preload, so none of
  // its reads are logged: its copy never checks in, and is never reused.
  { target: `clean environment child`, initial: true },
  // The test writes a file into a directory it makes and reads it through a
  // link it makes, itself and in its child: its own output, so no input, and
  // the run is stored (decision by Kyle Mathews, 2026-12-17).
  { target: `linked own output`, initial: true },
]
const baselineState = (report) => {
  if (report.baseline.length !== 1) return `missing`
  const baseline = report.baseline[0]
  if (baseline.failed === 0) return `pass`
  return baseline.failure?.includes(`OracleViolation:`) &&
    baseline.failure?.includes(`native cache value`)
    ? `violation`
    : // A broken setup carries its failure's first lines, so the difference
      // says what broke.
      `broken: ${String(baseline.failure ?? `no failure text`)
        .split(`\n`)
        .slice(0, 6)
        .join(` | `)}`
}
const cacheState = (value) => (value ? `pass` : `violation`)
// Each phase's baseline outcome, and whether its check reused a stored run:
// only the cached check after the bytes were restored finds one (law 9, and
// the store must keep native runs: "gotta be fast", Kyle Mathews,
// 2026-12-17).
const cacheModel = ({ initial, target }) => ({
  baselines: [initial, !initial, !initial, initial, initial].map(cacheState),
  reuse: [false, false, false, target !== `clean environment child`, false],
})

async function cacheDriver(history, observe) {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), `gap-native-cache-oracle-`)),
  )
  try {
    const nativePackage = history.target === `package exports`
    if (nativePackage) {
      mkdirSync(join(dir, `node_modules`))
      symlinkSync(
        join(packageRoot, `..`, `..`, `node_modules`, `vitest`),
        join(dir, `node_modules`, `vitest`),
        process.platform === `win32` ? `junction` : `dir`,
      )
    } else {
      symlinkSync(
        join(packageRoot, `..`, `..`, `node_modules`),
        join(dir, `node_modules`),
        process.platform === `win32` ? `junction` : `dir`,
      )
    }
    writeFileSync(join(dir, `package.json`), JSON.stringify({ type: `module` }))
    writeFileSync(
      join(dir, `vitest.config.mjs`),
      `export default { test: { include: ['owner.test.mjs'] } }`,
    )
    const source = join(dir, `source.mjs`),
      dependency = join(dir, `dependency.mjs`)
    const packageDir = join(dir, `node_modules`, `native-transport-dep`)
    const body = (value) =>
      history.target === `selected source`
        ? `export async function run(){return ${value}}`
        : nativePackage
          ? JSON.stringify({
              name: `native-transport-dep`,
              type: `module`,
              exports: value ? `./true.mjs` : `./false.mjs`,
            })
          : `export const value = ${value}`
    if (history.target !== `selected source`)
      writeFileSync(
        source,
        nativePackage
          ? `export async function run(){ return (await import('native-transport-dep')).value }`
          : `export async function run(){ const dep = await import(new URL('./dependency.mjs', import.meta.url)); return dep.value }`,
      )
    if (nativePackage) {
      mkdirSync(packageDir)
      writeFileSync(join(packageDir, `true.mjs`), `export const value = true`)
      writeFileSync(join(packageDir, `false.mjs`), `export const value = false`)
    }
    const edited =
      history.target === `selected source`
        ? source
        : nativePackage
          ? join(packageDir, `package.json`)
          : dependency
    if (history.target !== `missing native dependency`)
      writeFileSync(edited, body(history.initial))
    writeFileSync(
      join(dir, `owner.test.mjs`),
      `
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { oracleProperty, differs, pass } from ${JSON.stringify(join(packageRoot, `dist/esm/index.js`))}
const source = new URL('./source.mjs', import.meta.url).href
oracleProperty({
  id: 'native cache value', owns: ['source.mjs'],
  law: { statement: 'The native value is true.', authority: 'cache fixture contract', limits: 'One native return value.' },
  histories: { enumerated: [0], states: [] }, model: () => true,
  driver: (_history, observe) => {
    ${
      history.target === `linked own output`
        ? `const made = mkdtempSync(new URL('./.made-', import.meta.url).pathname)
    writeFileSync(made + '/own.mjs', 'export const own = 1')
    symlinkSync(made, made + '.link', 'dir')
    readFileSync(made + '.link/own.mjs', 'utf8')
    mkdirSync(made + '/a/b', { recursive: true })
    const linked = spawnSync(process.execPath, ['--input-type=module', '-e', 'import(\\'node:fs\\').then(fs=>fs.statSync('+JSON.stringify(made + '/a')+')).then(()=>import('+JSON.stringify(made + '.link/own.mjs')+'))'], { encoding: 'utf8' })
    unlinkSync(made + '.link'); rmSync(made, { recursive: true })
    if (linked.status !== 0) throw new Error(linked.stderr)`
        : ``
    }
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'import('+JSON.stringify(source)+').then(async m=>console.log(await m.run()))'], { encoding: 'utf8'${history.target === `clean environment child` ? `, env: { PATH: process.env.PATH }` : ``} })
    observe('value', result.status === 0 ? result.stdout.trim() === 'true' : { status: result.status, stderr: result.stderr })
  },
  check: (_history, trace, expected) => differs('value', 'native cache value', trace[0]?.value, expected) ?? pass,
})
`,
    )
    const phases = []
    const reuse = []
    for (let index = 0; index < 5; index++) {
      if (index === 1) writeFileSync(edited, body(!history.initial))
      if (index === 3) {
        if (history.target === `missing native dependency`) unlinkSync(edited)
        else writeFileSync(edited, body(history.initial))
      }
      const out = join(dir, `report-${index}`)
      const args = [
        join(here, `index.mjs`),
        `--package`,
        dir,
        `--source`,
        `source.mjs`,
        `--only`,
        `source.mjs:M1`,
        `--contexts`,
        `1`,
        `--out`,
        out,
      ]
      if (index === 2 || index === 4) args.push(`--no-store`)
      const cli = spawnSync(process.execPath, args, {
        encoding: `utf8`,
        timeout: 60_000,
      })
      if (cli.status !== 0) throw new Error(`CLI ${cli.status}: ${cli.stderr}`)
      const report = JSON.parse(readFileSync(join(out, `results.json`), `utf8`))
      phases.push(baselineState(report))
      reuse.push((report.evidence?.reused ?? 0) > 0)
    }
    observe(`baselines`, phases)
    observe(`reuse`, reuse)
  } catch (error) {
    observe(`baselines`, { error: error.message })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

oracleProperty({
  id: `oracle-gaps.native-cache-inputs`,
  owns: [
    `oracle-gaps/child-schemata-loader.mjs`,
    `oracle-gaps/capture-setup.mjs`,
  ],
  law: {
    statement: `For every native selected source or native-only dependency, cached checks after an edit or byte-for-byte restoration report the same baseline law outcome as fresh checks on those bytes, and the cached check after the restoration reuses its stored run, while no earlier check does.`,
    authority: `README.md and check.mjs law 9: a stored run is reusable only while every input still has the content that run read; a cold no-store run is the reference.`,
    limits: `Seven bounded native ESM histories cross selected sources, dynamically imported native dependencies and package exports with initially passing and failing laws, plus an absent dependency created and removed. They restore the exact bytes or absence. Concurrent edits, custom loaders and non-ESM modules are not generated here.`,
  },
  histories: {
    enumerated: cacheHistories,
    states: [
      `selected source edited`,
      `native dependency edited`,
      `package exports edited`,
      `missing native dependency edited`,
      `clean environment child edited`,
      `linked own output edited`,
      `passing baseline restored`,
      `failing baseline restored`,
    ],
  },
  label: (h) => `${h.target}; initially ${h.initial ? `passing` : `failing`}`,
  model: cacheModel,
  driver: cacheDriver,
  reached: (history, trace) => {
    const phases = trace.find((row) => row.checkpoint === `baselines`)?.value
    if (!Array.isArray(phases) || phases.length !== 5) return []
    return [
      `${history.target} edited`,
      history.initial
        ? `passing baseline restored`
        : `failing baseline restored`,
    ]
  },
  check: (_history, trace, expected) =>
    differs(
      `baselines`,
      `native input content`,
      trace.find((row) => row.checkpoint === `baselines`)?.value,
      expected.baselines,
    ) ??
    differs(
      `reuse`,
      `native reuse`,
      trace.find((row) => row.checkpoint === `reuse`)?.value,
      expected.reuse,
    ) ??
    pass,
  calibrations: [
    {
      name: `cached edited source keeps the old verdict`,
      law: `native input content`,
      history: { enumerated: 1 },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `baselines`
            ? {
                ...row,
                value: row.value.map((value, index) =>
                  index === 1 ? row.value[0] : value,
                ),
              }
            : row,
        ),
    },
    {
      // A child that dropped the preload, reused anyway: its unlogged reads
      // could have changed.
      name: `a clean-environment child is reused`,
      law: `native reuse`,
      history: { enumerated: 7 },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `reuse`
            ? {
                ...row,
                value: row.value.map((value, index) => value || index === 3),
              }
            : row,
        ),
    },
    {
      // Native runs never stored: the restored bytes run again.
      name: `a restored native check runs again`,
      law: `native reuse`,
      history: { enumerated: 1 },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `reuse`
            ? { ...row, value: row.value.map(() => false) }
            : row,
        ),
    },
  ],
  // The full CLI self-check instruments each nested check too; determinism
  // repeats the complete edit/revert histories. Keep their cases and counts.
  timeout: 600_000,
})
