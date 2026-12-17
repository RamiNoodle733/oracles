# TanStack Oracles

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

For npm releases, see [the release instructions](RELEASING.md).

## Packages

- `packages/oracles` (`@tanstack/oracles`): the oracle framework, its skills
  and docs, and the `oracle-gaps` CLI. The CLI lists the production behavior that a
  project's owning oracles leave unexercised or unjudged. A project runs it as
  `oracle-gaps --package <dir>`, with `--env-prefix` set to the prefix that
  the project passes to `configureOracles`. It runs the oracles, then tests
  their coverage: it injects mutants, small changes to the code they own,
  and reports each mutant no oracle catches, a gap. With no `--source`, it
  runs every oracle file and tests their coverage of every file an `owns`
  entry names: that is the full check. Code that only a call tree reaches,
  in a file no `owns` entry names, gets no mutants then; name that file
  with `--source`. `--source <src/x.ts,...>`
  runs only the oracle files that own those files, and injects mutants only
  there. `--no-mutants` runs the oracles once and does not test their
  coverage, so an option that selects mutants (`--only`, `--gaps-of`,
  `--sample`, `--diff-base` or `--mutants`) selects nothing; `--gaps-of`
  refuses the report of a check that ran with it. `--config <file>`, relative to `--package`, selects the
  Vitest config; without it, the run loads the config that Vitest discovers,
  in the package's directory or else the nearest parent directory that has
  one, and the baseline output names the config it loaded. Each run writes its report to
  a directory of its own in the OS temp directory (or to `--out`), and
  prints its path. The daemon's state and the one-file bundles of workspace
  dependencies are in the OS temp directory too, keyed by the package, which
  the OS cleans: a state that is gone is a cold start. A run leaves nothing
  in the repository. While it runs, its capture setup and Vitest configs
  are in `<dir>/.oracle-gaps-<pid>/`, which it removes when it ends, and its
  copies of the test files exist only in memory, so a Vitest run started
  during a check finds none of them. A run that is killed before it cleans
  up leaves that directory, and the next run removes it.

  While one copy of a test file runs for 30 s or more, the CLI prints
  `oracle-gaps: busy <mutant id> in <test file> for <n>s` every 30 s. A run of many fast
  copies prints none, and a check through `--daemon` prints its heartbeats
  only when the check ends. No wall-clock limit decides an outcome. A copy
  is cut in one of three ways: by its call count, when it runs past its
  call budget (`spin`); by its state, when it makes no progress (`no progress`:
  none of its test's own timers is due before its backstop, and none of its
  test's own I/O is pending, while timers and I/O the runner keeps for itself,
  such as Vitest's task-update timer or a write that forwards the test's
  console output, do not count); or by the backstop, when it runs past `--hang-limit` (60 s by default) plus
  300 times its file's unmutated time (`backstop`). A spin and no
  progress are kills, except as below: the built-in law `bounded work` or `no progress` fails
  on the route of the test that was running, so on a reproducible route the
  mutant is `killed`, and on another route the next owner's copy still runs.
  The copies of one mutant share a work budget, counted in site evaluations
  and not in time: the larger of 100,000 and ten times their owner files'
  unmutated work. The copy whose work passes it fails `bounded work` on the
  routes of its tests that did that work, and no later copy runs. A spin that
  the clock can reach (its test read the clock, waited on a timer, or did I/O
  of its own before the spin), or a spin or no-progress cut whose cut test is
  flaky, kills nothing: the mutant is `indeterminate`, a gap. The backstop is the
  other gap: the mutant is a `timeout`, with `(cause: backstop)` on
  its gap line and `detail` in `results.json`, and no later copy of an operator
  mutant runs (an authored mutant runs the copy of every owner). These gap
  cuts never kill, but a verdict that a copy recorded before the cut, on a
  reproducible route, still kills the mutant, and a kill in an earlier owner
  still decides. `--first-limit` and `--mutant-limit` are retired: they are
  checked and noted, and change nothing.

  The report, on stdout and in `summary.md`, leads with the baseline: the
  result of each test file that ran, with its test counts, and for a
  failing file its failing test, its error, the law and counterexample of a
  law violation, and a `replay:` command. A test of an oracle file that
  fails with no mutant active (a failing law) judges nothing: it is left
  out, as a nondeterministic test is, and the passing tests of its file
  still judge the mutants the file owns; it keeps its reach and its work. A
  test of a `describe` whose `beforeAll` or `afterAll` throws is a failing
  law too. An owner file that fails outside its tests (it does not load, or
  a file-level hook throws) is broken, and judges nothing. A mutant that no
  deterministic passing owner test reached, held by a failing law that
  reached it or by an owner file that judges nothing, and that nothing
  kills, is a `blocked` gap whose directive names what it waits for. A
  `blocked` line names each failing law by its file and test names (or a
  broken file by its path), `results.json` lists each failing file's
  `laws`, and the report says it is provisional. With `--source`, the
  baseline runs only the oracle files that own code of those files, and
  with `--only <id,...>`, only the owners of the selected mutants. An
  oracle file that owns none of that code does not run, and its result is
  not in the report; a run with no `--source` and no `--only` runs every
  oracle file. The ordinary test files run only with `--ordinary`.
  `--only` takes a comma list of ids or one mutant's key, and each
  `--only` adds its values; `--gaps-of <dir>` selects the gaps of the check whose output
  directory is `<dir>`, by their keys, so a rerun after closing gaps judges
  only those; it selects gaps and does not set the files the run judges. A `crashed` gap is not a kill: production threw where no law
  judged it, and the error is on the gap's Detail line in `summary.md` and
  in its `detail` in `results.json`. Record the error in the driver, and
  state the law that decides that input's outcome.

  A survivor that changed no observation but made a test do more work is
  `extra-work`: the mutant deleted a shortcut that exists only for speed,
  such as an early return or an assignment in place of a slower call. A
  test's work is the number of site evaluations that its instrumented
  production code makes (calls, comparisons, `if`s, and each pass of a
  loop's condition), a deterministic count, never a time. Only a test on a
  route that `oracleProperty` registers for production (a fixed seed, a
  fixed history, a case, or the random campaign) judges work, since only
  such a test can carry a bound. A test whose work varied between the two
  unmutated runs, or whose count could follow the clock, as a polling or a
  deadline loop's does, does not judge work, so a work-bound kill
  replays on an idle machine. A count can follow the clock when the test,
  its driver, or production makes a real timer or interval (through the
  globals, `node:timers`, or `node:timers/promises`), reads a clock
  (`Date.now()`, `new Date()`, `performance.now()`, `process.hrtime`), or
  holds I/O open. A wait of one turn (`setImmediate`) reads no clock. Reads
  that the test runner, fast-check, or the oracle framework makes do not
  count, and neither do reads under a fake clock. The gap's directive names the first such
  test, its work before and after, and the bound that rejects the mutant.
  Declare it on the owning property, for example
  `oracleProperty({ ..., work: { ratio: 1.1 } })`: a mutant whose work in
  one of the property's tests is more than `ratio` times the unmodified
  code's work there is killed under law `work bound`. `ratio` is a finite
  number of at least 1, read to the hundredth and compared exactly, and 1
  rejects any extra work. The bound is the property's, so it judges every
  test the property registers, though the directive names one of them. A plain Vitest run has
  no unmodified run to compare with, so there the bound judges nothing. The
  count does not see work without a site, such as a plain assignment, a
  `for...of` pass, or a builtin's own work, so a call to a builtin counts
  once, whatever it costs. Probe code is never work: a site in probe-only
  code (the probe guard, a probe statement, or a probe helper) counts
  nothing, so a mutant that only enters probe code does no extra work. Where a shortcut's cost is in such a builtin
  (`Object.defineProperty` and the like), make that cost an explicit
  observation of the driver, such as a count of those calls, and let a law
  judge it, in place of a very tight work bound. Work is counted per test, not per history: a
  test that runs many histories, such as a `generated` unit, is judged by
  their sum, so a slowdown in a few of its histories is diluted, and a
  constructed or fixed history isolates it. An authored mutant's copy is
  not instrumented, so a work bound does not judge it.

  Every line the CLI writes for a check, on stdout and stderr alike, starts
  with `oracle-gaps: ` and its kind, so an agent can act on the results as
  they stream with `grep '^oracle-gaps: '`, and filter one kind:

  | Kind                                     | Line                                                                                                                                                                                                                                                        |
  | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `config`                                 | `oracle-gaps: config vitest.config.ts`, or `oracle-gaps: config none, Vitest's default discovery`                                                                                                                                                           |
  | `baseline`                               | `oracle-gaps: baseline pass tests/a.test.ts: 3 tests`, `oracle-gaps: baseline fail tests/b.test.ts: 1 of 2 tests failed`                                                                                                                                    |
  | `baseline` (decisive, before any mutant) | `oracle-gaps: baseline all 4 oracle files pass`, or `oracle-gaps: baseline 1 of 4 oracle files failed (provisional)`                                                                                                                                        |
  | `blocked`                                | `oracle-gaps: blocked <file> > <test> fails with no mutant active, so it judges nothing: …`, one per failing law                                                                                                                                            |
  | `gap`                                    | `oracle-gaps: gap <kind> L<line> <id> <change>`, and for a `timeout` ` (cause: <cause>)`                                                                                                                                                                    |
  | `progress`                               | `oracle-gaps: progress judged 25 of 120 mutants: 7 gaps so far, 18 not gaps`                                                                                                                                                                                |
  | `busy`                                   | `oracle-gaps: busy <mutant id or baseline> in <test file> for <n>s`                                                                                                                                                                                         |
  | `note`                                   | `oracle-gaps: note …`: the `--hang-limit` note, Vite's own messages (`note vite: …`), ordinary files left out, the provisional count, uncovered counts, the results' path, and where the tests' console output went (`note test output in <path>`)          |
  | `summary`                                | `oracle-gaps: summary <run id>: 120 mutants, 98 killed, 12 gaps, 10 uncovered (warnings). …`                                                                                                                                                                |
  | `legend`                                 | `oracle-gaps: legend <class>: <what it means and what to do>`, once for each class of gap the run found                                                                                                                                                     |
  | `function`                               | `oracle-gaps: function fn <name> (<source>) (owners: <files>)`, the heading over that function's gap lines                                                                                                                                                  |
  | `error`                                  | `oracle-gaps: error <message>: a bug in oracle-gaps, not in your oracle; its stack is in <path>/error.log`, once, before the done line of an internal error                                                                                                 |
  | `done` (last)                            | `oracle-gaps: done completed, 12 gaps, report <path>/summary.md` (`(provisional)` after the count when an oracle file failed), `oracle-gaps: done refused[, report <path>]`, `oracle-gaps: done error, log <path>`, or `oracle-gaps: done stopped (SIGINT)` |

  Only these lines have no prefix: the lines indented under a failing
  baseline file (`failing:`, `law:`, `counterexample:`, `replay:`), a
  refusal's `refused:` and `fix:` block on stderr, `--help`'s usage text,
  and lines that Node, V8, esbuild, or Vite print on the CLI's streams
  (a warning, V8's out-of-memory block, esbuild's error block). The CLI
  writes no blank line of its own. A path in a line, such as the output
  directory, prints a line break or another control character as its
  `\uXXXX` escape, so it cannot end the line. The
  done line is the last line of both stdout and stderr, once each, for
  every ending, and its status matches the exit code. A test's own output
  to the process's stdout and stderr goes to `test-output.log` in the output
  directory, which a note names; `summary.md` holds the report for reading.
  A run through the daemon prints the same lines, at the end of its check.
  The first line of a check, on both streams, is
  `oracle-gaps: note log <out>/stream.log`: the run writes its stderr lines
  to that file too, in order, so a check started in the background can be
  read there while it runs and after it ends. A cold run's lines reach the
  file as they are printed; a run through `--daemon` prints its lines at the
  end of its check, so the file fills then.
  `--help` is not a check, so its usage text has no prefix and no done
  line. `--stop-daemon` prints nothing.

  For contributors: the `ORACLE_GAPS_TEST_` environment variables are test-only
  hooks for the CLI's own oracle, not settings for users. Each is inert unless
  set, and none changes an outcome by itself.
  - `ORACLE_GAPS_TEST_HOLD_UNTIL` names a file: after its done line the run keeps
    its exit, and its output claim, until the file exists, so a test can send a
    stop or start a second run before the run ends. A hold the CLI cannot
    release is marked by a `<file>.unreleased` file.
  - `ORACLE_GAPS_TEST_WARM_PROBE` makes the first config warm-up wait where a
    stop signal can reach it.
  - `ORACLE_GAPS_TEST_STOP` names a file whose appearance makes the CLI take a
    stop as a SIGINT would (the win32 stop, which has no signal to deliver).
  - `ORACLE_GAPS_TEST_STARTED` names a file that the CLI writes as its first
    project statement, before any project module loads, so a test can tell a stop
    that came before the CLI started from one that came during its loads.
  - `ORACLE_GAPS_TEST_PAUSE_AFTER_STARTED` (any value) holds the CLI right after
    the started file is written until the CLI has kept a stop signal (or, with
    `ORACLE_GAPS_TEST_STOP`, until that file exists), so a stop sent on seeing
    the file lands during the CLI's loads. The stop releases the hold, not a
    time; a hold that sees no stop within 60 s fails the run loudly.
  - `ORACLE_GAPS_TEST_PAUSE_AT` names one point at which the CLI holds: `note`
    (after the note line is written, before the check starts), and `child` (a
    supervised child, before it writes anything; it waits on timers, so its
    orphan watchdog keeps running). A hold at `note` blocks synchronously. At
    either point the CLI writes the file `ORACLE_GAPS_TEST_PAUSE_MARKER` (when
    set) and waits until the file `ORACLE_GAPS_TEST_PAUSE_UNTIL` exists.
  - `ORACLE_GAPS_TEST_PAUSE_MARK` and `ORACLE_GAPS_TEST_PAUSE_ARM` (daemon points):
    `ORACLE_GAPS_TEST_PAUSE_AT` also names `daemon-reply` (holds a daemon's reply
    after the check) and `daemon-read` (holds its first connection unread, once
    `ORACLE_GAPS_TEST_PAUSE_ARM` names an existing file; `daemon-reply` too, when
    `ORACLE_GAPS_TEST_PAUSE_ARM` is set) and `daemon-check` (holds a daemon's
    first armed check before it runs, until the file
    `ORACLE_GAPS_TEST_PAUSE_RELEASE` names exists). The blocked process
    writes its pid to `ORACLE_GAPS_TEST_PAUSE_MARK`, whole (a temp file, then a
    rename), and the test parses the pid as a positive integer before it sends
    any signal, so no signal is needed to pause on win32.
  - `ORACLE_GAPS_TEST_WAIT_MARK` names a file a check's request writes when
    its daemon has sent nothing for `ORACLE_GAPS_TEST_WAIT_MS`, the point at
    which the CLI would run the check cold. With the mark set, the request
    writes it there and keeps waiting, so the test acts on the CLI's wait, not
    on the clock.
  - `ORACLE_GAPS_TEST_WAIT_MS` (milliseconds, default 60000) is the CLI's wait
    for a daemon to start or to close, and for a daemon that holds its check
    to send anything; a test shortens it to outlast a paused daemon. It is a
    test-only knob, not a setting for users.
  - `ORACLE_GAPS_TEST_SERVED_MARK` names a file the daemon writes its pid to
    after it answers a check, so a test can tell which daemon served an
    earlier check (the warm daemon that a later check's pause must match).
  - `ORACLE_GAPS_TEST_UNSUPERVISED` runs a POSIX check unsupervised, the path win32
    takes (no supervisor writes the run's `--out`), so the daemon request of a run
    that names no directory is reached on every platform.
  - `ORACLE_GAPS_INTERNAL_SUPERVISED` is set by a supervisor for the child it
    starts (its own pid). It is internal, not a user setting: the child kills its
    own process group only when the supervisor that started it has gone and the
    child leads that group.
  - `ORACLE_GAPS_TEST_TORN_ROWS` names a directory where each batch's watchdog
    counts its polls, and a batch's closing row is held half written until the
    watchdog has polled twice. The directory holds a `.begun` marker per batch,
    a `.polls` count per batch, and one marker per hold: `.reached`, or
    `.unreached` after 60 s with no two polls, `.replaced` if the count's file
    was replaced while the hold read it, or `.unreadable` if the hold could not
    read it.
  - `ORACLE_GAPS_TEST_SAMPLES` names a directory where each worker's idle
    sampler raises a count in `<pid>-<threadId>` each time it judges a
    running test. A witness holds its own I/O open until that count rises, so
    the hold is a count and not a time.
  - Both counts are the file's size: each raise appends one byte. A raise never
    replaces the file, because on win32 a rename onto a file that another
    process has open fails, and these files are read while they are raised.
    Their readers fail loudly on a replaced file or an error other than a
    missing file, on every platform.
  - `ORACLE_GAPS_TEST_RUNNER_WRITE` names a directory. Through each test, the
    runner itself holds one write pending on a local pipe whose reader never
    reads, as a write that forwards a test's output can stay pending on
    win32. A copy that goes idle while that write is pending writes an
    `idle-<pid>-<threadId>` marker there.
  - `ORACLE_GAPS_TEST_RUNNER_TIMER` names a directory. Through each test, the
    runner itself keeps one 100 ms interval running, made through the global
    `setInterval` as Vitest's task-update timer is. A copy that goes idle while
    it runs writes an `idle-<pid>-<threadId>` marker there.

  A few endings print no done line, or one more line: a SIGKILL of the CLI,
  or a signal that comes while Node is still starting the CLI, before its
  first line runs (a few tens of milliseconds), ends it with no done line.
  When the run's own process ends without its ending, by a signal sent to
  it rather than the CLI or by a crash (a V8 out-of-memory abort is a
  SIGABRT), the CLI writes `oracle-gaps: done error, the run's process
exited with <signal or code>` and exits 3; after an out-of-memory crash
  the line says to give Node more memory (`NODE_OPTIONS=--max-old-space-size=<MB>`)
  or to run fewer `--contexts`. The static analysis runs on a thread of its
  own, with a heap of its own that may grow to the same limit as the
  process's main heap, on top of it; when it runs out of memory, the run
  ends the same way. An internal error prints one
  `oracle-gaps: error` line with its message, its line breaks escaped,
  and its stack goes to `error.log`. A config's syntax error
  is refused with its first error; a syntax error in a module the config
  imports lets esbuild print its own error block before the refusal.

  Exit codes: 0 the check completed, whatever its gaps (its last line is
  `oracle-gaps: done completed, …`); 2 the run was refused, with `refused:`
  and `fix:` on stderr; 3 an internal error of the CLI; 130 or 143 stopped
  by SIGINT or SIGTERM.

  The check runs in a process group of its own, with every Vitest worker and
  every process that a test starts, except one started detached in a session
  of its own (as some browser drivers are). On SIGINT or SIGTERM the CLI
  signals the whole group, kills what is left 2 s later, and exits 130 or 143.
  A check through the daemon (`--daemon`) runs in the daemon's process; stop
  it with `oracle-gaps --stop-daemon --package <dir>`. While a check waits or
  runs there, the daemon tells the CLI whenever a running copy is polled, and
  whenever the check's static analysis, on a thread of its own, moves on, at
  most once every 200 ms. A
  daemon that sends nothing for 60 s has stopped answering: the CLI prints
  `oracle-gaps: note the package's daemon sent nothing for 60 s; this check
runs cold` and runs the check in its own process, which reports what the
  daemon would have. The daemon keeps running: it drops the abandoned check
  before it runs, or at its next phase, so it writes nothing more into that
  run's output directory, and serves the next check. On Windows, which has no process groups, the run is not
  supervised.

  To check the reuse itself, `--audit-reuse <fraction>` judges that fraction
  of the mutants whose runs came from the store again, from fresh runs. The
  report gives the fresh outcome, and a note names each mutant whose stored
  runs gave another outcome: an input that the store missed.

  A check through the daemon reuses a run while its inputs are unchanged.
  Every read is an input (maintainer decision, 2026-11-16): the modules the
  run loaded, a JS or TS module of the package by its code without its
  comments and formatting, so a doc comment or a reformat leaves its runs
  reusable (maintainer request, 2026-12-09). The comments that change what
  runs stay in the key: Vitest's and Jest's environment pragmas, esbuild's
  `@jsx` pragmas, and `@vite-ignore`. A module is keyed by its full text when
  it does not parse, when it is under `node_modules`, and in every module
  when the config has a plugin of its own that loads or transforms modules,
  since such a plugin can read a comment. A setup file (`setupFiles`) stays
  keyed by its text, so even a comment edit of it recomputes every run (a
  limit). A test whose result depends on a
  function's source text (`Function.prototype.toString`) or on a stack
  trace's line numbers does not see a comment edit (a limit). The files its tests read through `fs` on any path, inside the
  package or outside it, `node_modules` included (`readFileSync`,
  `readFile`, `createReadStream`, and `fs/promises` `readFile`), each by the
  content that the run read; the files its tests stat, by their existence
  and kind (`existsSync`), or by their size, mode, and content
  (`statSync`, `stat` with or without a callback, and `fs/promises` `stat`),
  never by their times or identity: a checkout, a branch switch, or `touch`
  gives a file new times and often a new inode with the same content, so a
  stat of it is unchanged (maintainer decision, 2026-12-08). A test whose
  result depends on a file's times or inode while its size, mode, and
  content stay the same is not seen (a limit). A
  directory's stat is an input by its kind alone, so a directory's own size
  or times are not (a limit, CR-13); the directories its tests list
  (`readdir`, `readdirSync`, `opendir`,
  `opendirSync`, and `fs/promises` `readdir` and `opendir`), each by its
  entries' names and kinds; the environment variables its tests read, by
  value, or all of them when a test lists them; and what Vitest, Vite, and
  the config read in the CLI's process, while Vitest loads and the contexts
  warm, and in each hook of every plugin, Vite's own (such as the
  `tsconfig.json` that its esbuild plugin reads) and the config's alike. A
  file that a reader wrote earlier in the check, before it read it or tested
  whether it exists, is its own output and no input (maintainer decision,
  2026-11-17). For a test, that includes a file that a Node process it
  started wrote, at any depth: each such process preloads the runner's
  write log through `NODE_OPTIONS` (maintainer decision, 2026-11-19). A
  child started with an environment that drops `NODE_OPTIONS`, or a writer
  that is not Node, is not seen, so its file stays an input. A file the
  session wrote that is edited by hand afterwards is seen. Each check hashes
  every file input from its content, so an edit that keeps a file's size and
  modification time (`cp -p`, `rsync -t`, `touch -r`) is seen. A run that an
  edit overlapped, because a file changed after the run read it, is not
  reused. A directory that a test stats or tests for is an input as a
  directory, not by its content.

  A path that a run's own process tree wrote, created or copied before the
  read, is no input, and a directory the run added entries to is no input;
  mkdir and mkdtemp count as writes (accepted 2026-12-02, maintainer). A path
  the run read present and then changed, which the tree did not write first,
  is an input that moved. Limit, accepted 2026-12-02 (maintainer): a later run
  that finds a leftover of an earlier run at such a path reuses the stored run,
  so a test whose outcome depends on that leftover is not hermetic.

  The CLI sends its environment with each request, so it sends it only to a
  daemon socket that this user owns; a socket another user made in the
  shared temporary directory is refused, and no request goes to it. On
  Windows, a named pipe has no owner check here.

  The daemon runs every check in the environment that the CLI asking for it
  has. While a context warms, Vitest and Vite read every environment
  variable by value, so a check from an environment that differs in any
  variable, even one no test reads (`OLDPWD`, `SHLVL`, a terminal's session
  id), starts a new daemon and runs every unit again, as a cold run does.
  So does a check after a file that Vitest, the config, or a plugin read or
  wrote has changed.

  The harness gives each worker thread and each child process that a test
  starts its preload, at any depth (a worker started by a worker included),
  so their reads are inputs too. A `require` in a test
  consults the `package.json` files that decide a package's `main` and
  `type`; Node reads them itself, so the harness records them through a
  wrapper on `Module._resolveFilename`, a private Node API (check.mjs says
  what changes if a Node version alters it). A child process that
  the test starts with an environment that drops `NODE_OPTIONS` is not
  watched (#143). A file that the runner created for the run (its capture
  rows and its `test-output.log`) is the runner's output: an append to one
  of them reads nothing first, and a plain read of either is still an input.

  These reads are no input yet, so an edit to the file alone does not rerun
  the tests that read it: a read through a file descriptor, after `open`,
  `openSync`, or the `fs/promises` `open` (#141); a link's target, or the
  rest of the stat family, `lstat`, `readlink`, `realpath`, `access`, and
  `exists` (#142); `glob`, `globSync`, `copyFile`,
  `copyFileSync`, `cp`, `cpSync`, `openAsBlob`, `statfs`, and the
  `fs/promises` `glob`, `copyFile`, `cp`, and `statfs` (#152); the
  module-level reads of a test file whose tests are all skipped (#153); and
  the earlier content of a file that a test partly writes or fails to write,
  then reads. Run the check cold (without `--daemon`)
  after an edit to a file read that way. A later release records all of
  them except `watch` and `watchFile`, which wait for future changes and
  stay no input (maintainer decision, 2026-11-13, with `watchFile` in the
  family of `watch`).

## Bind calibrations to histories

A calibration's `history` selects an existing input directly:

```ts
calibrations: [
  {
    name: 'drops the committed row',
    law: 'durable publication',
    history: { constructed: 'a committed write' },
    corrupt: dropCommittedRow,
  },
]
```

Generated sources accept `{ constructed: name }` and `{ fixed: name }`.
Enumerated sources accept `{ enumerated: index }` (zero-based) or
`{ enumerated: name }`, using `label` or the framework's default data label.
Unknown or duplicate names, invalid indices, and incompatible source kinds fail
registration before a driver runs.

The selected clean run must pass and actually enter every state the history
declares. When the property declares states, every state the clean run enters
must also be declared. The mutation must apply, and the check must reject it
under exactly the named law. A failed clean run, missing reach, inapplicable corruption,
passing mutant, wrong-law rejection, or driver setup error fails the calibration
directly. It never searches another history.

Mutant drivers use the same verdict rules as ordinary histories. A violation at
a recorded checkpoint decides before a later driver error. A controlled clock
that exceeds its timer bound reports `bounded clock`, unless an earlier recorded
violation already decides.

An optional `difference: string | RegExp` also requires the violation's
difference to contain the text or match the pattern. The law is checked first.
A bound mismatch fails directly. An unbound mutant driver can still try a later
candidate, as it can for a wrong law.

A selected construction uses one deterministic seed derived from the property
id and calibration name. Inserting or reordering other calibrations leaves this
seed unchanged. Each driver execution builds from that seed afresh and resolves
its plan once. This preserves builder-created metadata, including WeakMap
associations, and avoids reusing consumed plans. Fixed and enumerated selectors
preserve the existing history's identity and semantics. Use `resolve` to create a
fresh mutable execution plan from those histories for each driver run. Each
calibration remains on the `calibration` route, so a failed self-check is a
framework error in the gap report. Campaign units now support `UNIT` replay.
Bound calibrations still use their stable name-derived seed; fresh-seed
calibrations and their replay support remain follow-up work.

For automatic forced-probe controls, opt a state into direct selection:

```ts
probeHistories: {
  'committed write': {
    notEntered: { fixed: 'no writes' },
    // Optional: entered: { constructed: 'a committed write' }
  },
}
```

The clean-entered history detects the probe forced not entered. If `entered`
is omitted, exactly one construction must declare the state in `enters`.
The clean-not-entered history detects the probe forced entered and always needs
an explicit selection. Neither control may silently disappear.

During consumer migration, an unbound authored calibration or entirely unbound
probe state retains candidate search. Registration warns once per property per
process, naming its unbound calibrations. Collect-only runs (`ORACLE_MANIFEST`)
stay silent and do not consume that warning. Bind both probe controls together with
`probeHistories`. Search will be removed after consumers migrate, before the
first npm release.

</details>
