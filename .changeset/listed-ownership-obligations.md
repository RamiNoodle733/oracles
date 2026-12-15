---
'@tanstack/oracles': patch
'@tanstack/eslint-plugin-oracles': patch
---

Make `owns` entries create obligations only for the functions they list while
continuing to run properties against mutants reached through static call trees.
Rename the `unowned` outcome and report section to `uncovered`.
The streamed `note` and `summary` lines use the new name too.
