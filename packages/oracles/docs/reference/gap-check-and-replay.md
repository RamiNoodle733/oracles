---
title: Gap check and replay
description: Run the gap check, interpret its output and replay a failure.
---

Command and output reference for the current JavaScript/TypeScript gap-check CLI.

## Run a check

```sh
pnpm exec oracle-gaps --package <package-dir> --source <src/file.ts> --seed <n>
```

- With no `--source`, the run runs every oracle file and tests their coverage of every file an `owns` entry names. `--no-mutants` runs the oracles once and tests no coverage; an option that selects mutants then selects nothing.
- Source paths and `--config` are relative to the selected package.
- Include configuration discovery, environment prefix, daemon use and report location.
- Document the main flags with defaults and links to less common controls.

## Read the baseline first

- The result of each test file that ran, its failing law, counterexample and replay command. With `--source`, only the oracle files that own code of those files run, and with `--only`, only the owners of the selected mutants; the ordinary test files run only with `--ordinary`.
- A failing law is left out of judging; passing tests in the same file still judge mutants. A broken owner file judges nothing.
- Mutants reached only by failing laws or broken owner files are blocked, and the report is provisional.
- Distinguish setup refusal, an oracle disagreement and a production defect.

## Interpret gaps

- An unnoticed fault starts an investigation. Check whether the histories reach it, the driver observes its consequences and the comparison recognizes the violation; strengthen the oracle and run again.
- Enforcement gaps are not waived. If a gap exposes undecided behavior, resolve the design question; if the tooling is wrong, report the evidence and fix the tooling.
- Explain the reported classes and the observation each asks the author to investigate.
- Separate reproducible law verdicts from crashes, timeouts, ordinary-test results and uncovered code.
- Link the relevant design/review instructions without copying the full workflow here.

## Replay a failure

- Every failure prints a command of one form: `<launcher> oracle-replay <test file> -t '<pattern>'`. The file is relative to the repository's root. The launcher is the package manager that ran the tests: `pnpm exec` under pnpm, `yarn run` under yarn, and `npx --no --` under npm or an unknown package manager. `--no` stops npx from downloading a package, and `--` passes every argument on to the command.
- A failing campaign unit prints it as its `Replay:` line, after the seed, path, property and unit under the configured environment prefix. That line replays the counterexample. Every other failure prints it as its `Rerun:` line, without these variables: an enumerated history, a fixed history and a fixed-seed unit. That line reruns the test.
- Run the line as printed, from any directory of the repository where the package manager finds the package's bin. That is a project that depends on `@tanstack/oracles`. `oracle-replay` uses the nearest Vitest config file, from the test file's directory up, that includes the file. `--config` names another config.
- A replay exits 0 only when that law ran at that seed and path in that file and passed. A rerun exits 0 only when at least one test that the pattern selects ran in that file and none failed. A run that ran nothing exits nonzero and says `never ran`. A wrong or renamed id gives this result. So does a law that moved to another file, or a config that the failing run did not use.
- `oracle-replay` does not replay a Playwright test.
- Copy the exact replay line before changing expectations.
- Keep a useful counterexample as a regression history after diagnosis.

## Reports and exit statuses

- `summary.md`, structured results and diagnostic logs.
- **Exit 0 means the run completed; gaps may remain.**
- Refused, internal-error and stopped outcomes, with their diagnostic paths.
- The final `oracle-gaps: done` line and progress/heartbeat output.

## Troubleshoot a run

- Wrong package/config, incompatible environment, blocked owners and resource limits.
- Report framework problems with evidence; keep the law intact while investigating.
- Link [Writing an oracle](./writing-an-oracle.md) and [adoption](../guides/adopt-oracles.md).

<!-- Sources: actual CLI --help, gap-check entry, setup skill, README replay/output guidance. -->
