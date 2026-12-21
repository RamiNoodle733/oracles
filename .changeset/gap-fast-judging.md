---
'@tanstack/oracles': patch
---

gap CLI: a check judges mutants much faster. A mutant's copies run only the owner tests that reached its code, in chunks. Named histories run first, then generated units, then determinism units, each group fastest first. Calibrations never run. A kill stands when its chunk's tests pass with no mutant active. Each mutant has 10 s of copy run time. A mutant that spends it without a kill is a `timeout` gap (cause `out of time`). In summary.md, an out-of-time gap gives the `oracle-replay` command that runs its next test with no mutant, so you can time that test. In a mutant's copy, an oracle property stops at its first failure and does not shrink it. The evidence store now keeps runs whose tests start child processes, resolve imports, or read through links that the test made. So a repeated check reuses them. On the gap CLI's own static analysis (648 mutants), the mutant phase took 36 min, against hours before.
