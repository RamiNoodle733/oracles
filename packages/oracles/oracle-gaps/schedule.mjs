/**
 * Runs `items` on `slots`, at most one at a time on each slot, and returns
 * each item's result at the item's own index: what running them one after
 * another gives, whichever slot ran each and whenever each finished.
 *
 * The order is for speed, and no result depends on it. A slot that is free
 * takes the next item not yet started, so no slot waits while work does.
 * Items start longest expected first, so the long ones do not end the pass
 * alone: an item whose `expected` cost is unknown (undefined) goes before every
 * known one, since it may be long, and ties keep the list's order.
 *
 * A failing item does not stop the others, as one context's failure did not
 * stop the rest: every item runs, and then the call rejects with the failure
 * of the earliest failing item in the list.
 */
export async function runPacked(items, slots, run, expected = () => undefined) {
  const cost = items.map((item) => expected(item))
  const order = items
    .map((_, index) => index)
    .sort((a, b) =>
      cost[a] === undefined || cost[b] === undefined
        ? (cost[a] === undefined ? 0 : 1) - (cost[b] === undefined ? 0 : 1) ||
          a - b
        : cost[b] - cost[a] || a - b,
    )
  const results = new Array(items.length)
  const failures = new Map()
  let next = 0
  await Promise.all(
    slots.map(async (slot) => {
      while (next < order.length) {
        const index = order[next]
        next += 1
        try {
          results[index] = await run(items[index], slot)
        } catch (reason) {
          failures.set(index, reason)
        }
      }
    }),
  )
  if (failures.size > 0) throw failures.get(Math.min(...failures.keys()))
  return results
}
