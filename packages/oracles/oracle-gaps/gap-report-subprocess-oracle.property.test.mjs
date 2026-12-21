/**
 * The shared mutation switch preserves JavaScript's value and evaluation
 * effects except at the selected operator. The native loader preserves its
 * delegate's metadata and source syntax while inserting that switch runtime.
 * Native resolution forwards its request and prevents unsafe evidence reuse.
 *
 * ```ts
 * switch.b(site, true) // → true, or false when this site's mutant is selected
 * switch.cond(yes, no, value) // → value, or the selected forced truth value
 * load(url, context, delegate) // → delegate metadata plus instrumented ESM
 * resolve(request, context, delegate) // → delegate result, with native reuse disabled
 * ```
 *
 * Baseline comparisons report operands and conservative infection evidence.
 * Native operators predict the switch observations independently.
 * The loader grammar varies source endings, metadata, requests and module
 * formats. Parsing and tokens check source preservation, rather than checking
 * only that the output contains an import. Resolver histories include failure
 * and unwritable telemetry channels; transport histories receive those marks
 * in real child processes and check cached results against cold results.
 *
 * These are component-boundary contracts. OS loading, nested workers and
 * evidence-store receiving behavior are checked by the transport oracle and
 * native subprocess witnesses. Reentrant optional-call token changes and their
 * source oracle remain on the preserved follow-up branch.
 */
import loaderFs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { vi } from 'vitest'
import * as loaderAPI from './child-schemata-loader.mjs'
import ts from 'typescript-for-tanstack-oracles'
import fc from 'fast-check'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { differs, oracleProperty, pass } from '../src/index.js'
import mutationSwitch from './mutation-switch.cjs'
import { initialize, load } from './child-schemata-loader.mjs'

