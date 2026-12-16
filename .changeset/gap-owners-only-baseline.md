---
'@tanstack/oracles': patch
---

gap CLI: the first unmutated pass runs only the oracle files that own the selected mutants. An oracle file that owns none of the `--source` code no longer runs, and ordinary test files run only with `--ordinary`. Before, the pass ran every test file of the package. On TanStack DB, a cold check of `src/query/subset-dedupe.ts` takes 933 s instead of 1,688 s, and every mutant gets the same outcome. Each unmutated pass also takes its files from one shared queue, longest expected first, so a free context never waits while files remain.
