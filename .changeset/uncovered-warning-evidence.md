---
'@tanstack/oracles': patch
---

Fix three cases where the gap report's uncovered warnings did not follow the
classification law:

- A mutant that no property reaches is a plain `uncovered` warning again. It
  no longer gets a "Reached outcome (not a kill): unreached" line.
- The ordinary tests run, for information, only for a survivor or an unreached
  mutant, listed or uncovered. They no longer run for an uncovered mutant whose
  reached run timed out or crashed.
- `summary.md` names the failing laws that an uncovered warning keeps as a
  blocked gap's directive names them: each in a code span, with its control
  characters escaped. `results.json` keeps their raw test keys.