// The shared switch owes the original JavaScript value with no active mutant,
// and the one selected operator's value when its site is active. A baseline
// comparison also reports its operands and conservative infection evidence;
// callbacks must not evaluate an operand again. Native JavaScript operators
// are the reference, not the switch's own comparator or classifier.
//
const SWITCH_VALUES = [
  `undefined`,
  `null`,
  `false`,
  `true`,
  `zero`,
  `negative zero`,
  `one`,
  `negative one`,
  `nan`,
  `infinity`,
  `empty string`,
  `numeric string`,
  `text`,
  `bigint`,
  `symbol`,
  `object one`,
  `object string`,
  `object throws`,
  `function`,
]
const SWITCH_OPS = [`===`, `!==`, `<`, `<=`, `>`, `>=`]
const SWITCH_OPPOSITE = {
  '===': `!==`,
  '!==': `===`,
  '<': `<=`,
  '<=': `<`,
  '>': `>=`,
  '>=': `>`,
}
// The native evaluator is a separately trusted language implementation. It
// predicts comparison values, errors and coercion effects directly from an
// operator, rather than reproducing production's comparison dispatch.
const NATIVE_SWITCH_COMPARE = Object.fromEntries(
  SWITCH_OPS.map((op) => [op, new Function(`a`, `b`, `return a ${op} b`)]),
)
function switchValue(index, effects) {
  const primitive = [
    undefined,
    null,
    false,
    true,
    0,
    -0,
    1,
    -1,
    NaN,
    Infinity,
    ``,
    `1`,
    `text`,
    1n,
    Symbol(`value`),
  ]
  if (index < primitive.length) return primitive[index]
  const value = index === 18 ? function callable() {} : {}
  value[Symbol.toPrimitive] = () => {
    effects.count++
    if (index === 17) throw new RangeError(`coercion`)
    return index === 16 ? `1` : 1
  }
  return value
}
const switchShape = (value, input) => ({
  kind: typeof value,
  value:
    value === null
      ? `null`
      : typeof value === `object` ||
          typeof value === `function` ||
          typeof value === `symbol`
        ? ``
        : Object.is(value, -0)
          ? `-0`
          : String(value),
  sameInput: Object.is(value, input),
})
function switchInputs(h) {
  const effects = { count: 0 }
  const a = switchValue(h.a, effects),
    b = h.same ? a : switchValue(h.b, effects)
  return { a, b, effects }
}
function switchOutcome(call, a) {
  try {
    return { value: switchShape(call(), a) }
  } catch (error) {
    return { error: error.name }
  }
}
const switchMethods = [`m`, `v`, `not`, `b`, `cond`, `chain`, ...SWITCH_OPS]
function nativeSwitchModel(h) {
  return switchMethods.map((method) => {
    const { a, b, effects } = switchInputs(h)
    const callbacks = []
    if (method !== `v`) callbacks.push([`hit`, 1])
    let result
    if (SWITCH_OPS.includes(method)) {
      if (h.active === null) callbacks.push([`operand`, 1, true, true])
      const reference = NATIVE_SWITCH_COMPARE[method]
      const swapped = NATIVE_SWITCH_COMPARE[SWITCH_OPPOSITE[method]]
      const object = (v) =>
        v !== null && (typeof v === `object` || typeof v === `function`)
      let infects = object(a) || object(b)
      if (h.active === null && !infects) {
        try {
          infects = reference(a, b) !== swapped(a, b)
        } catch {
          /* A throwing primitive comparison records no infection. */
        }
      }
      if (h.active === null && infects) callbacks.push([`infect`, 1])
      result = switchOutcome(
        () => (h.active === 1 ? swapped : reference)(a, b),
        a,
      )
    } else {
      const operations = {
        m: () => h.active === 1,
        v: () => a,
        not: () => (h.active === 1 ? a : !a),
        b: () => (h.active === 1 ? !h.boolean : h.boolean),
        cond: () => (h.active === 1 ? true : h.active === 2 ? false : a),
        chain: () => {
          if (h.active === 1 && a == null) throw new TypeError(`nullish`)
          return a
        },
      }
      if ([`m`, `not`, `b`].includes(method)) callbacks.push([`infect`, 1])
      if (method === `cond`)
        callbacks.push(
          [`hit`, 2],
          [`infect`, a ? 2 : 1],
          [`outcome`, 1, Boolean(a)],
        )
      if (method === `chain` && a == null) callbacks.push([`infect`, 1])
      result = switchOutcome(operations[method], a)
    }
    return { method, result, callbacks, coercions: effects.count }
  })
}
function runSharedSwitch(h, observe) {
  const rows = switchMethods.map((method) => {
    const { a, b, effects } = switchInputs(h)
    const callbacks = []
    const runtime = mutationSwitch({
      active: h.active,
      hit: (id) => callbacks.push([`hit`, id]),
      infect: (id) => callbacks.push([`infect`, id]),
      operand: (id, left, right) =>
        callbacks.push([
          `operand`,
          id,
          Object.is(left, a),
          Object.is(right, b),
        ]),
      outcome: (id, value) => callbacks.push([`outcome`, id, value]),
    })
    const operations = {
      m: () => runtime.m(1),
      v: () => runtime.v(a),
      not: () => runtime.not(1, a),
      b: () => runtime.b(1, h.boolean),
      cond: () => runtime.cond(1, 2, a),
      chain: () => runtime.chain(1, a),
    }
    const result = switchOutcome(
      SWITCH_OPS.includes(method)
        ? () => runtime.cmp(1, a, b, method)
        : operations[method],
      a,
    )
    return { method, result, callbacks, coercions: effects.count }
  })
  observe(`runtime`, rows)
}
const SWITCH_STATES = SWITCH_VALUES.map((v) => `operand ${v}`).concat([
  `unmutated`,
  `selected`,
  `other selected`,
  `false condition`,
  `true condition`,
  `false literal`,
  `true literal`,
  `false branch selected`,
  `reference shared`,
  `reference distinct`,
])
const SWITCH_BASE = { active: null, a: 4, b: 6, boolean: true, same: false }
const switchReached = (h) => [
  `operand ${SWITCH_VALUES[h.a]}`,
  h.active === null
    ? `unmutated`
    : h.active === 1
      ? `selected`
      : `other selected`,
  h.a <= 2 || h.a === 4 || h.a === 5 || h.a === 8 || h.a === 10
    ? `false condition`
    : `true condition`,
  h.boolean ? `true literal` : `false literal`,
  ...(h.active === 2 ? [`false branch selected`] : []),
  ...(h.a >= 15 && (h.same || h.b >= 15)
    ? [h.same ? `reference shared` : `reference distinct`]
    : []),
]
oracleProperty({
  id: `oracle-gaps.subprocess-switch`,
  owns: [`oracle-gaps/mutation-switch.cjs`],
  law: {
    statement: `For every emitted operator and legal operand, the switch preserves the original result or applies exactly the selected mutation, and its baseline callbacks report reach, operands, infection and original branch outcomes without extra coercion.`,
    authority: `schemata.mjs operator contract (lines 1–56), and capture-setup.mjs baseline infection/operand contract.`,
    limits: `The grammar includes every comparison, primitive kind, coercing objects and callable references, with bounded primitive contents. Reentrant and interleaved optional-call identity remains the existing protocol's limitation, tracked in the separate follow-up; process transport is judged separately.`,
  },
  histories: {
    arbitrary: fc.record({
      active: fc.constantFrom(null, 1, 2, 99),
      a: fc.integer({ min: 0, max: SWITCH_VALUES.length - 1 }),
      b: fc.integer({ min: 0, max: SWITCH_VALUES.length - 1 }),
      boolean: fc.boolean(),
      same: fc.boolean(),
    }),
    runs: 100,
    fixedSeeds: [20261207],
    states: SWITCH_STATES,
    bases: 1,
    constructed: [
      ...SWITCH_VALUES.map((v, a) => ({
        name: `operand ${v}`,
        enters: [`operand ${v}`],
        build: (h) => ({ ...h, a }),
      })),
      {
        name: `unmutated`,
        enters: [`unmutated`],
        build: (h) => ({ ...h, active: null }),
      },
      {
        name: `selected`,
        enters: [`selected`],
        build: (h) => ({ ...h, active: 1 }),
      },
      {
        name: `other selected`,
        enters: [`other selected`],
        build: (h) => ({ ...h, active: 99 }),
      },
      {
        name: `false condition`,
        enters: [`false condition`],
        build: (h) => ({ ...h, a: 2 }),
      },
      {
        name: `false literal`,
        enters: [`false literal`],
        build: (h) => ({ ...h, boolean: false }),
      },
      {
        name: `true literal`,
        enters: [`true literal`],
        build: (h) => ({ ...h, boolean: true }),
      },
      {
        name: `false branch selected`,
        enters: [`false branch selected`],
        build: (h) => ({ ...h, active: 2, a: 3 }),
      },
      {
        name: `reference shared`,
        enters: [`reference shared`],
        build: (h) => ({ ...h, a: 15, b: 15, same: true }),
      },
      {
        name: `reference distinct`,
        enters: [`reference distinct`],
        build: (h) => ({ ...h, a: 15, b: 15, same: false }),
      },
      {
        name: `true condition`,
        enters: [`true condition`],
        build: (h) => ({ ...h, a: 3 }),
      },
    ],
    fixed: [{ name: `unchanged primitive comparisons`, history: SWITCH_BASE }],
  },
  reached: switchReached,
  model: nativeSwitchModel,
  driver: runSharedSwitch,
  check: (_h, trace, expected) =>
    differs(`runtime`, `runtime semantics`, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: `a lost operator result`,
      law: `runtime semantics`,
      history: { fixed: `unchanged primitive comparisons` },
      corrupt: (trace) => trace.map((row) => ({ ...row, value: [] })),
    },
  ],
})

