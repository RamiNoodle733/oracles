/**
 * This oracle owns the gap check's scheduler, `runPacked`, which spreads a
 * pass's work over the check's Vitest contexts: whatever order the work runs
 * and finishes in, the pass gets the same results. It owns
 * `oracle-gaps/schedule.mjs#runPacked`.
 *
 * ```ts
 * await runPacked(['a', 'b', 'c'], [ctx1, ctx2], run) // → [run('a'), run('b'), run('c')], each run once
 * await runPacked(work, contexts, run, expected) // → the same results for any `expected`, right or wrong
 * await runPacked(['a', 'b'], contexts, failing) // → rejects with a's failure, after b ran
 * ```
 *
 * Why does the result not follow the finish? The scheduler starts the work it
 * expects to be longest first, and a free context takes the next piece at
 * once, so pieces start out of list order and finish in any order. A
 * scheduler that returned results as they arrived, or that let a fast context
 * take a piece twice, would make one check's report depend on the machine's
 * load: the same package would report differently on a laptop and on an
 * eight-core VM.
 *
 * Three parts carry it. The queue is the list of pieces not yet started,
 * taken in the scheduler's own order. A context is one slot: it runs one piece
 * at a time, since a Vitest context runs one batch at a time. The results are
 * kept by each piece's index, not by when it finished.
 *
 * The law: for every list of work, every number of contexts, every expected
 * cost (known, unknown, or wrong) and every order in which the pieces finish,
 * `runPacked` runs each piece exactly once, on one of the given contexts, never
 * two at once on one context, and returns each piece's result at its index;
 * when pieces fail, it rejects with the failure of the earliest failing piece
 * in the list, after every piece has run. Decision by Kyle Mathews (GitHub
 * KyleAMathews), 2026-12-14: the gap check should go as fast as possible and
 * be deterministic. A caller who breaks it sees one check's units, failures
 * or rejection change with timing.
 *
 * The model reads only the plan: the expected results are each piece's own
 * result in list order, and the rejection is the first failing piece's. The
 * driver calls the real `runPacked` with a virtual clock. Each piece takes the
 * time its history gives, so the history decides which piece finishes first,
 * with no wall-clock timer. The driver records how often each piece started,
 * on which context, and whether a context ever ran two at once. The histories
 * vary the number of contexts against the amount of work, give some pieces no
 * expected cost and others a wrong one, make later pieces finish earlier, and
 * make two pieces fail in the opposite order to their list order.
 *
 * Limits: the order the scheduler picks is free under this law, so a slower
 * order is not a violation; how fast a pass runs is measured, not judged
 * here. The virtual clock settles each piece after a fixed number of
 * microtask turns, which covers `runPacked`'s own awaits.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '../src/index.js'
import { runPacked } from './schedule.mjs'

const LAW = `results do not depend on the schedule`

// A piece of work: the virtual time it takes, what the caller expects it to
// cost (null: unknown, as a file never measured), and whether it fails.
const pieceArbitrary = fc.record({
  takes: fc.integer({ min: 1, max: 9 }),
  expected: fc.option(fc.integer({ min: 0, max: 9 }), { nil: null }),
  fails: fc.constantFrom(false, false, false, false, true),
})
const historyArbitrary = fc.record({
  contexts: fc.integer({ min: 1, max: 5 }),
  pieces: fc.array(pieceArbitrary, { maxLength: 9 }),
})

// Each piece's result names it, so a result in the wrong place shows.
const resultOf = (index) => `result ${index}`
const failureOf = (index) => `failure ${index}`

// Running the pieces one after another, in list order: every piece runs once,
// and the first failing one is the rejection.
const model = (h) => {
  const first = h.pieces.findIndex((piece) => piece.fails)
  return {
    result:
      first >= 0
        ? { rejected: failureOf(first) }
        : { results: h.pieces.map((_, index) => resultOf(index)) },
    starts: h.pieces.map(() => 1),
    // Every piece settled before the call did.
    settled: h.pieces.map((_, index) => index),
    oneAtATime: true,
    ownContexts: true,
  }
}

// Enough microtask turns for `runPacked` to take its next piece after one
// settles, and for the call itself to settle.
const settle = async () => {
  for (let turn = 0; turn < 40; turn += 1) await null
}

const reachOf = (h) => {
  const states = []
  const n = h.pieces.length
  if (n === 0) states.push(`no work`)
  if (h.contexts === 1 && n >= 2) states.push(`one context`)
  if (n >= 1 && h.contexts > n) states.push(`more contexts than work`)
  if (h.contexts >= 2 && n > h.contexts) states.push(`more work than contexts`)
  if (h.pieces.some((piece) => piece.expected === null))
    states.push(`unknown expected cost`)
  const fails = h.pieces.flatMap((piece, i) => (piece.fails ? [i] : []))
  if (fails.length === 1) states.push(`a failing piece`)
  if (fails.length >= 2 && h.pieces[fails[0]].takes > h.pieces[fails[1]].takes)
    states.push(`a later failure finishes first`)
  return states
}

oracleProperty({
  id: `oracle-gaps.schedule`,
  owns: [`oracle-gaps/schedule.mjs#runPacked`],
  law: {
    statement: `For every list of work, every number of contexts, every expected cost (known, unknown, or wrong) and every finishing order, runPacked runs each piece exactly once, on one of the given contexts, never two at once on one context, and returns each piece's result at its index; when pieces fail, it rejects with the failure of the earliest failing piece in the list, after every piece has run.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-14: the gap check should go as fast as possible and be deterministic.`,
    limits: `The order the scheduler picks is free: how fast a pass runs is measured, not judged. Up to 5 contexts and 9 pieces of up to 9 virtual time units each.`,
  },
  histories: {
    arbitrary: historyArbitrary,
    fixedSeeds: [20261214],
    runs: 100,
    states: [
      `no work`,
      `one context`,
      `more contexts than work`,
      `more work than contexts`,
      `unknown expected cost`,
      `a failing piece`,
      `a later failure finishes first`,
    ],
    measured: [],
    constructed: [
      {
        name: `no work`,
        enters: [`no work`],
        build: (h) => ({ ...h, pieces: [] }),
      },
      {
        name: `one context`,
        enters: [`one context`],
        build: (h) => ({
          contexts: 1,
          pieces: [
            { takes: 5, expected: 1, fails: false },
            { takes: 1, expected: 7, fails: false },
            ...h.pieces
              .slice(0, 3)
              .map((piece) => ({ ...piece, fails: false })),
          ],
        }),
      },
      {
        name: `more contexts than work`,
        enters: [`more contexts than work`],
        build: (h) => ({
          contexts: 5,
          pieces: [
            { takes: 9, expected: null, fails: false },
            { takes: 1, expected: 3, fails: false },
          ],
        }),
      },
      {
        // Two contexts, and a long piece the caller expects to be short: a
        // later piece finishes first, out of list order.
        name: `more work than contexts`,
        enters: [`more work than contexts`],
        build: (h) => ({
          contexts: 2,
          pieces: [
            { takes: 9, expected: 0, fails: false },
            { takes: 1, expected: 9, fails: false },
            { takes: 2, expected: 4, fails: false },
            ...h.pieces
              .slice(0, 2)
              .map((piece) => ({ ...piece, fails: false })),
          ],
        }),
      },
      {
        name: `unknown expected cost`,
        enters: [`unknown expected cost`],
        build: (h) => ({
          contexts: Math.min(h.contexts + 1, 5),
          pieces: [
            { takes: 3, expected: 2, fails: false },
            { takes: 2, expected: null, fails: false },
            ...h.pieces
              .slice(0, 2)
              .map((piece) => ({ ...piece, fails: false })),
          ],
        }),
      },
      {
        name: `a failing piece`,
        enters: [`a failing piece`],
        build: (h) => ({
          contexts: h.contexts,
          pieces: [
            { takes: 2, expected: 2, fails: false },
            { takes: 3, expected: 5, fails: true },
            { takes: 1, expected: null, fails: false },
          ],
        }),
      },
      {
        // The earlier failing piece in the list takes longer, so the later
        // one fails first in time.
        name: `a later failure finishes first`,
        enters: [`a later failure finishes first`],
        build: (h) => ({
          contexts: Math.max(h.contexts, 2),
          pieces: [
            { takes: 8, expected: 1, fails: true },
            { takes: 1, expected: 8, fails: true },
            { takes: 2, expected: null, fails: false },
          ],
        }),
      },
    ],
  },
  model,
  driver: async (h, observe) => {
    const contexts = Array.from({ length: h.contexts }, (_, id) => ({ id }))
    const items = h.pieces.map((piece, index) => ({ ...piece, index }))
    const starts = items.map(() => 0)
    const running = new Map()
    const pending = []
    let now = 0
    let sequence = 0
    let oneAtATime = true
    let ownContexts = true
    const run = (item, context) => {
      starts[item.index] += 1
      if (!contexts.includes(context)) ownContexts = false
      const count = (running.get(context) ?? 0) + 1
      running.set(context, count)
      if (count > 1) oneAtATime = false
      return new Promise((resolve, reject) =>
        pending.push({
          at: now + item.takes,
          sequence: (sequence += 1),
          context,
          index: item.index,
          resolve,
          reject,
        }),
      )
    }
    // The pieces that settled before the call did.
    const settledPieces = new Set()
    let settled = null
    let outcome
    const call = runPacked(items, contexts, run, (item) =>
      item.expected === null ? undefined : item.expected,
    ).then(
      // A dense copy: a result left unset (a piece that never ran) stays
      // visible as null, where a sparse array is no observation data.
      (results) => {
        settled = [...settledPieces].sort((a, b) => a - b)
        outcome = Array.isArray(results)
          ? { results: Array.from(results, (result) => result ?? null) }
          : { notAnArray: typeof results }
      },
      (error) => {
        settled = [...settledPieces].sort((a, b) => a - b)
        outcome = {
          rejected: error instanceof Error ? error.message : String(error),
        }
      },
    )
    await settle()
    // The virtual clock: the earliest piece to finish settles next, and
    // `runPacked` takes its next piece before the clock moves again.
    while (outcome === undefined && pending.length > 0) {
      pending.sort((a, b) => a.at - b.at || a.sequence - b.sequence)
      const next = pending.shift()
      now = next.at
      running.set(next.context, running.get(next.context) - 1)
      settledPieces.add(next.index)
      if (h.pieces[next.index].fails)
        next.reject(new Error(failureOf(next.index)))
      else next.resolve(resultOf(next.index))
      await settle()
    }
    if (outcome !== undefined) await call
    observe(`result`, outcome ?? { unsettled: true })
    observe(`starts`, starts)
    observe(`settled`, settled)
    observe(`one at a time`, oneAtATime)
    observe(`own contexts`, ownContexts)
    for (const state of reachOf(h)) observe(`reach`, state)
  },
  check: (_h, trace, expected) => {
    const seen = (checkpoint) =>
      trace.find((row) => row.checkpoint === checkpoint)?.value
    return (
      differs(`result`, LAW, seen(`result`), expected.result) ??
      differs(`starts`, LAW, seen(`starts`), expected.starts) ??
      differs(`settled`, LAW, seen(`settled`), expected.settled) ??
      differs(
        `one at a time`,
        LAW,
        seen(`one at a time`),
        expected.oneAtATime,
      ) ??
      differs(
        `own contexts`,
        LAW,
        seen(`own contexts`),
        expected.ownContexts,
      ) ??
      pass
    )
  },
  calibrations: [
    {
      // Results in the order the pieces finished: the later, shorter piece
      // first.
      name: `results in finishing order`,
      history: { constructed: `more work than contexts` },
      law: LAW,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result` && row.value.results
            ? {
                ...row,
                value: {
                  results: [
                    row.value.results[1],
                    row.value.results[0],
                    ...row.value.results.slice(2),
                  ],
                },
              }
            : row,
        ),
    },
    {
      name: `a piece run twice`,
      history: { constructed: `one context` },
      law: LAW,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `starts`
            ? { ...row, value: [2, ...row.value.slice(1)] }
            : row,
        ),
    },
    {
      // The failure that happened first in time, not the first in the list.
      name: `the first failure in time`,
      history: { constructed: `a later failure finishes first` },
      law: LAW,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `result`
            ? { ...row, value: { rejected: failureOf(1) } }
            : row,
        ),
    },
    {
      // A rejection at the first failure, while the slowest piece still runs.
      name: `a rejection before every piece settled`,
      history: { constructed: `a later failure finishes first` },
      law: LAW,
      corrupt: (trace) =>
        trace.map((row) =>
          row.checkpoint === `settled` ? { ...row, value: [1, 2] } : row,
        ),
    },
  ],
})
