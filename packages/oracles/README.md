# @tanstack/oracles

TanStack Oracles helps you define how software should behave and check real
implementations against those requirements. Use it with a coding agent to find
bugs, tackle difficult changes and build more ambitious software.

It combines property-based testing, model-based testing, fuzzing and mutation
testing. You decide the rules; the agent builds checks that explore generated
inputs and sequences of operations. Independent models judge the behavior, and
deliberately introduced faults test whether the checks notice failures. The
decisions you capture become executable memory for the next agent.

Start with one function, feature or troublesome interaction. Keep the oracle
alongside your existing tests, or ask the agent to port the tests into your
unit-test suite.

## Try it

Open a coding agent in a project you know well and paste this prompt:

```text
Show me what oracle testing with @tanstack/oracles can find in this repository.

Download https://raw.githubusercontent.com/TanStack/oracles/main/packages/oracles/skills/oracles-explore/SKILL.md

Read it in full and follow it to explore this repository with Oracles.
```

The skill installs the latest npm release of `@tanstack/oracles`. JavaScript
and TypeScript have the strongest integration today. Oracles can already be
used with other languages, and porting the full toolkit to them is a top priority.

<details>
<summary>Tooling and contributor reference</summary>

## How the check judges a mutant

A mutant's copies run only the owner tests that reached its code in the
unmutated run, in chunks: its named histories first, then its generated units,
then its determinism units, each group fastest first. Calibrations never run.
The copies stop at the first kill. A kill stands when the tests of its chunk
pass with no mutant active. If they do not, the mutant runs again as before.

In a mutant's copy, an oracle property stops at its first failure and does not
shrink it: a kill needs one failing history, not the smallest one. A run with
no mutant active shrinks as before.

## Time limits

Each mutant has 10 s of its copies' run time. A mutant whose copies spend it
without a kill is a gap (`timeout`, cause `out of time`). Its directive tells
how many of its reaching tests ran, and names the first test of the copy that
the limit stopped. In `summary.md`, the gap also gives the `oracle-replay`
command that runs that test with no mutant, so you can time it.

A mutant copy also runs under a wall-clock backstop: `--hang-limit` (60 s by default)
plus 300 times the file's unmutated time. A copy cut by the backstop is reported
as a gap (`timeout`). The cut itself never kills, but a verdict that the copy
recorded before the cut, on a reproducible route, still kills the mutant. The
call budget counts calls, not the time between them, so in a file whose
unmutated tests make fewer than about 333 calls, a copy that stays inside its
call budget can still run past the backstop. Vitest's per-test limit
(`--test-timeout`, 65 s by default) also applies to each copy's test. A copy
whose test runs past it is cut and reported as a gap, never a kill. A heavy test
should raise `--test-timeout`.

## Evidence store and reuse

A check reuses the evidence of an earlier run whose inputs are unchanged. A daemon keeps that evidence in `evidence.sqlite` in the package's state directory, and a cold run (with no daemon) uses the same file, so a repeated cold run reuses what the first computed. A cold run with `--no-store` computes every unit and keeps none: it is the reference that a run with the store must equal. With `--audit-reuse <fraction>`, a check judges that fraction of the mutants whose runs came from the store again, from fresh runs that look up nothing. The report gives the fresh outcome, and a note names each mutant whose stored runs gave another outcome, which means that the store missed one of its inputs. `--audit-reuse 1` audits every such mutant. The audit judges operator mutants; an authored mutant and a file's unmutated runs are not audited.

Reuse needs `node:sqlite`, which Node has from 22.13 and 23.4. On Node 20 and on 22.0 to 22.12, a daemon keeps its evidence in one file per unit, and a cold run runs without reuse and prints nothing about the store. So a repeated cold run reuses evidence only on Node 22.13 or later (or 23.4 or later).

An environment variable that the package's config or a test reads is an input, keyed by its value. A variable that changes on every run, such as a CI build number or a per-run log path, therefore stops reuse between runs: leave it unset for the gap CLI, or read it only where the result does not depend on it.

A corrupt store (a file that is no database) is started again by a daemon, which holds the package's lock. A cold run starts it again only when it takes that lock itself, and it runs without reuse when a live daemon holds the lock: a daemon's store is never removed under it. A store that cannot be written loses reuse for that run, and the run says so once on a note line; its results stand.

Two writers of one unit (a cold run and a daemon) can lose one version of it, so a later run computes that unit again. Results are unaffected: every lookup rechecks the inputs. Only reuse is lost.

## Test hooks

`ORACLE_GAPS_TEST_RETENTION` (a file path, unset in normal use) makes the gap CLI append one JSON line per mutant batch it runs, however the batch ends: settled, cut off, or rejected. It only observes: it never changes an outcome. The e2e oracle reads it to check bounded retention. The hook's code is in `oracle-gaps/retention-hook.mjs`, which the CLI loads only when this variable or `ORACLE_GAPS_TEST_REJECT_BATCH` is set, so a normal run never loads it.

