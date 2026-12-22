# sim

A harness that drives the real `bin/marrow` against a throwaway world. It builds the world,
the call wrapper, the guard and the clock. Nothing here touches the real vault, real
projects, the real remote, `gh` or `marrow publish`. No clock or random seam exists in `src/`; the preload
`clock.ts` supplies both.

```
bun run sim -- --days <N> --seed <S> [--out <file>] [--no-probe] [--keep]
                [--profile <file>] [--scale <f>] [--calendar-only] [--no-activity]
                [--no-scenarios] [--scenario-days name=day,...] [--report <dir>]
bun sim/summarize.ts --out <dir> <log.json>...
bun test sim
```

The sim tests also run under the repo-wide `bun test` (about 65 s of the total). Each test that builds a
world sets its own 120 s timeout; read-only guard and normalize tests share one world built in `beforeAll`.

`--out` defaults to `$TMPDIR/marrow-sim-out/sim-seed<S>-<N>d.json`. `--no-probe` skips the
probe world. `--keep` leaves the temp roots in place. `--profile` reads rates from another
file (default `profile.json`). `--scale` fixes the creation-rate factor (otherwise it is measured, see below), so the calendar
does not depend on how fast the machine is. `--scale` is required for reproducibility across machines:
without it the factor is measured, so a slower machine may scale the month differently. `--calendar-only` generates and executes the calendar against a
dry environment with no spawns and no world. `--no-activity` runs setup and probes only.
`--no-scenarios` leaves out the collision and fault scenarios (machine B still works).
`--scenario-days collision=2,readonly=3` pins scenarios to days; names are `collision`, `readonly`,
`duplicate-note`, `corrupt-index`, `stale-stamp`, `divergent`. Without it the seed picks one
working day per scenario.
`--report <dir>` writes `<dir>/report.md` for the run (see Invariants and report).
`summarize.ts` writes one report from one or more `--out` logs, so seeds 1-3 give one report.
The process exits 0 only if the run passes the gate (see Final check and exit code).

## Files

| File | Role |
| --- | --- |
| `run.ts` | entry point and log writer |
| `gate.ts` | what fails a run |
| `world.ts` | builds the world and runs setup (attach on both machines, one sync each) |
| `cli.ts` | `cli()` wrapper, types, spawn environment, log normalization |
| `guard.ts` | `assertSafe`, called by `cli()` before every spawn |
| `clock.ts` | preload that freezes `Date` at `SIM_NOW` and seeds `crypto.getRandomValues` from `SIM_RANDOM` |
| `probe.ts` | spawn-cost statistics and preload-coverage probes |
| `rng.ts` | seeded random source (mulberry32) |
| `profile.json`, `profile.ts` | the rates of a busy month, validation, `scaled()` |
| `calendar.ts` | abstract per-day operations from the profile and the seed |
| `model.ts` | ground truth for every thread the sim creates, with cycle checks |
| `activity.ts` | `Executor`: resolves calendar operations against the model and runs them |
| `plan.ts` | calibration, cost estimate, one-time scale-down, final model check |
| `drive.ts` | runs calibration, calendar and check; `--calendar-only` entry |
| `env.ts` | real environment (calls `cli()`) and dry environment |
| `calendar-b.ts` | machine B's sessions and the scenario schedule |
| `fleet.ts` | which machine is behind the origin, per project |
| `reconcile.ts` | runs the git steps `sync` printed in its refusal, in order, and records them |
| `conflict.ts` | keeps both sides of a conflicted file and later checks every line is still there |
| `view.ts` | judges a `thread list --json` result against the model |
| `fixture.ts` | guarded file, permission and git access inside the world, for the scenarios |
| `scenario-ctx.ts`, `scenarios.ts` | step recording and the scenario dispatcher |
| `collision.ts` | same-day id collision |
| `faults.ts`, `faults-sync.ts` | read-only `threads/`, duplicate note, corrupt index, stale stamp, divergent edits |
| `timing.ts`, `report.ts` | per-command times by day bucket, console summary of the two-machine part |
| `ready.ts` | the ready set of a project, computed from the model over the threads one machine has seen |
| `judge.ts` | reads `doctor`, `status` and `thread list --ready` output |
| `tracker.ts` | wraps the environment to see sync refusals and scenario days |
| `invariants.ts` | the five checks run after every simulated day |
| `analysis.ts` | median, p95, growth windows, thread lifecycle, month cost |
| `findings.ts` | groups breaks and observed behaviors into distinct problems |
| `report-md.ts`, `summarize.ts` | render `report.md` from one or more logs |
| `invariants.test.ts` | unit tests for the files above |
| `gate.test.ts` | what makes the run exit 1 |
| `scenarios.test.ts` | what makes a scenario unhealthy, with scripted command output |
| `sim.test.ts` | guard, determinism, clock, profile, calendar, model and dry-run tests |