// BEGIN LOADER ORACLE
// The load hook changes a program's envelope, not its meaning: a selected
// ESM file gains one runtime import, its body tokens and initial hashbang stay
// valid, and Node receives every field returned by the next loader. A hashbang
// at EOF is a complete JavaScript program, even without a trailing newline.
// The independent TypeScript parser checks syntax and token preservation;
// metadata values come from the history, never the production loader.
const loaderTerminators = {
  none: ``,
  lf: `\n`,
  crlf: `\r\n`,
  cr: `\r`,
  ls: `\u2028`,
  ps: `\u2029`,
  eof: ``,
}
const loaderSource = (h) => {
  const header =
    h.shebang === `none`
      ? ``
      : `#!${h.interpreter}${loaderTerminators[h.shebang]}`
  return h.shebang === `eof`
    ? header
    : `${header}export const marker = ${JSON.stringify(h.literal)}`
}
// Token ranges for imports are removed only from the observed program view.
// Their count and destination are checked separately, so no added import can
// disappear from the judgment. Whitespace differences remain an allowed choice.
const loaderProgram = (source) => {
  const parsed = ts.createSourceFile(
    `source.mjs`,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  )
  const imports = parsed.statements.filter(ts.isImportDeclaration)
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    source,
  )
  const tokens = []
  for (
    let kind = scanner.scan();
    kind !== ts.SyntaxKind.EndOfFileToken;
    kind = scanner.scan()
  ) {
    const at = scanner.getTokenPos()
    if (!imports.some((node) => at >= node.getStart(parsed) && at < node.end))
      tokens.push([kind, scanner.getTokenText()])
  }
  return {
    syntax: parsed.parseDiagnostics.length === 0,
    imports: imports.map((node) => node.moduleSpecifier.text),
    tokens,
  }
}
const loaderMetadata = (h) => ({
  format: h.format,
  shortCircuit: h.shortCircuit,
  responseURL: `file:///virtual/${h.tag}.mjs`,
  extension: h.metadata,
})
const loaderStates = [
  `selected ESM`,
  `unchanged format`,
  `unselected file`,
  `nonfile URL`,
  ...Object.keys(loaderTerminators).map((kind) => `hashbang ${kind}`),
]
const loaderArbitrary = fc.record({
  request: fc.constantFrom(`selected`, `other`, `builtin`),
  format: fc.constantFrom(`module`, `commonjs`, `module-typescript`, `custom`),
  shebang: fc.constantFrom(...Object.keys(loaderTerminators)),
  interpreter: fc.constantFrom(
    `/usr/bin/env node`,
    `/bin/node`,
    `node --flag`,
    `a b`,
  ),
  literal: fc.string({ unit: `binary`, maxLength: 24 }),
  shortCircuit: fc.boolean(),
  tag: fc.integer({ min: 0, max: 99 }),
  metadata: fc.record({ marker: fc.integer(), enabled: fc.boolean() }),
})
const delegatedLoaderHistory = (h) => ({
  ...h,
  literal: `delegated:${h.literal}`,
  interpreter: `${h.interpreter}-delegated`,
})
const loaderSelected = (h) => h.request === `selected` && h.format === `module`
const loaderReach = (h) => [
  `hashbang ${h.shebang}`,
  ...(loaderSelected(h) ? [`selected ESM`] : []),
  ...(h.request === `selected` && h.format !== `module`
    ? [`unchanged format`]
    : []),
  ...(h.request === `other` ? [`unselected file`] : []),
  ...(h.request === `builtin` ? [`nonfile URL`] : []),
]

