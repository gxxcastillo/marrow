# sim

A harness that drives the real `bin/marrow` against a throwaway world. It builds the world,
the call wrapper, the guard and the clock. Nothing here touches the real vault, real
projects, the real remote, `gh` or `marrow publish`. No clock or random seam exists in `src/`.

```
bun run sim -- --days <N> --seed <S> [--out <file>] [--no-probe] [--keep]
                [--profile <file>] [--scale <f>] [--calendar-only] [--no-activity]
bun test sim
```

`--out` defaults to `$TMPDIR/marrow-sim-out/sim-seed<S>-<N>d.json`. `--no-probe` skips the
probe world. `--keep` leaves the temp roots in place. `--profile` reads rates from another
file (default `profile.json`). `--scale` fixes the creation-rate factor (otherwise it is measured, see below), so the calendar
does not depend on how fast the machine is. `--calendar-only` generates and executes the calendar against a
dry environment with no spawns and no world. `--no-activity` runs setup and probes only.
The process exits 0 only if every setup call exited 0, every preload probe passed and the
final model check matched. Unexpected non-zero exits during activity are listed, not fatal.

## Files

| File | Role |
| --- | --- |
| `run.ts` | entry point and log writer |
| `world.ts` | builds the world and runs setup (attach on both machines, one sync each) |
| `cli.ts` | `cli()` wrapper, types, spawn environment, log normalization |
| `guard.ts` | `assertSafe`, called by `cli()` before every spawn |
| `clock.ts` | preload that freezes `Date` at `SIM_NOW` |
| `probe.ts` | spawn-cost statistics and preload-coverage probes |
| `rng.ts` | seeded random source (mulberry32) |
| `profile.json`, `profile.ts` | the rates of a busy month, validation, `scaled()` |
| `calendar.ts` | abstract per-day operations from the profile and the seed |
| `model.ts` | ground truth for every thread the sim creates, with cycle checks |
| `activity.ts` | `Executor`: resolves calendar operations against the model and runs them |
| `plan.ts` | calibration, cost estimate, one-time scale-down, final model check |
| `drive.ts` | runs calibration, calendar and check; `--calendar-only` entry |
| `env.ts` | real environment (calls `cli()`) and dry environment |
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
The setup syncs use the clock at the start date plus `--days`.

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
- any `GH_*` or `GITHUB_*` variable is set, or `gh` is reachable on the spawn `PATH`.

Real vault paths: `.marrow` under the account home, `os.homedir()` and `$HOME`, plus the
runner's own `MARROW_HOME` if set. All comparisons use realpath of the longest existing prefix.

## Clock

`clock.ts` replaces `globalThis.Date` with a proxy frozen at `SIM_NOW`: `new Date()`,
`Date.now()` and `Date()` return it; calls with arguments and `Date.parse`/`Date.UTC` are
unchanged. The clock is frozen for the whole call, so a clock-polling wait in `src/` would hang under the sim. File mtimes and wall time stay real. Spawned `git` follows the `GIT_*_DATE` pair.

## Log

`{ seed, days, bun, ops, summary, spawnCost, preloadCoverage, probeOps, wallMs }`.

- `ops`: the setup calls (10 attaches, 2 syncs), then the activity calls.
- `activity`: roles, scale record, per-project thread counts, CLI calls by command, hand edits
  (count, by kind, list), unexpected non-zero exits, expected failures and the model check.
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

After setup the run simulates `--days` days on machine A from 2026-01-05 (a Monday). Machine B
is unused. Rates live in `profile.json`:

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

### Expected and unexpected exits

`doctor` exits 1 on the bare container because the parent-ignore check cannot pass there. It is
listed under expected failures only for exit 1, with empty stderr, and every FAIL line exactly
`FAIL  <bare project>: parent repo (<path>) does not ignore .agents`. Any other non-zero exit is
listed under `activity.unexpected` and printed in the summary under `!!! UNEXPECTED`; the process
still exits 0 for them.

### Expected refusals

After a close, reparent or blocker change, with chance `illegalShare`, the executor runs one
operation marrow must refuse, picked from `Model.illegal()`: close a thread with an open child, set
a parent to a descendant, add a blocker that closes a wait cycle. Each must exit non-zero and
leave the vault as it was, which the final check compares with the model. Refusals are listed
in `activity.expectedRefusals`. One marrow accepts is listed as unexpected and applied to the
model. The dry environment cannot refuse, so it skips the check.

### Final check

The model is compared with `thread list --all --json` for each project: counts, open and closed
split, ids, parent, blockers and status. A project with creates planned must also hold at least
`minThreadsPerProject` threads. Any mismatch makes the run exit 1.

### Hand edits

Hand edits go through `Env.write`, which refuses any path outside the temp root (`..` and
symlinks resolved). The parent's HEAD for the state stamp is read with the wrapper `git` under the
spawn environment, not the runner's.