## World

One temp root (a `mkdtemp` under the system temp directory, realpath-resolved) holds:

- `origin.git`, the shared remote, a bare repo at a local path (as `makeFixture` creates it).
- Machine A: `marrow-home/` (the fixture vault) and `dev/<project>`.
- Machine B: `machine-b/marrow-home/` (a bare clone of the origin, taken after A's attaches
  have pushed, as `test/multimachine.test.ts` does) and `machine-b/dev/<project>`.
- `home/`, the `HOME` of every spawn, and `bin/`, the `PATH` of every spawn.

Fixtures come from `test/fixtures.ts` (`makeFixture`, `makeProjectRepo`, `setTestIdentity`),
imported unchanged. While building, git's global and system config are masked
(`withIsolatedGit`).

Five projects: alpha, bravo, charlie, delta, echo. The seed assigns each one a kind:

| Kind | Count | Machine A | Machine B |
| --- | --- | --- | --- |
| `ignored` | 3 | repo whose `.gitignore` has `.agents/`, existing `.agents/` adopted | repo, `.agents/` created by attach |
| `untracked` | 1 | repo with no ignore line, existing `.agents/` adopted; attach appends the line | same, no `.agents/` yet |
| `bare` | 1 | bare container (`<project>/.bare` and a `.git` file), attached with `--id <name>`, memory created fresh | same, attached with `--id` |

`attach` cannot adopt existing `.agents/` in a bare container (it needs a work tree), so
machine A creates fresh memory there.

Setup order, fixed by the seed: five attaches on A, clone the vault for B, five attaches on
B, `sync` on A, `sync` on B. The syncs run with the clock at the start date plus `--days`.

## `cli()`

`cli(world, machine, args, { now, cwd, stdin })` spawns
`bun --preload sim/clock.ts bin/marrow <args>` and returns, and appends to `world.ops`:
`seq, phase, machine, args, cwd, now, code, ms, stdout, stderr`. The spawn environment is
built from scratch, not inherited:

- `MARROW_HOME` is the machine's vault parent. `HOME` is `<root>/home`.
- `PATH` is `<root>/bin`, holding wrapper scripts for `git` and `tar` only, so `gh` and `rg`
  are unreachable. `doctor` therefore warns `gh not available`.
- `TZ=UTC`, `LC_ALL=C`, `TMPDIR=<root>/tmp`, `GIT_TERMINAL_PROMPT=0`.
- `SIM_NOW`, `GIT_AUTHOR_DATE` and `GIT_COMMITTER_DATE` are the call's date.
- `GIT_ALLOW_PROTOCOL=file`: project origins are `https://github.com/test/<name>.git` (attach
  derives ids from github.com URLs, so a non-routable host does not work). Git refuses any
  non-local transport. The guard requires it.
