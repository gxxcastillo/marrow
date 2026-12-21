// Probes two things before anything else runs: what a spawn costs, and
// whether the clock preload reaches every command that reads the date.
import path from "node:path";
import { git } from "../src/git";
import { dayPrefix } from "../src/thread-id";
import { cli, commandKey, type OpRecord, type World } from "./cli";
import { attachProject, withIsolatedGit } from "./world";

export interface CommandCost { command: string; n: number; medianMs: number; minMs: number; maxMs: number }
export interface Coverage { command: string; preloaded: string; expected: string; observed: string; covered: boolean }

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function spawnCost(ops: OpRecord[]): CommandCost[] {
  const groups = new Map<string, number[]>();
  for (const op of ops) groups.set(commandKey(op.args), [...(groups.get(commandKey(op.args)) ?? []), op.ms]);
  return [...groups].map(([command, ms]) => ({
    command, n: ms.length, medianMs: Math.round(median(ms) * 100) / 100, minMs: Math.min(...ms), maxMs: Math.max(...ms),
  }));
}

// The id prefix a date earns, computed from the date's UTC parts because the CLI runs with TZ=UTC.
export function utcDayPrefix(iso: string): string {
  const d = new Date(iso);
  return dayPrefix(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const COST_REPEATS = 5;

// Runs on a world with machine A's first `ignored` project attached. Records into world.ops.
export async function runProbes(world: World): Promise<Coverage[]> {
  world.phase = "probe";
  const project = world.projects.find((p) => p.kind === "ignored")!;
  await attachProject(world, "A", project);
  const cwd = project.paths.A;
  const coverage: Coverage[] = [];

  const T_CREATE = "2026-01-15T12:00:00Z";
  const created = await cli(world, "A", ["thread", "create", "Probe preload thread"], { cwd, now: T_CREATE });
  const id = /created \S+?#(\S+)/.exec(created.stdout)?.[1] ?? "";
  const shown = await cli(world, "A", ["thread", "show", id, "--json"], { cwd, now: T_CREATE });
  const createdAt = (() => { try { return String(JSON.parse(shown.stdout).record.created_at ?? ""); } catch { return ""; } })();
  const wantPrefix = utcDayPrefix(T_CREATE);
  coverage.push({
    command: "thread create", preloaded: T_CREATE, expected: `id starts ${wantPrefix}; created_at starts 2026-01-15T12:00:00`,
    observed: `id ${id}; created_at ${createdAt}`, covered: id.startsWith(wantPrefix) && createdAt.startsWith("2026-01-15T12:00:00"),
  });

  // The create above left the worktree dirty, so this sync commits it.
  const T_SYNC = "2026-01-16T08:30:15Z";
  await cli(world, "A", ["sync"], { cwd, now: T_SYNC });
  const log = await withIsolatedGit(() => git(["log", "-1", "--format=%aI|%cI|%s"], path.join(cwd, ".agents")));
  const [authorDate = "", committerDate = "", subject = ""] = log.stdout.split("|");
  coverage.push({
    command: "sync", preloaded: T_SYNC, expected: "subject has sync 2026-01-16T08:30:15; author and committer dates 2026-01-16T08:30:15",
    observed: `subject ${subject}; author ${authorDate}; committer ${committerDate}`,
    covered: subject.includes("sync 2026-01-16T08:30:15") && authorDate.startsWith("2026-01-16T08:30:15") && committerDate.startsWith("2026-01-16T08:30:15"),
  });

  // doctor reads Date.now() once, to age the tarballs under backups/ (real file mtimes, so the
  // real present). A preloaded date before the present sees none stale; one 45 days after sees them.
  const STALE = /backups? older than 30 days/;
  const before = await cli(world, "A", ["doctor"], { cwd, now: "2026-02-01T00:00:00Z" });
  const later = new Date(Date.now() + 45 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
  const after = await cli(world, "A", ["doctor"], { cwd, now: later });
  coverage.push({
    command: "doctor", preloaded: `2026-02-01T00:00:00Z then ${later}`, expected: "no stale-backup warning at the first date; one at the second",
    observed: `first: ${STALE.test(before.stdout) ? "warned" : "no warning"}; second: ${STALE.test(after.stdout) ? "warned" : "no warning"}`,
    covered: !STALE.test(before.stdout) && STALE.test(after.stdout),
  });

  const repeated: string[][] = [["--version"], ["status"], ["doctor"], ["thread", "list"], ["sync"]];
  for (const args of repeated) for (let i = 0; i < COST_REPEATS; i++) await cli(world, "A", args, { cwd });
  for (let i = 0; i < COST_REPEATS; i++) await cli(world, "A", ["thread", "create", `Probe cost ${i}`], { cwd });
  return coverage;
}
