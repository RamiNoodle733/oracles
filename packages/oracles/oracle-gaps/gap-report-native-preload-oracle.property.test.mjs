/**
 * A native preload gives Node's loader the selected source's owning context.
 * Requiring it again under that same context preserves the installation
 * shortcut; a different context still installs its own loader.
 *
 * ```ts
 * require(preload) // → owning manifest/context reach Node's loader initializer
 * requireAgain(sameContext) // → less registration work than a fresh context
 * ```
 *
 * Manifest, log, task, activation, probes and budget distinguish contexts.
 * The driver reloads a real copied CommonJS preload, wraps node:module.register
 * to record its arguments and calls, and forwards each call to actual Node.
 * The context model uses only generated inputs. The cost comparison uses the
 * fresh installation in the same child as its deterministic native control.
 *
 * Only valid empty source manifests are generated. Malformed initialization,
 * mutations of collaborator arguments, loader input inventory and concurrent
 * installation are not established. Returned initializer records are sets;
 * only the separate cost law judges repeated registration work.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const fields = [`manifest`, `log`, `task`, `active`, `probes`, `budget`]
const arbitrary = fc.record({
  present: fc.boolean(),
  field: fc.constantFrom(...fields),
  repeats: fc.integer({ min: 2, max: 4 }),
  active: fc.boolean(),
  probe: fc.boolean(),
  task: fc.constantFrom(`first`, `named 🌍`, `other`),
})
// Canonicalize JSON representation only; neither expected context nor cost
// comes from a production scope, identity function or installation decision.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === `object`)
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    )
  return value
}
function contexts(h, home) {
  const first = {
    manifest: `${home}/first.json`,
    log: `${home}/first.log`,
    active: h.active ? 7 : null,
    task: h.task,
    probes: h.probe ? [7] : [],
    budget: `4096`,
  }
  const replacements = {
    manifest: `${home}/second.json`,
    log: `${home}/second.log`,
    active: h.active ? null : 7,
    task: `${h.task} > next`,
    probes: h.probe ? [] : [7],
    budget: `8192`,
  }
  return [first, { ...first, [h.field]: replacements[h.field] }]
}
function expected(h, initial = false) {
  return h.present
    ? contexts(h, `<fixture>`)
        .slice(0, initial ? 1 : 2)
        .map((context) =>
          canonical({
            url: `file://<fixture>/child-schemata-loader.mjs`,
            data: {
              manifest: context.manifest,
              runtime: `<fixture>/child-schemata.cjs`,
              log: context.log,
              context,
            },
          }),
        )
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    : []
}
async function driver(h, observe) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `gap-native-preload-`)))
  let primary
  try {
    try {
      const { default: delivery } = await import('./runtime-sources.cjs')
      // The runtime files the check copies beside the preload (check.mjs):
      // the loader reads inputs.mjs and paths.mjs too.
      for (const name of [
        `child-schemata.cjs`,
        `child-schemata-loader.mjs`,
        `native-runtime.cjs`,
        `runtime-sources.cjs`,
        `mutation-switch.cjs`,
        `inputs.mjs`,
        `paths.mjs`,
      ])
        delivery.copyRuntimeSource(join(here, name), join(dir, name))
    } catch (error) {
      observe(`installed`, {
        error: String(error).replaceAll(dir, `<fixture>`).replaceAll(`\\`, `/`),
      })
      return
    }
    const [first, second] = contexts(h, dir)
    for (const file of [`first.json`, `second.json`])
      writeFileSync(join(dir, file), `[]`)
    const script = `const native = require('node:module');
const original = native.register;
const records = [];
let calls = 0;
native.register = function(url, options) {
  calls++;
  records.push(JSON.parse(JSON.stringify({url:String(url),data:options.data})));
  return Reflect.apply(original,this,[url,options]);
};
const preload = ${JSON.stringify(join(dir, `child-schemata.cjs`))};
function set(context) {
  process.env.ORACLE_GAPS_CHILD_WRITES = context.log;
  process.env.ORACLE_GAPS_CHILD_MUTANT = JSON.stringify(context.active);
  process.env.ORACLE_GAPS_CHILD_TEST = context.task;
  process.env.ORACLE_GAPS_CHILD_PROBES = JSON.stringify(context.probes);
  process.env.ORACLE_GAPS_CHILD_BUDGET = context.budget;
  if (${h.present}) process.env.ORACLE_GAPS_CHILD_SCHEMATA = context.manifest;
  else delete process.env.ORACLE_GAPS_CHILD_SCHEMATA;
}
function load() { delete require.cache[require.resolve(preload)]; require(preload); }
delete globalThis.__oracleGapsChild;
try {
  set(${JSON.stringify(first)}); load();
  const initialRecords = records.slice();
  const initialLegacy = ${h.present} ? globalThis.__oracleGapsChild.b(7,true) : null;
  const repeated = [];
  for (let i=0;i<${h.repeats};i++) { const before=calls; load(); repeated.push(calls-before); }
  const beforeFresh = calls;
  set(${JSON.stringify(second)}); load();
  const finalLegacy = ${h.present} ? globalThis.__oracleGapsChild.b(7,true) : null;
  console.log(JSON.stringify({initialRecords,initialLegacy,records,repeated,fresh:calls-beforeFresh,finalLegacy}));
} finally { native.register=original; }
`
    const child = spawnSync(
      process.execPath,
      [`--require`, join(dir, `native-runtime.cjs`), `-e`, script],
      {
        encoding: `utf8`,
        timeout: 15_000,
        env: { ...process.env },
      },
    )
    if (child.error) throw child.error
    if (child.status === 86)
      throw new Error(`owning runner cut the preload fixture`)
    if (child.status !== 0) {
      observe(`installed`, {
        status: child.status,
        error: child.stderr
          .replaceAll(dir, `<fixture>`)
          .replaceAll(`\\`, `/`)
          .replace(/\(node:\d+\)/g, `(node)`),
      })
      return
    }
    try {
      const result = JSON.parse(child.stdout.trim())
      const fixturePath = (path) =>
        path.replaceAll(dir, `<fixture>`).replaceAll(`\\`, `/`)
      const normalize = (records) =>
        [
          ...new Map(
            records
              .map((r) =>
                canonical({
                  ...r,
                  // Normalize decoded paths: JSON escapes Windows separators.
                  // Loader instance query strings do not identify owner data.
                  url: `file://` + fixturePath(fileURLToPath(r.url)),
                  data: {
                    ...r.data,
                    manifest: fixturePath(r.data.manifest),
                    runtime: fixturePath(r.data.runtime),
                    context: {
                      ...r.data.context,
                      manifest: fixturePath(r.data.context.manifest),
                      log: fixturePath(r.data.context.log),
                    },
                    ...(r.data.log === undefined
                      ? {}
                      : {
                          log: fixturePath(r.data.log),
                        }),
                  },
                }),
              )
              .map((r) => [JSON.stringify(r), r]),
          ).values(),
        ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      observe(`initial`, {
        records: normalize(result.initialRecords),
        legacy: result.initialLegacy,
      })
      observe(`installed`, {
        records: normalize(result.records),
        repeated: result.repeated,
        fresh: result.fresh,
        legacy: result.finalLegacy,
      })
    } catch (error) {
      observe(`installed`, { error: String(error) })
    }
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (cleanup) {
      if (primary)
        throw new AggregateError(
          [primary, cleanup],
          `preload driver and cleanup failed`,
          { cause: primary },
        )
      throw cleanup
    }
  }
}
const constructed = [
  {
    name: `absent selection`,
    enters: [`absent`],
    build: (h) => ({ ...h, present: false }),
  },
  ...fields.map((field) => ({
    name: `changed ${field}`,
    enters: [field],
    build: (h) => ({ ...h, present: true, field }),
  })),
]
const histories = {
  arbitrary,
  runs: 25,
  bases: 1,
  fixedSeeds: [20261209],
  constructed,
  states: [`absent`, ...fields],
}
const reached = (h, trace) =>
  trace.some(
    (r) => r.checkpoint === `installed` && Array.isArray(r.value.records),
  )
    ? [h.present ? h.field : `absent`]
    : []
const limits = `Valid empty source manifests; six independently changed context fields; two to four same-context reloads; actual Node register receives every call. Malformed manifests, argument mutation and concurrent installations are not generated.`
oracleProperty({
  id: `oracle-gaps.native-preload-context`,
  owns: [`oracle-gaps/child-schemata.cjs`, `oracle-gaps/native-runtime.cjs`],
  law: {
    statement: `For every generated valid native setup, Node's loader initializer receives the owning manifest, runtime location, log and context, before require returns; the current legacy source-string switch remains executable, and absent selection installs no loader.`,
    authority: `README native source-delivery and owning-runtime identity contract, including legacy native source support. The loader's initialize(data) boundary receives its manifest, runtime, log and owning context. Existing runtime-source-copy law covers legacy string entries.`,
    limits,
  },
  histories,
  model: (h) => ({
    initial: expected(h, true),
    final: expected(h),
    initialLegacy: h.present ? !h.active : null,
    finalLegacy: h.present
      ? h.field === `active`
        ? h.active
        : !h.active
      : null,
  }),
  driver,
  reached,
  check: (_h, trace, wanted) => {
    const initial = trace.find((r) => r.checkpoint === `initial`)?.value
    const final = trace.find((r) => r.checkpoint === `installed`)?.value
    return (
      differs(
        `initial`,
        `native initializer context`,
        initial?.records,
        wanted.initial,
      ) ??
      differs(
        `initial`,
        `native initializer context`,
        initial?.legacy,
        wanted.initialLegacy,
      ) ??
      differs(
        `installed`,
        `native initializer context`,
        final?.records,
        wanted.final,
      ) ??
      differs(
        `installed`,
        `native initializer context`,
        final?.legacy,
        wanted.finalLegacy,
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: `initial context arrives too late`,
      history: { constructed: `changed task` },
      law: `native initializer context`,
      corrupt: (trace) =>
        trace.map((r) =>
          r.checkpoint === `initial`
            ? { ...r, value: { ...r.value, records: [] } }
            : r,
        ),
    },
  ],
})
oracleProperty({
  id: `oracle-gaps.native-preload-work`,
  owns: [`oracle-gaps/child-schemata.cjs`, `oracle-gaps/native-runtime.cjs`],
  law: {
    statement: `For every generated valid native setup, every identical-context reload uses less registration work than a fresh context; absent selection performs no registration.`,
    authority: `Maintainer decision 2026-11-12: a shortcut for speed is owed a deterministic cost law (gap-report-oracle.property.test.mjs law 4; also used by session-metadata-work). Native node:module.register calls on a fresh context supply the host control for the preload's cached-installation shortcut.`,
    limits,
  },
  histories,
  model: () => true,
  driver,
  reached,
  check: (h, trace, wanted) => {
    const actual = trace.find((r) => r.checkpoint === `installed`)?.value
    return (
      differs(
        `installed`,
        `cached native registration`,
        Array.isArray(actual?.repeated) &&
          actual.repeated.length === h.repeats &&
          (h.present
            ? typeof actual.fresh === `number` &&
              actual.repeated.every((n) => n < actual.fresh)
            : actual.repeated.every((n) => n === 0) && actual.fresh === 0),
        wanted,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: `cached registration repeated`,
      history: { constructed: `changed task` },
      law: `cached native registration`,
      corrupt: (trace) =>
        trace.map((r) =>
          r.checkpoint === `installed`
            ? {
                ...r,
                value: {
                  ...r.value,
                  repeated: r.value.repeated.map(() => r.value.fresh),
                },
              }
            : r,
        ),
    },
  ],
})
