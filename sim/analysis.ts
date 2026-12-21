// Numbers for the report, computed from a run's log: wall time per command, how it changes as the
// vault grows, what a thread costs over its life and what a month costs one project.
import { commandKey, type OpRecord } from "./cli";
import type { ActivityLog } from "./drive";

export const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
// Nearest rank: the smallest value with at least 95% of the samples at or below it.
export const p95 = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
};
export const dayOf = (o: OpRecord, start: string): number => Math.floor((Date.parse(o.now) - Date.parse(start)) / 86_400_000);

// The sim's own listing after a sync, to compare with the model. It is not work a person does.
export const isHarness = (o: OpRecord): boolean => o.phase === "activity" && o.args[0] === "thread" && o.args[1] === "list";
const label = (o: OpRecord): string => (o.phase === "invariant" ? "check " : "") + commandKey(o.args);

export interface CommandRow { cmd: string; n: number; medianMs: number; p95Ms: number; maxMs: number }
export function commandRows(ops: OpRecord[], phase: "activity" | "invariant"): CommandRow[] {
  const by = new Map<string, number[]>();
  for (const o of ops.filter((x) => x.phase === phase && !isHarness(x))) by.set(commandKey(o.args), [...(by.get(commandKey(o.args)) ?? []), o.ms]);
  return [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([cmd, ms]) => ({ cmd, n: ms.length, medianMs: Math.round(median(ms)), p95Ms: Math.round(p95(ms)), maxMs: Math.round(Math.max(...ms)) }));
}

export interface GrowthWindow { label: string; endDay: number; open: number; closed: number; cells: Record<string, { n: number; medianMs: number }> }
export interface Growth { windows: GrowthWindow[]; commands: string[] }
// Windows end at days 5, 10, 20 and 30 (day numbers start at 1); a shorter run ends at its last day.
export function growth(ops: OpRecord[], act: ActivityLog, start: string, days: number): Growth {
  const edges = [5, 10, 20, 30].filter((b) => b < days).concat(days);
  const by = new Map<string, number[]>();
  const commands = new Set<string>();
  const windows = edges.map((hi, i) => {
    const lo = edges[i - 1] ?? 0;
    const cells: GrowthWindow["cells"] = {};
    for (const o of ops) {
      if ((o.phase !== "activity" && o.phase !== "invariant") || isHarness(o)) continue;
      const d = dayOf(o, start);
      if (d < lo || d >= hi) continue;
      by.set(`${hi}|${label(o)}`, [...(by.get(`${hi}|${label(o)}`) ?? []), o.ms]);
      commands.add(label(o));
    }
    const rec = (act.daily ?? []).find((d) => d.day === hi - 1);
    const sum = (k: "open" | "closed") => Object.values(rec?.threads ?? {}).reduce((n, t) => n + t[k], 0);
    return { label: `days ${lo + 1}-${hi}`, endDay: hi, open: sum("open"), closed: sum("closed"), cells, hi };
  });
  const sorted = [...commands].sort((a, b) => a.localeCompare(b));
  for (const w of windows) for (const c of sorted) { const ms = by.get(`${w.endDay}|${c}`); if (ms) w.cells[c] = { n: ms.length, medianMs: Math.round(median(ms)) }; }
  return { windows: windows.map(({ hi: _hi, ...w }) => w), commands: sorted };
}

export interface Lifecycle { threads: number; callsPerThread: number; byCommand: Record<string, number>; handEditsPerThread: number; handEditsByKind: Record<string, number> }
export function lifecycle(ops: OpRecord[], act: ActivityLog): Lifecycle {
  const threads = Math.max(1, act.threads.total);
  const byCommand: Record<string, number> = {};
  let calls = 0;
  for (const o of ops) if (o.phase === "activity" && !isHarness(o)) { byCommand[commandKey(o.args)] = (byCommand[commandKey(o.args)] ?? 0) + 1; calls++; }
  return { threads: act.threads.total, callsPerThread: calls / threads, byCommand, handEditsPerThread: act.handEdits.count / threads, handEditsByKind: act.handEdits.byKind };
}

export interface ProjectCost { project: string; threads: number; threadCalls: number; syncs: number; sharedCalls: number; calls: number; wallSec: number; handEdits: number }
// One project's month: its own thread and sync calls, an equal share of the calls that cover the
// whole fleet (status, doctor, refresh), its wall time and its hand edits.
const projectOf = (args: string[]): string | undefined => { const i = args.indexOf("--project"); return i >= 0 ? args[i + 1] : undefined; };
export function monthCost(ops: OpRecord[], act: ActivityLog, projects: string[]): ProjectCost[] {
  const mine = (o: OpRecord): string | undefined => (o.args[0] === "sync" ? o.args[1] : o.args[0] === "thread" ? projectOf(o.args) : undefined);
  const work = ops.filter((o) => o.phase === "activity" && !isHarness(o));
  const shared = work.filter((o) => mine(o) === undefined);
  const sharedMs = shared.reduce((n, o) => n + o.ms, 0);
  return projects.map((p) => {
    const own = work.filter((o) => mine(o) === p);
    const t = act.threads.perProject[p];
    return {
      project: p, threads: (t?.open ?? 0) + (t?.closed ?? 0),
      threadCalls: own.filter((o) => o.args[0] === "thread").length, syncs: own.filter((o) => o.args[0] === "sync").length,
      sharedCalls: shared.length / projects.length, calls: own.length + shared.length / projects.length,
      wallSec: (own.reduce((n, o) => n + o.ms, 0) + sharedMs / projects.length) / 1000,
      handEdits: act.handEdits.list.filter((e) => e.project === p).length,
    };
  });
}