Under the hook, each check's `results.json` also counts, in `evidence.ran`, the units it computed that ended without a cut (`evidence.cut` counts cut events, so `computed - cut` is no count of runs). A normal run's report has no `ran`. Each check also writes `check.pid` (the id of the process that runs the check: the CLI's supervised child, or a daemon) into its `--out` directory, after the CLI creates that directory. Each line has:

- `run`: the check's `--out` path.
- `pid`: the id of the process that wrote the line. The oracle compares it with `check.pid`.
- `batch`: the batch's own index within its check, from 0, taken when the batch starts.
- `before`: Vitest's and Vite's structure sizes before the batch, and the `stale*` counts. `staleIndexed` and `staleSpecs` count registry entries that name no live context. `staleOpen` counts contexts that left the live array and that Vitest has not started to close (its own close state). All three must be 0.
- `held`: how many of the entries the check gave its store are still reachable after a full garbage collection, which the hook runs before it writes the line. A cold check's store keeps none, so this must be 0 there. A daemon's store keeps its entries by design.
- For a settled or rejected batch: `after` (the sizes after its copies are retired), `copyNodes` (Vite module nodes that still name a copy, must be 0), and `nonCopyDup` (non-copy files with more than one module node in an environment, must be 0 beyond the measured plain-plus-`?raw` pair).
- For a cut batch: `cut: true` and no `after`. Its context is replaced, not retired.

`ORACLE_GAPS_TEST_STALE_RUNS` (`1`, unset in normal use) acts only in a check with `--audit-reuse 1`. There, each stored run of an operator mutant in an oracle file is read as that file's unmutated run, so a stored kill reads as a pass, as an input that the store missed would leave it. The audit judges every such mutant again from fresh runs, so the report gives the fresh outcome and no outcome changes; the audit's note names the mutants whose stale runs gave another outcome. The e2e oracle sets it to check that the audit finds such runs.

`ORACLE_GAPS_TEST_HOLD_OVERLAP` (a file path, unset in normal use) makes a daemon hold the first check it runs, before the check starts, until the daemon has accepted a second check request. Then it writes the number of check requests it has accepted to the path, and the check runs. It holds once per daemon, and it is released by that count, never by time. The two checks then overlap in the daemon, as two checks started at once do when the second request arrives in time. The hook changes no outcome: the second request waits in the queue, as it always does while a check runs. Its backstop fails loudly: if no second request comes within 120 s, the held check fails with an error that names the hook, and the daemon closes, so it releases its socket and lock. The hook's code is in `oracle-gaps/overlap-hold.mjs`, which the daemon loads only when this variable is set. The e2e oracle sets it for its two checks at once in the edit sequence through the daemon, so that the overlap is held, not left to the timing of two processes (issue #82).

`ORACLE_GAPS_TEST_PAUSE_AT` names one point where a daemon's check pauses, with `ORACLE_GAPS_TEST_PAUSE_MARK` and `ORACLE_GAPS_TEST_PAUSE_RELEASE` (file paths, unset in normal use). The points are `daemon-check`, before a check runs; `daemon-reply`, once a check is done and before its reply; `daemon-warm`, before a check warms its contexts; and `daemon-replace`, before a context warms in place of one that a cut stopped. At the point, the daemon writes its process id to the mark, then waits until the release file exists, so its CLI hears nothing until the test releases it, never by time; with no release file named, it waits until the test ends the daemon by that id. It pauses once: the mark keeps it from pausing again, so a daemon started in place of an ended one answers. With `ORACLE_GAPS_TEST_PAUSE_ARM` (a file path) set, it pauses only once that file exists, so a test can warm the daemon first. Only the daemon pauses at these points: a CLI's own check, cold, never does, whatever its environment (its one pause is `ORACLE_GAPS_TEST_PAUSE_RESET`, below), so the hook changes no outcome. The e2e oracle uses these points to hold a daemon past its CLI's bound and judge the cold fallback.

`ORACLE_GAPS_TEST_PAUSE_AT=daemon-analysis` is the static analysis's pause point, with the same mark, release and arm files. The first analysis that reaches it after the arm file exists writes its process id to the mark and holds its thread, synchronously, as the type checking of a large package does, until the release file exists: released by the test, never by time. While it holds, it moves on, as a long healthy analysis does, so the daemon beats; at `daemon-analysis-stuck` it does not, as an analysis stuck in one step would. At `daemon-analysis-exit` the analysis thread exits with code 7 once it has written the mark, as a thread that dies of something other than memory would. A hold that no test releases within 120 s throws, so a forgotten release fails the test rather than hanging it. The mark keeps it from holding again, so the cold check of a CLI that fell back does not hold. `ORACLE_GAPS_TEST_BOUND_MARK` (a file path) names a file that a check's request writes when it has waited twice its bound and still waits, so a test can see that the CLI waited past its bound on a daemon that worked before it releases the hold. The e2e oracle uses both to show that a check whose analysis takes longer than its CLI's bound is still served by the daemon (#173). Neither changes an outcome.

`ORACLE_GAPS_TEST_REJECT_BATCH` (a batch number from 1, unset in normal use) makes the gap CLI's n-th batch run reject, as a crash in Vitest would. Its message holds a line break and a line after it that reads as a done line, so the CLI's ending must keep the message on its one error line. It is a test-only fault: the batch's run completes, so its copies are in Vitest's and Vite's state, and then the run's promise rejects, which takes the same path a real crash takes. The run then ends as an internal error: exit 3, the done error line, and `error.log` in its output directory. The batch's copies are still retired and its retention line is still written.

`ORACLE_GAPS_TEST_ABORT_AT=check` (unset in normal use) makes the check's process abort itself after its session opens, where a V8 out-of-memory abort would strike: a SIGABRT on POSIX, and `process.abort()` on win32, which has no such signal. It only triggers the abort a real crash makes, whatever the test files do. On win32, Node writes its native backtrace to stderr before the process ends; P10 exempts that block as Node's own line. The supervisor then ends the run with one done error line that names how its process ended (`the run's process exited with SIGABRT`, or `with code <n>` on win32) and exit 3.

`ORACLE_GAPS_TEST_HOLD_FORWARD` (a file path, unset in normal use) makes the supervisor hold a stop's forward to its child. When the supervisor receives a stop before the child begins its ending, it writes the file, and it forwards the stop only when the child's ask for its ending arrives. The stop's outcome is the supervisor's answer to that ask, so the hook changes the order of signals only, never the outcome. The e2e oracle uses it to make a service die of the stop while the child's refusal begins (#139).

`ORACLE_GAPS_TEST_PAUSE_RESET` (a directory path, unset in normal use) makes a cold run that holds the package's lock to reset a corrupt store pause there. It writes `paused` in the directory, then waits until `go` exists, and fails loudly after 60 s. A test starts a daemon in that window, so the reset's re-check of the lock is judged (D-B, 2026-12-04). Only a cold run that resets a corrupt store reaches it.

`ORACLE_GAPS_TEST_PAUSE_AT=ask` is a point of the same pause hook (`ORACLE_GAPS_TEST_PAUSE_MARKER` and `ORACLE_GAPS_TEST_PAUSE_UNTIL`). The supervisor pauses when it receives a child's ask for its ending, before it answers, so a test can kill the child, or the supervisor, while the ask is unanswered. The e2e oracle uses it for the three ask histories (#139).

`ORACLE_GAPS_TEST_ASK_FAULT` (a file path, unset in normal use) makes a supervised child raise an internal error while its ask for its ending waits. The child writes the file first, then raises the error, so a test sees the fault before it releases the ask (#139).

`ORACLE_GAPS_TEST_ENDING_FAULT` (a file path, unset in normal use) makes a supervised child's write of its ending throw once the supervisor has answered the ask with an ending that stands. The child writes the file first. A claimed ending that cannot be written exits without `written`, so the supervisor writes the one done line of its exit (exit 3). The e2e oracle uses it with `ORACLE_GAPS_TEST_ASK_FAULT` (#139).

`ORACLE_GAPS_TEST_PAUSE_AT=answered` is a point of the pause hook in the child. The child holds after the supervisor answers its ask with an ending that stands, before it writes that ending, so a test can send a stop in that window and release the hold after the stop's grace has passed (#139).

Limit: a child that hangs after its ending was answered is not cut by a stop. Once the supervisor has answered `ending`, it ignores a stop (index.mjs, `if (stopped || ending) return`), and the child writes its ending right after the answer, so such a hang is a programming error, not a stop's outcome (register M and C 2026-11-30).

`ORACLE_GAPS_TEST_WRITTEN_FAULT` (a file path, unset in normal use) makes a completed run's child raise an internal error after its done line is written and before `written` reaches the supervisor. The child writes the file first. The ending stands: the run exits with the written ending's code, and the supervisor adds no done line (P10). The e2e oracle uses it for the constructed history of that window (#139).

`ORACLE_GAPS_TEST_EXIT_MARK` (a file path, unset in normal use) makes a supervised child write the file when its process exits on its own. A child killed with its group never does, so a test reads an orphan's exit from the file (#139).

The rest of the hooks are older, and each is inert unless its variable is set:

- `ORACLE_GAPS_TEST_STARTED` (a file path): the CLI writes it as its first statement, before any project module loads. A supervisor also writes `<path>.child` with its child's pid.
- `ORACLE_GAPS_TEST_PAUSE_AFTER_STARTED` (any value): the CLI holds after its started marker until it has kept a stop, or until `ORACLE_GAPS_TEST_STOP` exists on win32. A hold with no stop within 60 s fails loudly.
- `ORACLE_GAPS_TEST_PAUSE_AT=note` and `ORACLE_GAPS_TEST_PAUSE_AT=child` pause at the run's note line, and in a supervised child before its check starts (its watchdog stays armed, since the hold keeps the event loop running).
- `ORACLE_GAPS_TEST_STOP` (a file path, win32): once the file exists, the stop is taken as a SIGINT would be. win32 has no signal to send to a process, so the stop file stands for one.
- `ORACLE_GAPS_TEST_UNSUPERVISED` (any value): runs a check without its supervisor, the path that a run took on win32 before the supervisor covered it.
- `ORACLE_GAPS_TEST_HOLD_UNTIL` (a file path): after its done line, the process keeps its exit until the file exists. The hold fails loudly after 60 s and leaves `<path>.unreleased` behind.
- `ORACLE_GAPS_TEST_WARM_PROBE` (a file path): the first config warm-up stands still on a service in the run's process group, which a stop signal ends, and holds the process 200 ms after the signal, as Vitest's handler does. The probe writes the service's pid to the path, so a test can stop the service by name (#139).

</details>

## Check the gap CLI itself

The CLI component oracles declare the modules they judge. They run separately
from the full end-to-end campaign. Start with paths and the native loader:

```sh
pnpm --filter @tanstack/oracles test:oracle-gaps:self
pnpm --filter @tanstack/oracles test:oracle-gaps:self --diff-base origin/main
```

This focused command checks `paths.mjs` and the native loader. To sweep every
CLI module with component ownership, including the shared switch and transport
harness and capture reader, run:

```sh
pnpm --filter @tanstack/oracles test:oracle-gaps:self:all --contexts 4
```

The full component sweep includes every site of each selected module. Some
modules also contain code the component owners do not judge; those sites remain
explicit uncovered warnings. A green ordinary test run is not a mutation sweep.

To select another module directly, use `--package packages/oracles`,
`--source oracle-gaps/<module>.mjs` and
`--config oracle-gaps/vitest.fast-self.config.mjs`. The separate
`vitest.config.mjs` includes the expensive end-to-end owner. Use
`--diff-base <revision>` only when intentionally checking changed lines rather
than the complete selected modules.

The test harness passes an immutable source manifest and the selected mutant
to Node children through its existing preload. A native ESM loader serves the
instrumented module at its original URL, and workers inherit the same setup,
including workers started by workers. Production files stay unchanged. Authored
patches use a separate manifest for each patch. Child reach, infection, branch
outcomes and work counts return to the test that started the process; a late
child's events cannot become evidence for another test. Native modules bind the
runtime of their owning manifest, so a nested gap check cannot replace the
selection of a module that already loaded. The runner's copied runtime files
retain their original source identity, including the capture setup and CommonJS
preload. Hashbangs, directive prologues, and source string literals stay intact.

Launching a native process or worker currently makes its test file ineligible
for evidence reuse. The launch boundary records this before execution, even if
the child discards the preload or cannot write telemetry. The native resolver
also marks non-builtin resolutions as a second safety boundary. These units
recompute for cold and daemon checks, so edits to exports maps, previously
missing modules and native dependencies cannot reuse stale results. Tests that
do not cross a native execution boundary retain their normal caching behavior.
Native reuse can return once the full native input inventory is observable.

The native loader substitutes ESM JavaScript only. Arbitrary CommonJS imports,
native TypeScript and custom-loader formats keep their original source; the
runner delivers selected code to its own copied runtime files before loading them.
A child that discards
`NODE_OPTIONS` also discards the preload. Start and await children within the
test that judges them: a long-lived process keeps the mutant and test identity
it received at startup. Child comparison operands are not included in survivor
diagnostics, and abrupt process termination can lose its final partial work
count. With telemetry available, a child that exhausts its call budget exits
and reports a cut. If telemetry fails, logging stays nonfatal and the runner
uses its backstop; the failed channel cannot establish a work-bound verdict. A reported native
cut is conservative: child clocks are not observed, so it cannot earn a count-only
kill. The runner's backstop still bounds waits outside instrumented code.

The shared switch retains the existing source-keyed optional-call protocol.
Recursive or interleaved evaluations of the same optional call can mispair
its bookkeeping (TanStack/oracles#162). The separate token refactor is not
part of native source delivery.
