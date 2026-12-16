# Gap check speedups: owners-only first pass, plan.mjs, scheduler

Reviewed base: `ef99779e` (origin/main). The branch is `perf/gap-speedups`.

## What changed

- The gap check's run decisions moved out of `oracle-gaps/check.mjs` into pure functions in `oracle-gaps/plan.mjs`. Two new fast oracles own them: `gap-report-plan-oracle.property.test.mjs` (which files run) and `gap-report-copies-oracle.property.test.mjs` (copy limits, the no-run shortcut, count-only spins, and which copies count).
- The first unmutated pass runs only the oracle files that own the selected mutants, and ordinary test files only with `--ordinary`. Before, it ran every test file.
- Each unmutated pass is spread over the contexts by one shared queue, longest expected first (`oracle-gaps/schedule.mjs`, owned by `gap-report-schedule-oracle.property.test.mjs`).
- A fold of a test's child log opens no file when the log does not exist or has not grown (`capture-setup.mjs`).

## Laws and authority

| Oracle property                  | Law                                                                                                                                                                                                             | Authority                                                                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `oracle-gaps.plan.owners-only`   | The first pass runs exactly the oracle files among the owners of the selected mutants, and the ordinary test files only with `--ordinary`, sorted by name; `--only` changes only the owners.                    | Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: "the whole point of having owners is that we skip non-owning oracles"; ordinary test files are not included. |
| `oracle-gaps.plan.judging-files` | After the first pass, the oracle files run again except those that failed outside their tests, and with `--ordinary` the ordinary files that passed, in the first pass's order.                                 | Maintainer decision "Block per law", 2026-11-18 (adopted, unchanged).                                                                                                    |
| `oracle-gaps.copies.limits`      | Call budget, backstop and work budget from the files' unmutated rows.                                                                                                                                           | Dispositions G6 and G1 option A; M 2026-11-23 and C 2026-11-30 (adopted, unchanged).                                                                                     |
| `oracle-gaps.copies.no-run`      | A mutant needs no copy exactly when no owner run changed one of its values and no reaching test is nondeterministic.                                                                                            | The reuse rule that `oracle-gaps.report` judges end to end (adopted, unchanged).                                                                                         |
| `oracle-gaps.copies.count-only`  | A spin keeps its built-in verdicts only when each is from an unclocked, counted test.                                                                                                                           | M 2026-11-16; v21.1 R19a (adopted, unchanged).                                                                                                                           |
| `oracle-gaps.copies.counted`     | A mutant's copies count up to the first kill, failing law's cut, or clock cut; the copy whose work passes the budget counts as a work-budget cut; a skipped copy runs again; a copy with no unit ends the walk. | The outcome rule (2026-11-14); C 2026-11-23; G1 option A (adopted, unchanged).                                                                                           |
| `oracle-gaps.schedule`           | Every piece runs once, on one of the given contexts, one at a time per context, and its result is at its index; the earliest failure in list order rejects.                                                     | Decision by Kyle Mathews, 2026-12-14: as fast as possible and deterministic.                                                                                             |

The end-to-end oracle `oracle-gaps.report` changed its law 14 and its law statement for the owners-only first pass (a law change, approved 2026-12-15), and one constructed history ("an edit to a gate that a test reads, during a check through the daemon") now makes file b an owner, so its edit runs in a file the baseline runs.

## Before and after

- **RED, owners only:** the gap check over `plan.mjs` with the extracted, unchanged first-pass rule failed `owners only` (7 of 44 tests; counterexample: a non-owner oracle file in the first pass).
- **GREEN:** after the change the plan oracle passes, and its gap check runs only the owner files.
- **RED, a rerun skipped again (review finding B3/C3):** the new constructed history failed `counted copies` on unchanged production (4 of 98 tests). The restored guard makes it pass.
- **Refactor equivalence:** the gap check over `schedule.mjs` gave the same outcome for all 23 mutants before and after the extraction. A reviewer's differential probe compared `countedCopies` with the old inline loop over 20,000 random walks and found no difference.
- **DB, cold, `src/query/subset-dedupe.ts`, DB `c1458a133`, one run each on Classic Arca:** published 0.0.7 took 1,688 s (pass 1 628 s, pass 2 544 s, mutants 487 s); this branch took 933 s (pass 1 215 s, pass 2 225 s, mutants 464 s). All 53 mutants have the same outcome.

## Gap check

From the repository root, `node packages/oracles/oracle-gaps/index.mjs --package packages/oracles --config oracle-gaps/vitest.self.config.mjs --source oracle-gaps/plan.mjs,oracle-gaps/schedule.mjs`: 149 mutants, 141 killed, 8 gaps. Every `plan.mjs` mutant is killed. The 8 gaps are in `schedule.mjs#runPacked`'s ordering comparator: the schedule law makes the order free, so no law sees a slower order. Kyle Mathews accepted these gaps for now; the cost law that closes them (a virtual-clock makespan, which also rejects a scheduler that serializes the work) is open.

## Checklist (ORC) outcomes for the three new oracle files

- ORC-001 contract authority and limits: each law names its authority and limits (table above).
- ORC-002 independent judgment: each model reads only the history; none imports production.
- ORC-003 distinguishable responsibilities: one law per `oracleProperty`; the law blocks, `law` options and models agree.
- ORC-004 grammar controls: constructed histories cover each declared state; limits state the bounded domains (six file names, three files, five copies, quarter-second times).
- ORC-005 production path: each driver calls the exported production function the check calls.
- ORC-006 calibration: every law has at least one bound calibration, and each is rejected by its own law.
- ORC-007 fixed and random campaigns: each property has a fixed seed and runs a random campaign.
- ORC-008 stateful-model minimality: not applicable; the models are pure functions of the history.
- ORC-009 vocabulary: the glossary's terms (owner, mutant, copy, baseline) are used as defined.
- ORC-010 failure fidelity: production errors are recorded as an `error` observation that the checks reject.
- ORC-011 second formulation: not applicable; no law claims one.
- ORC-013 distinguishing witness: not applicable; no reusable boundary law.
- ORC-014 controlled-premise handoff: the injected `kills` and `rerun` collaborators in `counted copies` are read from the history, and the limit says that whether a unit's verdicts kill is `classify.mjs`'s law.
- ORC-015 declared reach: every declared state has a constructed history; the gap check's reach test passes.
- ORC-016 law-only files: the oracle files hold only `oracleProperty` calls and their helpers.

## Limits and open items

- `check.mjs`'s wiring of `plan.mjs` (the owners set, the calls) is owned only by the end-to-end oracle, which cannot finish a gap check; it runs weekly in CI.
- The scheduler's and the child-log check's speed claims have no cost law yet (8 and 3 gaps, accepted for now).
- On Linux Arclets, 10 end-to-end units fail on `ef99779e` as well as on this branch (daemon rechecks that read through child processes and workers, and two calibrations); they are not caused by this change.
- Optional `--source` and `--no-mutants` moved to their own branch (`feat/gap-scope`), with the review findings that concern them.