oracleProperty({
  id: `oracle-gaps.subprocess-loader`,
  owns: [`oracle-gaps/child-schemata-loader.mjs`],
  law: {
    statement: `The native loader substitutes only a selected ESM file, preserving valid syntax, its initial hashbang, original body tokens and source strings, and every delegated result field; exactly one runtime import is added and every load delegates exactly once. Other formats and paths are unchanged.`,
    authority: `Issue #387's harness-only instrumentation contract; Node.js module customization hooks, load(url, context, nextLoad), which return format and source; ECMAScript lexical grammar HashbangComment and LineTerminator.`,
    limits: `Program bodies are one string-valued named export, or empty for an EOF hashbang, with four representative interpreter strings and literals of up to 24 Unicode code points. TypeScript is the independent JavaScript syntax recognizer. Actual Node imports and worker propagation have separate native witnesses in oracle-gaps-child-schemata.test.ts. CommonJS, TypeScript and custom-loader formats keep their original source.`,
  },
  histories: {
    arbitrary: loaderArbitrary,
    runs: 25,
    fixedSeeds: [20261207],
    states: loaderStates,
    bases: 1,
    constructed: [
      ...Object.keys(loaderTerminators).map((shebang) => ({
        name: `selected ESM hashbang ${shebang}`,
        enters: [`selected ESM`, `hashbang ${shebang}`],
        build: (base) => ({
          ...base,
          request: `selected`,
          format: `module`,
          shebang,
        }),
      })),
      {
        name: `unselected file`,
        enters: [`unselected file`],
        build: (base) => ({ ...base, request: `other`, format: `module` }),
      },
      {
        name: `nonfile URL`,
        enters: [`nonfile URL`],
        build: (base) => ({ ...base, request: `builtin` }),
      },
      {
        name: `unchanged format`,
        enters: [`unchanged format`],
        build: (base) => ({ ...base, request: `selected`, format: `commonjs` }),
      },
    ],
  },
  // A model of preservation: the caller-supplied result fields and program
  // tokens are owed unchanged. Only the runtime-import count is conditional.
  model: (h) => ({
    calls: 1,
    metadata: loaderMetadata(h),
    syntax: true,
    tokens: loaderProgram(
      loaderSource(loaderSelected(h) ? h : delegatedLoaderHistory(h)),
    ).tokens,
    runtimeImports: loaderSelected(h) ? 1 : 0,
    foreignImports: 0,
    hashbang:
      h.shebang === `none`
        ? null
        : `#!${loaderSelected(h) ? h.interpreter : delegatedLoaderHistory(h).interpreter}`,
  }),
  driver: async (h, observe) => {
    const dir = mkdtempSync(join(tmpdir(), `gap-loader-`))
    try {
      const file = join(dir, `source.mjs`),
        manifest = join(dir, `sources.json`),
        runtime = join(dir, `runtime.cjs`)
      const source = loaderSource(h),
        runtimeURL = pathToFileURL(runtime).href
      writeFileSync(manifest, JSON.stringify([[file, source]]))
      initialize({ manifest, runtime })
      let calls = 0
      const got = await load(
        h.request === `builtin`
          ? `node:fs`
          : pathToFileURL(
              h.request === `selected` ? file : join(dir, `other.mjs`),
            ).href,
        {},
        async () => {
          calls++
          return {
            ...loaderMetadata(h),
            source: loaderSource(delegatedLoaderHistory(h)),
          }
        },
      )
      const { source: served, ...metadata } = got
      const parsed = loaderProgram(served)
      for (const state of loaderReach(h)) observe(`reach`, state)
      observe(`result`, {
        calls,
        metadata,
        syntax: parsed.syntax,
        tokens: parsed.tokens,
        runtimeImports: parsed.imports.filter((url) => url === runtimeURL)
          .length,
        foreignImports: parsed.imports.filter((url) => url !== runtimeURL)
          .length,
        // Tokenization skips hashbang trivia. Compare its complete line,
        // including absence, independently of program-token preservation.
        hashbang: /^#![^\r\n\u2028\u2029]*/.exec(served)?.[0] ?? null,
      })
    } catch (error) {
      observe(`result`, { error: error.name })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  check: (_history, trace, expected) =>
    differs(
      `result`,
      `native loading`,
      trace.find((row) => row.checkpoint === `result`)?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: `hashbang interpreter has an extra suffix`,
      law: `native loading`,
      history: { constructed: `selected ESM hashbang eof` },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result`
            ? {
                ...row,
                value: {
                  ...row.value,
                  hashbang: `${row.value.hashbang}-delegated`,
                },
              }
            : row,
        ),
    },
    {
      name: `unrequested hashbang added`,
      law: `native loading`,
      history: { constructed: `selected ESM hashbang none` },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result`
            ? { ...row, value: { ...row.value, hashbang: `#!/extra` } }
            : row,
        ),
    },
    {
      name: `delegated format discarded`,
      law: `native loading`,
      history: { constructed: `selected ESM hashbang lf` },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result`
            ? {
                ...row,
                value: {
                  ...row.value,
                  metadata: { ...row.value.metadata, format: undefined },
                },
              }
            : row,
        ),
    },
  ],
})

// Native resolution can consult package exports, imports and missing paths
// before load() sees a file. Those reads decide which file an import names,
// so the loader logs them as the unit's inputs: the nearest package.json of
// the importing file and of the resolved file (each package.json looked for
// on the way, and the one found), every node_modules directory a bare
// import's lookup passes, the resolved file, and, for a relative or file
// import that fails, the path it named. A unit is uncacheable only when that
// log cannot be written (`<log>.lost`). Builtins and data: imports read no
// file. Logging never changes delegation. (Decision by Kyle Mathews,
// 2026-12-17: the store must keep native runs, "gotta be fast"; it replaces
// the mark that made every non-builtin resolution uncacheable.)
const loaderResolutionKinds = [`builtin`, `relative`, `file`, `package`, `data`]
const loaderResolutionModes = [
  `off`,
  `healthy`,
  `marker blocked`,
  `log blocked`,
]
const loaderResolutionArbitrary = fc.record({
  kind: fc.constantFrom(...loaderResolutionKinds),
  mode: fc.constantFrom(...loaderResolutionModes),
  reject: fc.boolean(),
  tag: fc.integer({ min: 0, max: 99 }),
  // Where a bare import's package is installed: beside the importing file,
  // or one directory up, so the lookup passes an absent node_modules first.
  installedAt: fc.constantFrom(`app`, `root`),
})
const loaderResolutionRequest = (h) =>
  ({
    builtin: `node:fs`,
    relative: `./dep-${h.tag}.mjs`,
    // A file URL as the platform spells an absolute path: on Windows with the
    // current drive, which the driver names back to /virtual.
    file: pathToFileURL(`/virtual/dep-${h.tag}.mjs`).href,
    package: `dep-${h.tag}`,
    data: `data:text/javascript,export default ${h.tag}`,
  })[h.kind]
// The fixture, under the driver's directory `<dir>`: `<dir>/package.json`,
// the importing file `<dir>/app/main.mjs`, and the package `dep-<tag>`,
// with its own package.json, in `<dir>/app/node_modules` or
// `<dir>/node_modules`.
const packageDirOf = (h) =>
  `<dir>/${h.installedAt === `app` ? `app/` : ``}node_modules/dep-${h.tag}`
const resolvedOf = (h) =>
  h.kind === `package`
    ? `${packageDirOf(h)}/index.mjs`
    : h.kind === `file`
      ? `/virtual/dep-${h.tag}.mjs`
      : `<dir>/dep-${h.tag}.mjs`
// The inputs a resolution logs, as the law names them.
const resolutionKeys = (h) => {
  if (h.kind === `builtin` || h.kind === `data`) return []
  const keys = [
    `stat:<dir>/app/package.json`,
    `stat:<dir>/package.json`,
    `fs:<dir>/package.json`,
  ]
  if (h.kind === `package`) {
    keys.push(`stat:<dir>/app/node_modules/dep-${h.tag}`)
    if (h.installedAt === `root`)
      keys.push(`stat:<dir>/node_modules/dep-${h.tag}`)
  }
  if (h.reject) {
    if (h.kind === `relative`) keys.push(`stat:<dir>/app/dep-${h.tag}.mjs`)
    if (h.kind === `file`) keys.push(`stat:/virtual/dep-${h.tag}.mjs`)
  } else {
    const resolved = resolvedOf(h)
    keys.push(`fs:${resolved}`)
    if (h.kind === `package`)
      keys.push(
        `stat:${packageDirOf(h)}/package.json`,
        `fs:${packageDirOf(h)}/package.json`,
      )
    else if (h.kind === `file`)
      keys.push(`stat:/virtual/package.json`, `stat:/package.json`)
  }
  return [...new Set(keys)].sort()
}
const loaderResolutionState = (h) => [
  `resolution ${h.kind}`,
  `telemetry ${h.mode}`,
  ...(h.reject ? [`failed resolution`] : []),
  ...(h.kind === `package` ? [`package installed at ${h.installedAt}`] : []),
]
oracleProperty({
  id: `oracle-gaps.native-resolution`,
  owns: [`oracle-gaps/child-schemata-loader.mjs`],
  law: {
    statement: `A non-builtin native resolution logs, as its unit's inputs and with their hashes, the nearest package.json of the importing file and of the resolved file (each package.json looked for on the way, and the one found), every node_modules directory a bare import's lookup passes up to the one it finds, the resolved file, and, when a relative or file import fails, the path it named; it never makes its unit uncacheable except when that log cannot be written. Builtin and data: imports log nothing, and logging preserves the delegated result or error.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: the store must keep native runs ("gotta be fast"), replacing the mark that made every non-builtin resolution uncacheable; the gap CLI's adopted cold-versus-cached equality law (gap-report-oracle.property.test.mjs, and oracle-gaps.native-cache-inputs); Node module customization resolve(specifier, context, nextResolve), node:module isBuiltin, and Node's ESM resolution (package scope lookup, node_modules lookup).`,
    limits: `One controlled resolution per history, with a fake delegate; the inputs are those of Node's default ESM resolver for relative, file, bare and data: imports, not of a custom resolver or of CommonJS require. Conditions, the environment and Node's flags are not logged: a change to them restarts the daemon. Native selected-source, dependency, exports-redirection and missing-dependency edits have receiving cache histories in gap-report-transport-oracle.property.test.mjs.`,
  },
  histories: {
    arbitrary: loaderResolutionArbitrary,
    runs: 25,
    fixedSeeds: [20261207],
    bases: 1,
    states: [
      ...loaderResolutionKinds.map((kind) => `resolution ${kind}`),
      ...loaderResolutionModes.map((mode) => `telemetry ${mode}`),
      `failed resolution`,
      `package installed at app`,
      `package installed at root`,
    ],
    constructed: [
      ...loaderResolutionKinds.map((kind) => ({
        name: `native ${kind}`,
        enters: [`resolution ${kind}`],
        build: (base) => ({ ...base, kind, mode: `healthy` }),
      })),
      ...loaderResolutionModes.map((mode) => ({
        name: `channel ${mode}`,
        enters: [`telemetry ${mode}`],
        build: (base) => ({ ...base, mode, kind: `relative` }),
      })),
      {
        name: `missing dependency`,
        enters: [`failed resolution`, `resolution relative`],
        build: (base) => ({
          ...base,
          mode: `healthy`,
          kind: `relative`,
          reject: true,
        }),
      },
      ...[`app`, `root`].map((installedAt) => ({
        name: `a package installed at ${installedAt}`,
        enters: [`package installed at ${installedAt}`, `resolution package`],
        build: (base) => ({
          ...base,
          mode: `healthy`,
          kind: `package`,
          reject: false,
          installedAt,
        }),
      })),
    ],
  },
  model: (h) => ({
    calls: 1,
    request: loaderResolutionRequest(h),
    context: {
      conditions: [`condition-${h.tag}`],
      parentURL: `file://<dir>/app/main.mjs`,
    },
    status: h.reject ? `rejected` : `returned`,
    result: h.reject
      ? {
          name: `Error`,
          code: `ERR_MODULE_NOT_FOUND`,
          message: `missing-${h.tag}`,
        }
      : {
          url: `file://${resolvedOf(h)}`,
          format: `module`,
          shortCircuit: false,
        },
    unexpectedWrites: 0,
    // Off, the loader logs nothing; healthy, or with the marker blocked, it
    // logs the inputs; with the log blocked, it marks the unit lost.
    keys: h.mode === `off` || h.mode === `log blocked` ? [] : resolutionKeys(h),
    hashed: true,
    uncacheable: h.mode === `log blocked` && resolutionKeys(h).length > 0,
  }),
  driver: async (h, observe) => {
    const dir = loaderFs.realpathSync(
      mkdtempSync(join(tmpdir(), `gap-resolve-`)),
    )
    // The driver's directory and the file import's `/virtual`, as the model
    // names them, in a URL (which on Windows has a drive and percent-encodes
    // a short name's `~`) and in a logged path, whose separators and root
    // (on Windows, the current drive's) are the platform's.
    const dirURL = pathToFileURL(dir).href
    const virtualURL = pathToFileURL(`/virtual`).href
    const named = (text) =>
      text
        .replaceAll(dirURL, `file://<dir>`)
        .replaceAll(virtualURL, `file:///virtual`)
    const root = resolve(`/`)
    const namedPath = (path) =>
      path
        .replaceAll(dir, `<dir>`)
        .replaceAll(`:${root}`, `:/`)
        .replaceAll(sep, `/`)
    try {
      const manifest = join(dir, `sources.json`),
        log = join(dir, `events.jsonl`)
      writeFileSync(manifest, `[]`)
      writeFileSync(join(dir, `package.json`), `{}`)
      loaderFs.mkdirSync(join(dir, `app`))
      const packageDir = packageDirOf(h).replace(`<dir>`, dir)
      loaderFs.mkdirSync(packageDir, { recursive: true })
      writeFileSync(join(packageDir, `package.json`), `{"name":"dep"}`)
      if (h.mode === `marker blocked`) loaderFs.mkdirSync(`${log}.lost`)
      if (h.mode === `log blocked`) loaderFs.mkdirSync(log)
      initialize({
        manifest,
        runtime: join(dir, `runtime.cjs`),
        ...(h.mode === `off` ? {} : { log }),
      })
      const specifier = loaderResolutionRequest(h)
      const context = {
        conditions: [`condition-${h.tag}`],
        parentURL: pathToFileURL(join(dir, `app`, `main.mjs`)).href,
      }
      let calls = 0,
        seen,
        result,
        status
      const next = async (_specifier, given) => {
        calls++
        seen = {
          request: _specifier,
          context: JSON.parse(named(JSON.stringify(given))),
        }
        if (h.reject)
          throw Object.assign(new Error(`missing-${h.tag}`), {
            code: `ERR_MODULE_NOT_FOUND`,
          })
        return {
          url: pathToFileURL(resolvedOf(h).replace(`<dir>`, dir)).href,
          format: `module`,
          shortCircuit: false,
        }
      }
      // A faulty off-mode guard must not leave undefined.lost in the caller's
      // checkout. Observe that forbidden write attempt at the fs boundary.
      let unexpectedWrites = 0
      const guardedWrites = [`appendFileSync`, `writeFileSync`].map(
        (method) => {
          const original = loaderFs[method]
          return vi
            .spyOn(loaderFs, method)
            .mockImplementation((path, ...args) => {
              if (path === undefined || path === `undefined.lost`) {
                unexpectedWrites++
                throw Object.assign(new Error(`unattached telemetry write`), {
                  code: `EACCES`,
                })
              }
              return original(path, ...args)
            })
        },
      )
      syncBuiltinESMExports()
      try {
        result = await (loaderAPI.resolve
          ? loaderAPI.resolve(specifier, context, next)
          : next(specifier, context))
        status = `returned`
        result = JSON.parse(named(JSON.stringify(result)))
      } catch (error) {
        status = `rejected`
        result = { name: error.name, code: error.code, message: error.message }
      } finally {
        for (const spy of guardedWrites) spy.mockRestore()
        syncBuiltinESMExports()
      }
      let lines = []
      try {
        lines = loaderFs
          .readFileSync(log, `utf8`)
          .split(`\n`)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      } catch {
        /* No log: the marker must carry what was lost. */
      }
      let marked = false
      try {
        marked = loaderFs.statSync(`${log}.lost`).isFile()
      } catch {
        /* The log carries the inputs. */
      }
      for (const state of loaderResolutionState(h)) observe(`reach`, state)
      observe(`result`, {
        calls,
        ...seen,
        status,
        result,
        unexpectedWrites,
        keys: [
          ...new Set(
            lines
              .filter((line) => line[0] === `R`)
              .map((line) => namedPath(line[1])),
          ),
        ].sort(),
        hashed: lines.every(
          (line) =>
            line[0] === `R` && typeof line[2] === `string` && line[2] !== ``,
        ),
        uncacheable: lines.some((line) => line[0] === `U`) || marked,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  check: (_h, trace, expected) =>
    differs(
      `result`,
      `native cache safety`,
      trace.find((row) => row.checkpoint === `result`)?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      // The earlier mark: every non-builtin resolution uncacheable.
      name: `native resolution makes its unit uncacheable`,
      law: `native cache safety`,
      history: { constructed: `native relative` },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result`
            ? { ...row, value: { ...row.value, uncacheable: true } }
            : row,
        ),
    },
    {
      // A resolution that logs the resolved file alone: an exports edit or a
      // closer package goes unseen.
      name: `a resolution logs only its file`,
      law: `native cache safety`,
      history: { constructed: `a package installed at root` },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result`
            ? {
                ...row,
                value: {
                  ...row.value,
                  keys: row.value.keys.filter((key) => key.startsWith(`fs:`)),
                },
              }
            : row,
        ),
    },
    {
      // A lost log that leaves the unit cacheable.
      name: `a lost log keeps its unit cacheable`,
      law: `native cache safety`,
      history: { constructed: `channel log blocked` },
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result`
            ? { ...row, value: { ...row.value, uncacheable: false } }
            : row,
        ),
    },
  ],
})
