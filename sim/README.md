# sim

A harness that drives the real `bin/marrow` against a throwaway world. It builds the world,
the call wrapper, the guard and the clock. Nothing here touches the real vault, real
projects, the real remote, `gh` or `marrow publish`. No clock or random seam exists in `src/`.

```
bun run sim -- --days <N> --seed <S> [--out <file>] [--no-probe] [--keep]
bun test sim
```

`--out` defaults to `$TMPDIR/marrow-sim-out/sim-seed<S>-<N>d.json`. `--no-probe` skips the
probe world. `--keep` leaves the temp roots in place. The process exits 0 only if every
setup call exited 0 and every preload probe passed.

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
| `sim.test.ts` | guard, determinism and clock tests |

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
The harness does not generate activity; `--days` only moves that clock.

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

Logged paths have the temp root replaced by `<root>` and UUIDs by `<uuid>`, so two runs of a
seed compare equal once `ms` is dropped (`withoutWallTime`).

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

- `ops`: the setup calls (10 attaches, 2 syncs).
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
