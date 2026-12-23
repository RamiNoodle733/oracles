---
'@tanstack/oracles': patch
---

`useOracleClock()` no longer makes the gap check treat its test as clocked, so the test's work bound judges again.
