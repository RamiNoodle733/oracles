<!-- BEGIN @tanstack/oracles (template 8) -->

## Oracle tests

This repository is `@tanstack/oracles`, and it holds its own code to the
method it ships: each package's design is captured as laws, enforced by its
own oracles against an independent model. Work oracle first, production
second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each owner file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: run it in the background with `oracle-gaps start` (it
  prints the run's pid and its own log's path) and wait with `oracle-gaps
watch --log <path> --pid <n>`, which blocks until a line to act on
  arrives (a failing oracle of the baseline, the baseline's decisive line,
  `blocked`, a `gap`, or `done`) or the run ends, acting on a failure
  first. Never poll the log on a tight timer or a scheduled-wakeup loop,
  and do not wake on `progress` or `busy` lines. Stop a run only with
  `oracle-gaps stop --pid <n>`, the pid `start` printed, never by name.
- **Green is not done.** A gap is a change to code a property lists that no
  law notices. Code no property lists is uncovered design: report it and ask
  whether to design it now. Never narrow an `owns` list to remove a gap.
  There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `packages/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `packages/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `packages/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `packages/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- When the developer keeps asking about a promise, is surprised by a
  result, or types `/oracles-explain`, read
  `packages/oracles/skills/oracles-explain/SKILL.md` in full and follow it.
- Lint each oracle file and each changed production file after you edit it.
  Fix every report. Do not disable a rule.
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them).
- Oracle files: `packages/**/*oracle.property.test.{ts,js,mjs}`. Gap check: `node packages/oracles/oracle-gaps/index.mjs --package <package dir> --source <src files>` (run `pnpm --filter @tanstack/oracles build` first, so the package resolves from `dist/`).

<!-- END @tanstack/oracles -->

## This repository

Agents working here have drifted from the block above in specific ways; each rule below closes one.

- **A law is an `oracleProperty` that owns the code it judges.** A whole-program dry run, a ledger or log audit, or an
  end-to-end "calibration" run is not a substitute: it is slow, and the gap check cannot see it. Move decision logic
  into pure functions that the laws own, and keep one integration run for the wiring only.
- **Uncovered code is reported, not hidden.** Run the gap check over every source file you changed, not one. Code no
  law lists is uncovered: say so, and leave it only when the developer chooses to. Never narrow an `owns` list to
  remove a gap. Do not leave old code beside its replacement.
- **The design-grammar trigger is not optional.** When one boundary has more than five laws, a law predicts no new
  case, or the model has more than one branch per law, read
  `packages/oracles/docs/instruments/design-grammar.md` and do its parts list before you write the model, as
  `oracles-design` step 1 says.
- **Every feedback loop has a stated time budget, enforced as a law.** An oracle file finishes in seconds. A loop that
  runs slower than its budget is a defect in its design, not something to wait out.
- **Delegation carries these rules.** When you hand oracle work to another agent, tell it to read this file and the
  skill that applies before it starts. Check its result against the laws yourself: an agent's "done" or "passing"
  report is not evidence.
- **A decision you were not given is a law change.** A tie-break, a threshold, a fallback, or a "deviation" that
  changes what production promises goes to the maintainers before it goes into code.