- Fixed git author and committer, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`.

The returned record carries the raw stdout and stderr. The logged record is normalized: the
temp root (also as truncated by `status`) becomes `<root>`, UUIDs `<uuid>`, hashes `<hash>`,
the process id in temp file names `<pid>`,
and thread ids `<tN>` in order of creation (ids are random, and `thread rename` keeps the
label). `thread list` output is logged sorted. Two runs of a seed compare equal once `ms` is
dropped (`withoutWallTime`).

## Guard

`assertSafe` runs inside `cli()` before every spawn, with the exact environment and cwd about
to be used, and throws `GuardError` (nothing is spawned or logged) when any of these holds:

- the root is not under the system temp directory, or overlaps a real vault path;
- `MARROW_HOME` is unset, is, or is inside or contains, a real vault path, or is outside the root;
- `HOME` or `HOME/.marrow` is outside the root;
- the cwd or any project path (both machines) is outside the root;
- any `GH_*` or `GITHUB_*` variable is set, or `gh` is reachable on the spawn `PATH`;
- `GIT_ALLOW_PROTOCOL` is not `file`;
- an argument that is an absolute path, or a relative one that exists from the cwd (also the value
  after `=` in `--opt=value`), points outside the root. Plain option values pass;
- a marrow call (not a git call) names a command off the allowlist: `attach`, `sync`, `status`,
  `doctor`, `refresh`, `--version`, and `thread` with `create`, `close`, `set`, `rename`, `list` or
  `show`. `publish`, `update` and everything else are denied.

Setup git (`initWorkTree`, `makeParent`, the vault clone for machine B, the probe's `git log`) runs
through `setupGit`, which checks each cwd is inside the root, with `withIsolatedGit` masking git
config and setting `GIT_ALLOW_PROTOCOL=file`. `reconcile.ts` runs only these git subcommands from
the steps `sync` prints: `stash`, `merge`, `pull`, `add`, `rm`, `commit`, `diff`, `rev-parse`,
`status`. Another one is recorded as a reconcile failure and not run.

`--out` and `--report` are operator-chosen output paths. They are refused (exit 2) inside a real
vault path or inside a directory named `.agents`; anywhere else is the operator's call.
`--scenario-days` takes `name=<digits>`; anything else exits 2.

Real vault paths: `.marrow` under the account home, `os.homedir()` and `$HOME`, plus the
runner's own `MARROW_HOME` if set. All comparisons use realpath of the longest existing prefix.

## Clock

`clock.ts` replaces `globalThis.Date` with a proxy frozen at `SIM_NOW`: `new Date()`,
`Date.now()` and `Date()` return it; calls with arguments and `Date.parse`/`Date.UTC` are
unchanged. The clock is frozen for the whole call, so a clock-polling wait in `src/` would hang under the sim. File mtimes and wall time stay real. Spawned `git` follows the `GIT_*_DATE` pair.

### Random

`SIM_RANDOM` (an integer) replaces `crypto.getRandomValues` with a mulberry32 stream. Each
spawn gets its own seed from the world seed and its op number (`randomSeed` in `cli.ts`), so a
thread id's random suffix repeats for a seed and an op sequence. `crypto.randomUUID` is left
alone: it only names lock, temp and backup files, and the log normalizes those. Without this
the collision scenario would find a different id on every run.

## Log

`{ seed, days, bun, ops, summary, spawnCost, preloadCoverage, probeOps, timing, wallMs }`.

- `ops`: the setup calls (10 attaches, 2 syncs), then the activity and scenario calls, each with its
  machine and phase (`activity`, `scenario:<name>`, `final-sync`, `check`).
- `timing`: median and maximum wall time per command for days 1-5, 6-10, 11-20 and 21-30 of the
  activity, plus the scenario calls. Wall times vary, so it is not compared.
- `activity.daily`: one record per simulated day with the invariant results (see below).
- `activity`: roles, scale record, per-project thread counts, CLI calls by command, hand edits
  (count, by kind, list), unexpected non-zero exits, expected failures, the model check on
  machine A, `twoMachine` (below) and `scenarios`.
- Determinism covers `ops` only. `probeOps` is not deterministic: the doctor probe uses the real
  now plus 45 days.
- `probeOps`: the probe world's calls. It is a second world built from the same seed, with
  one project attached on machine A, so probe thread ids and timings never enter `ops`.
- `spawnCost`: count, median, min and max of `ms` per command over `ops` and `probeOps`,
  including `bun` start and the preload. `--version` is the floor.
- `preloadCoverage`: for `thread create`, `sync` and `doctor`, the preloaded date, what was
  expected and what was observed. Thread ids come from `crypto`, so only the day prefix is
  deterministic.

## Reading the probes

- `thread create`: id day prefix equals `dayPrefix` of the preloaded date; `thread show
  --json` `created_at` carries the date.
- `sync`: the commit subject `<project>: sync <local ISO time>` carries the preloaded time;
  the commit's author and committer dates carry it too (from `GIT_*_DATE`).
- `doctor`: its only date use is `Date.now()` against `backups/` file mtimes (real time).
  Preloading a date before the present gives no stale-backup warning; 45 days after the
  present gives one.

## Activity

After setup the run simulates `--days` days from 2026-01-05 (a Monday). Machine A follows the
busy-month rates; machine B follows `machineB` (below). Rates live in `profile.json`:

- Working weekdays, sessions per active day, creates per active day by role, close rate and
  window, and per-create rates for parent, blocker, body, reparent, rename, blocker change
  and body edit.
- Plans per week (1-2 per active project), a `current-state.md` edit per active day, `sync`
  after each session, `status` daily, `doctor` every 7 days, `refresh` every 7 days.
- Roles: `veryActive`, `steady`, `bursty` (burst then gap), `dormant` (stops after day 10).
  `projectRoles` lists one role per project; the seed shuffles which project gets which.

`calendar.ts` produces abstract operations per day. The `Executor` picks targets from the
model with its own seeded random stream, so a close names a thread the model knows is open
and has no open child, and reparent and blocker changes are only chosen when they keep the wait
graph acyclic. The model is independent of the CLI output; after the run `plan.ts` compares it
with `thread list --all --json` for each project: thread count, open and closed split, id
set, and parent and blocker fields.

Hand edits are file writes, not CLI calls: `current-state.md` rewritten with a real stamp
(`As of <date> (@<short head> + ...)`, or `@no-HEAD` for the bare container), plan files, and
appended text in a thread file. They are counted separately from CLI calls in `activity`.

### Machine B

Machine B works on 2 or 3 of the projects (chosen by the seed) on every second working day, 5 hours
after A's session starts: creates, closes and edits as A does, a state edit and a `sync` per
project, then `status`, and `doctor` every third B day (`machineB` in `profile.json`). B draws
from its own random stream, so A's calendar is the same with or without B.

Both machines sync through the shared origin. `Fleet` records which machine is behind per project.
A machine that is behind runs `sync <project>` before its next operation on that project. The model
keeps, per thread, the machine that created and last changed it, whether it reached the origin,
and which machines have seen it, so after each sync on B the thread listing is compared with
what the model says B should hold (`twoMachine.viewMismatches`). The listing is `thread list --all
--json`. A non-zero exit, output that is not a list of threads, or no rows for a project the model
says has threads is a view failure (`twoMachine.viewFailures`), not a pass.

`sync` does not merge. It fast-forwards a clean checkout that is behind. With local changes and a
moved origin it refuses and prints manual git steps (`stash push --include-untracked`,
`merge --ff-only`, `stash pop`).
The sim runs exactly the `git` lines the refusal printed, in order, through the guarded git of
the world (`twoMachine.reconciles`). Quoted arguments are read as a shell reads them. A stash that
saves nothing is a reconcile failure, and the printed `stash pop` is skipped. A pop that conflicts is settled by removing the marker lines, so
both sides stay; the stash is dropped only when this run created it and the conflicts are
resolved. A step that fails without a conflict is recorded as a reconcile failure and drops
nothing. A conflict or merge still open is recorded as blocked, and `sync` is not run over it.
After the next sync, every line either side added to a conflicted file must still be in the
file; the others are listed as content losses. `refresh` leaves a checkout dirty, so a later
`sync` on the other machine often needs this.

`sync <project>` fetches and pushes every attached branch on the machine but fast-forwards only the
named one. It skips a branch the origin already contains, so another project that moved on the
other machine does not fail the sync. A push is rejected only when a branch has diverged. The sim
expects no such exit.

After the 30-day calendar, both machines and A again run `sync` for every project (phase
`final-sync`). The run then checks that every model thread is listed exactly once on each
machine (`twoMachine.everyThreadOnBoth`, `losses` with project, id, day, creating machine and seed)
and repeats the model comparison on B (`twoMachine.checkB`). The summary prints losses, unexpected
exits, view problems, reconcile failures, content losses and unhealthy scenarios with a `!!!` line.

### Scenarios

One working day per scenario (`scenarioDays`, or `--scenario-days`), at 10 hours after the start of
the day. Each scenario records `baseline` (doctor and status before), `observed` (every command
with exit code, stdout and stderr), `recovery`, `healthy` and `checks`. Scenario threads are
tagged and closed again; the busy-month totals leave them out (`twoMachine.scenarioThreads`
counts them). Faults only touch files inside the temp root, through `fixture.ts`, which runs
`assertSafe` on every path first. Permissions are restored before the scenario ends.

- `collision`: A creates a thread and syncs. B, which has not pulled, creates threads until one has
  A's five-character prefix (day prefix plus two digits) or `MAX_ATTEMPTS` (300) is reached.
  B's `sync` is refused and reconciled. When the prefix is shared, the sim records the `doctor`
  WARN on each machine (`checks.prefixWarnings`) and the `note:` lines of `sync`
  (`checks.syncNotes`, only `note: pulled threads` lines that name that prefix). A failed create is kept in `observed`; every cleanup
  `close` is checked, and a failed close or a collision thread left open makes the scenario not
  healthy. Then `thread show <prefix>`, `thread list`, `doctor` and
  `status` run on both machines, `thread show` by full id on A, and the extra threads are closed.
  Checks list lost and duplicated ids. The scenario is not healthy when no shared prefix was
  reached, or when one was reached without both `doctor` warnings and the `sync` note.
- `readonly`: `threads/` is made `555` in one checkout. `thread create`, `thread close`, `thread
  list`, `doctor`, `sync` and `status` run, then `chmod 755`.
- `duplicate-note`: the managed note in `AGENTS.md` is duplicated on B. `doctor`, `refresh` and
  `status` run, then the file is restored. `doctor` must WARN that `AGENTS.md` has 2 notes.
- `corrupt-index`: the memory checkout's git index (inside the vault's `worktrees/` directory) is
  overwritten. `sync`, `status`, `doctor`, `thread list` and `thread create` run, then
  `git read-tree HEAD`.
- `stale-stamp`: three empty commits in the parent repo past `current-state.md`'s stamp, dropped again with `git reset --soft` to the SHA recorded before the commits (only if all three succeeded; otherwise the scenario is not healthy) before the stamp is rewritten (B's parent repo never gets them).
  `sync` and `status` run before that. A line is appended to a thread file first, because `sync`
  warns about the stamp only when it commits something besides `current-state.md`. Both `sync` and
  `status` must report the stale stamp (`checks.missingWarnings`).
- `divergent`: both machines append to the same thread body. A syncs, B's `sync` is refused and the
  printed steps leave conflict markers. `thread list`, `thread show`, `doctor` and `status` run, then
  `sync` runs over the markers. It must refuse and leave HEAD and the index unchanged, and each of
  the four commands must report the conflict (`checks.refusedWithMarkers`, `headUnchanged`,
  `indexUnchanged`, `conflictNotices`, `commandsWithoutNotice`). A report counts only when it names
  the conflicted thread file, or, for `status`, counts the project's conflicted files. Then the markers are removed,
  keeping both edits, and both machines sync until their bodies match.

`healthy` is true when `doctor` is no worse than before (same exit, no new WARN or FAIL line), the
repair commands exited 0, the machines agree and the reports named above appeared. The baseline may
already hold warnings, such as the two environment warnings and shared id prefixes, so "no worse"
compares against it.

A scenario step that expects a command to fail says what the output must say. Every other non-zero
exit, and an expected failure with different output, is an unexpected exit.

### Calibration and scale

Before the calendar runs, the executor makes 3 creates, a rename, 2 closes, at least one
`thread set` (retried until a call is made) and one each of `sync`, `status`, `doctor` and
`refresh` (phase `calibrate`) and takes medians. The estimate is calls times median times
`costGrowthFactor` (per-call cost grows with record count), with `illegalShare` more calls after
each close, reparent and blocker change. A command with no measurement is estimated at the median
of the measured ones and listed in `activity.scale.estimatedCommands`.

If the estimate exceeds `budgetMinutes`, the calendar is regenerated once with creation rates
scaled by a factor that aims at 90% of the budget, rounded down to a multiple of 0.05. The run
fails with a message if the fixed commands (`sync`, `status`, `doctor`, `refresh`) alone use that
much, if the factor would be below 0.05, or if the scaled estimate is still over the budget.
`--scale <f>` sets the factor and skips the measured one; the over-budget check still applies.
The factor and its source (`measured` or `fixed`) are recorded in `activity.scale`. Measured
milliseconds live there too and never in `ops`, so the compared op log depends on timing only
through the factor.

### Unexpected exits

Every non-zero exit during activity or a scenario is listed under `activity.unexpected` and printed
in the summary under `!!! UNEXPECTED`. No command is expected to fail, except the refusals below and
the scenario steps that declare one.

### Expected refusals

After a close, reparent or blocker change, with chance `illegalShare`, the executor runs one
operation marrow must refuse, picked from `Model.illegal()`: close a thread with an open child, set
a parent to a descendant, add a blocker that closes a wait cycle. Each must exit non-zero and
leave the vault as it was, which the final check compares with the model. Refusals are listed
in `activity.expectedRefusals`. One marrow accepts is listed as unexpected and applied to the
model. The dry environment cannot refuse, so it skips the check.

### Final check and exit code

The model is compared with `thread list --all --json` for each project: counts, open and closed
split, ids, parent, blockers and status. A project with creates planned must also hold at least
`minThreadsPerProject` threads.

`gate.ts` decides the exit code. The run prints `gate: PASS`, or `gate: FAIL` with one line per
cause, and exits 1 on any of these: a setup call that exited non-zero, a missed preload probe, a
final model check that did not match on either machine, a lost thread or content line, a view
problem, an unexpected exit, a reconcile failure or block, a scenario whose `healthy` is not true,
or a daily invariant break with no known cause. The one known cause is a manual conflict that
marrow handled as designed: `sync` refused and the printed steps left conflicted files.

### Hand edits

Hand edits go through `Env.write`, which refuses any path outside the temp root (`..` and
symlinks resolved). The parent's HEAD for the state stamp is read with the wrapper `git` under the
spawn environment, not the runner's.

## Invariants and report

After each simulated day, at 22:00 of that day, the run makes read-only calls on both machines
(phase `invariant`) and checks five things. They run only against the real world, not the dry
environment. The cost is about 1 to 3 s per day.

| Invariant | Holds when |
| --- | --- |
| `doctor` | `doctor` prints the two environment warnings (`gh not available; skipped origin visibility check`, `bin/marrow is not on PATH`) at most once each, exactly one WARN per id prefix that two or more of a project's threads share on that machine (closed threads included), and no other WARN or FAIL line |
| `ready` | `thread list --ready --json` lists exactly the ready set over the threads that machine has seen (blockers and children outside that set are ignored) |
| `status` | `status` lists no unavailable project, its summary matches its rows, and a project whose last event was a successful sync with nothing since reads `clean, synced` |
| `sync-conflict` | the git steps printed by a refused `sync` left no conflicted file |
| `vault-private` | each vault's remotes are local paths inside the world, and no `publish` call was made |

The ready set is the spec definition (`src/thread-graph.ts`): open, every blocker closed,
every child closed. A child is any thread whose `parent` is the thread. `model.ts` `readyIds`
ignores children and is not used.

The `ready` comparison is skipped, and counted as skipped, only when the machine's view of a thread
is unknown: a thread it has seen was last changed on the other machine and that change has not
reached it (it is behind the origin, or the other machine has not synced), or a scenario left the
checkout untrusted until its next sync. Otherwise the listing is compared, even when the machine
has not seen every thread. `sync-conflict` counts the refused syncs reconciled that day.
The `doctor` check is skipped for a machine on a day
when a fault scenario ran and was not repaired (`healthy` false). Other days are checked.
The sim computes the expected prefix warnings from its own model. A missing one is a break too.
A conflicted file left by the printed steps is a `sync-conflict` break with a known cause.

A machine that has not received a rename still holds the old ids. In a project with threads the
other machine changed and this one has not received, prefix warnings are compared by prefix and
thread count, not exact ids, and the day counts one `doctor` skip for that project.

Two facts are recorded without being a break: a `refresh` that left a checkout dirty
(`dirty-after-refresh`) and each refused `sync` with the changes seen since the last sync
(`refused-sync`). They feed the findings.

Day numbers in breaks and findings are zero-based: day 0 is 2026-01-05. Growth windows use the
one-based labels "days 1-5", "days 6-10", then windows ending at day 5, 10, 20 and 30 (or at the
last day if the run is shorter), and show the median of each command in the window and the
thread count at its last day. The final syncs after the last day are in the totals and in no
window. No sampling is done. Both machines are checked every day.

`report.md` has these sections:

- Invariants: one PASS, FAIL or NOT CHECKED line per invariant with compared and skipped counts and share, break count,
  the first seed and day and a one-line cause. Breaks are grouped by cause below it.
- Collision and fault results.
- Earlier problems: how often each problem an earlier report found was seen again, and what marrow
  printed where one of them used to be. A check the run never reached reads `not exercised`. A fix
  is stated only when every condition of its scenario held; otherwise the report names what is
  missing.
- What a month costs per project: the count of CLI calls, wall time and hand edits per
  project, per seed. It counts the activity-phase `thread` commands with `--project`, `sync
  <project>`, and an equal share of the fleet-wide `status`, `doctor` and `refresh` calls, on both
  machines. The harness's own `thread list` calls and the daily invariant calls are left out.
- Command timing and growth: count, median and p95 (nearest rank) per command, then the growth
  table and the CLI calls and hand edits per thread lifecycle.
- Findings: one entry per distinct marrow problem, with seeds, days, command, observed
  output and why it is a problem. Observed output is the normalized text from the log.

Unexpected exits, losses, view mismatches, unhealthy scenarios and invariant breaks print `!!!`
lines and are in the log. The gate above decides which of them fail the run.
