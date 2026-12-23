// `useOracleClock` puts a driver on a controlled clock. Installing that clock
// probes the real `setTimeout` once, which is not the test's read of the
// clock: the gap check still judges the test's work, so a mutant that only
// adds work is killed, not left as a gap (#457). A test that reads the real
// clock after the install stays clocked, and its work is not judged.
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, `../oracle-gaps/index.mjs`)
// Under the package, so the fixture resolves `vitest` and `fast-check` from it.
const scratchRoot = join(here, `../oracle-gaps`)
const scratch: Array<string> = []
afterAll(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// `i < …` → `i <= …` returns the same order and takes one more turn.
const source = `export function compare(left: number[], right: number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return Math.sign(diff)
  }
  return 0
}
`

const oracle = (read: string) => `import fc from 'fast-check'
import { differs, oracleProperty, pass, useOracleClock } from '@tanstack/oracles'
import { compare } from '../src/compare'

type History = [Array<number>, Array<number>]
const digits = fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 3 })
const order = ([a, b]: History) => {
  const [x, y] = [a.join('').padEnd(3, '0'), b.join('').padEnd(3, '0')]
  return x < y ? -1 : x > y ? 1 : 0
}

oracleProperty<History, number, 'padded'>({
  id: 'compare',
  law: { statement: 'compare orders zero-padded arrays', authority: 'test', limits: 'digits 0-9' },
  owns: ['src/compare.ts#compare'],
  work: { ratio: 1 },
  histories: {
    arbitrary: fc.tuple(digits, digits),
    states: ['padded'],
    runs: 20,
    fixedSeeds: [1],
    constructed: [{ name: 'padded', enters: ['padded'], build: (): History => [[1, 0], [1]] }],
  },
  model: order,
  reached: ([a, b]) => (a.length !== b.length && order([a, b]) === 0 ? ['padded'] : []),
  driver: ([a, b], observe) => {
    const clock = useOracleClock()
    try {
      ${read}
      observe('order', compare(a, b))
    } finally {
      clock.release()
    }
  },
  check: (_h, trace, owed) => differs('order', 'order', trace[0]?.value, owed) ?? pass,
  calibrations: [
    { name: 'wrong', law: 'order', history: { constructed: 'padded' }, corrupt: () => [{ checkpoint: 'order', value: 1 }] },
  ],
})
`

function gapsOf(read: string) {
  const pkg = realpathSync.native(
    mkdtempSync(join(scratchRoot, `.scratch-oracle-clock-`)),
  )
  scratch.push(pkg)
  mkdirSync(join(pkg, `src`))
  mkdirSync(join(pkg, `tests`))
  // The fixture has its own package.json, so it takes this package by a link.
  mkdirSync(join(pkg, `node_modules/@tanstack`), { recursive: true })
  symlinkSync(
    join(here, `..`),
    join(pkg, `node_modules/@tanstack/oracles`),
    `junction`,
  )
  writeFileSync(
    join(pkg, `package.json`),
    JSON.stringify({ name: `oracle-clock`, private: true, type: `module` }),
  )
  // Its own config: the package's config, above it, names other tests.
  writeFileSync(
    join(pkg, `vitest.config.mjs`),
    `export default { test: { include: ['tests/**/*.test.ts'] } }\n`,
  )
  writeFileSync(join(pkg, `src/compare.ts`), source)
  writeFileSync(join(pkg, `tests/compare.oracle.test.ts`), oracle(read))
  const out = join(pkg, `out`)
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith(`VITEST`) &&
        !name.startsWith(`ORACLE_`) &&
        name !== `NODE_ENV` &&
        name !== `TEST`,
    ),
  )
  const run = spawnSync(
    process.execPath,
    [
      cli,
      `--package`,
      pkg,
      `--source`,
      `src/compare.ts`,
      `--out`,
      out,
      `--no-store`,
    ],
    { cwd: pkg, encoding: `utf8`, env, timeout: 120_000 },
  )
  expect(run.status, run.stderr).toBe(0)
  return readFileSync(join(out, `summary.md`), `utf8`)
}

describe(`the gap check on a driver that runs on useOracleClock`, () => {
  test(
    `judges the test's work when nothing reads the real clock`,
    { timeout: 150_000 },
    () => {
      expect(gapsOf(``)).toContain(`**0 gaps**`)
    },
  )

  test(
    `leaves the work unjudged when the driver reads the real clock`,
    { timeout: 150_000 },
    () => {
      expect(gapsOf(`performance.now()`)).toContain(`**1 gaps**`)
    },
  )
})
