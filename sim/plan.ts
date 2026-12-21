// Bounding the run (measure, estimate, scale once) and checking the model against the vault at the end.
import { Executor, type Env } from "./activity";
import type { MachineName } from "./cli";
import { countOps, generateCalendar, type CalDay, type OpType } from "./calendar";
import { Model } from "./model";
import { median } from "./probe";
import { scaled, type Profile } from "./profile";

export interface ScaleRecord {
  measuredMs: Record<string, number>; // median per command at the start of the run
  estimatedCommands: string[]; // commands with no measurement, estimated at the median of the measured ones
  estimatedMs: number; // before scaling
  budgetMs: number;
  factor: number; // 1 means no scale-down
  source: "measured" | "fixed"; // fixed: set with --scale, so the calendar does not depend on timing
  scaledEstimateMs: number;
  opCounts: Record<string, number>; // after scaling
}

const COMMAND_OF: Record<OpType, string | null> = {
  create: "thread create", close: "thread close", reparent: "thread set", blocker: "thread set", rename: "thread rename",
  sync: "sync", status: "status", doctor: "doctor", refresh: "refresh", bodyEdit: null, plan: null, state: null, scenario: null,
};
const FIXED: OpType[] = ["sync", "status", "doctor", "refresh"];
const ILLEGAL_AFTER: OpType[] = ["close", "reparent", "blocker"]; // each may be followed by a refused call
const TARGET = 0.9; // the scale-down aims at this share of the budget, since counts are random
const STEP = 0.05; // the factor is a multiple of this, so near-equal timings give the same calendar

// One timing per command, from calls on the fresh world. The threads are real sim threads (they
// stay in the model). `thread set` is retried until a call is made, since a draw can skip.
export async function measureCosts(ex: Executor, project: string): Promise<Record<string, number>> {
  const run = (type: OpType, global = false) => ex.exec({ type, project: global ? undefined : project, offsetSec: 0 }, 0, "calibrate");
  for (const type of ["create", "create", "create", "rename", "close", "close"] as OpType[]) await run(type);
  for (let i = 0; i < 12 && ex.cliMs["thread set"] === undefined; i++) await run(i % 2 === 0 ? "reparent" : "blocker");
  for (const type of ["sync", "status", "doctor", "refresh"] as OpType[]) await run(type, type !== "sync");
  return Object.fromEntries(Object.entries(ex.cliMs).map(([k, v]) => [k, Math.round(median(v) * 100) / 100]));
}

function estimate(calendar: CalDay[], cost: Record<string, number>, profile: Profile): { total: number; fixed: number; guessed: string[] } {
  const all = Object.values(cost);
  const guess = all.length > 0 ? median(all) : 100;
  const guessed = new Set<string>();
  let total = 0;
  let fixed = 0;
  for (const [type, n] of Object.entries(countOps(calendar)) as [OpType, number][]) {
    const cmd = COMMAND_OF[type];
    if (!cmd) continue;
    if (cost[cmd] === undefined) guessed.add(cmd);
    const calls = n * (ILLEGAL_AFTER.includes(type) ? 1 + profile.illegalShare : 1);
    const ms = (cost[cmd] ?? guess) * calls * profile.costGrowthFactor;
    total += ms;
    if (FIXED.includes(type)) fixed += ms;
  }
  return { total, fixed, guessed: [...guessed].sort() };
}

// Generates the calendar. `fixedScale` sets the creation-rate factor directly. Otherwise, if the
// estimated cost exceeds the budget, the calendar is regenerated once with the creation rates
// scaled down to fit. Either way the factor is recorded, and a calendar still over budget is an error.
export function planCalendar(names: string[], profile: Profile, seed: number, days: number, cost: Record<string, number>, fixedScale?: number, extend: (calendar: CalDay[], profile: Profile) => CalDay[] = (c) => c): { calendar: CalDay[]; scale: ScaleRecord } {
  const budgetMs = profile.budgetMinutes * 60_000;
  let calendar = extend(generateCalendar(names, profile, seed, days), profile);
  const first = estimate(calendar, cost, profile);
  let factor = 1;
  if (fixedScale !== undefined) {
    if (!(fixedScale > 0)) throw new Error(`sim: --scale must be above 0, got ${fixedScale}`);
    factor = fixedScale;
  } else if (first.total > budgetMs) {
    if (first.fixed >= budgetMs * TARGET) {
      throw new Error(`sim: sync, status, doctor and refresh alone are estimated at ${Math.round(first.fixed)} ms of a ${budgetMs} ms budget; scaling cannot fix that`);
    }
    factor = Math.floor((budgetMs * TARGET - first.fixed) / (first.total - first.fixed) / STEP) * STEP;
    if (factor <= 0) throw new Error(`sim: the creation rates would need a factor below ${STEP} to fit ${budgetMs} ms`);
  }
  if (factor !== 1) { const sp = scaled(profile, factor); calendar = extend(generateCalendar(names, sp, seed, days), sp); }
  const final = estimate(calendar, cost, profile);
  if (final.total > budgetMs) {
    throw new Error(`sim: estimated ${Math.round(final.total)} ms at scale ${factor} is over the ${budgetMs} ms budget; pass a smaller --scale or fewer days`);
  }
  return {
    calendar,
    scale: {
      measuredMs: cost, estimatedCommands: final.guessed, estimatedMs: Math.round(first.total), budgetMs,
      factor: Math.round(factor * 1000) / 1000, source: fixedScale === undefined ? "measured" : "fixed",
      scaledEstimateMs: Math.round(final.total), opCounts: countOps(calendar),
    },
  };
}

export interface ProjectCheck {
  project: string;
  model: { total: number; open: number; closed: number };
  actual: { total: number; open: number; closed: number };
  countsMatch: boolean;
  idsMatch: boolean;
  fieldMismatches: string[]; // parent, blocker or status differences, by thread id
  missing: string[]; // model threads the machine does not list
  extra: string[]; // listed threads the model does not have
  enough: boolean; // the model holds at least the minimum for a project that had creates planned
}

interface Listed { id: string; status: string; parent: string | null; blocked_by: string[] }

// Compares the model with `thread list --all --json` for each project.
export async function finalCheck(env: Env, model: Model, now: string, minThreads: Record<string, number> = {}, phase = "check", machine: MachineName = "A"): Promise<{ checks: ProjectCheck[]; listFailures: string[] }> {
  const checks: ProjectCheck[] = [];
  const listFailures: string[] = [];
  for (const project of env.projects) {
    const r = await env.run(["thread", "list", "--all", "--json", "--project", project], now, phase, machine);
    let listed: Listed[] = [];
    try {
      listed = JSON.parse(r.stdout);
    } catch {
      listFailures.push(`${project}: exit ${r.code}, unparseable output`);
    }
    const open = listed.filter((t) => t.status !== "closed").length;
    const m = model.countsAll(project);
    const a = { total: listed.length, open, closed: listed.length - open };
    const modelIds = model.threads(project).map((t) => t.id).sort();
    const actualIds = listed.map((t) => t.id).sort();
    const byId = new Map(listed.map((t) => [t.id, t]));
    const idOf = (key: string | null) => (key === null ? null : model.get(project, key).id);
    const fieldMismatches: string[] = [];
    for (const t of model.threads(project)) {
      const got = byId.get(t.id);
      if (!got) continue;
      const wantBlockers = t.blockers.map((k) => idOf(k) as string).sort().join(",");
      if (got.parent !== idOf(t.parent) || [...got.blocked_by].sort().join(",") !== wantBlockers) fieldMismatches.push(t.id);
      if ((got.status === "closed") !== (t.status === "closed")) fieldMismatches.push(`${t.id} (status)`);
    }
    checks.push({
      project, model: m, actual: a,
      missing: modelIds.filter((id) => !byId.has(id)), extra: actualIds.filter((id) => !modelIds.includes(id)),
      countsMatch: m.total === a.total && m.open === a.open && m.closed === a.closed,
      idsMatch: modelIds.join("\n") === actualIds.join("\n"), fieldMismatches, enough: m.total >= (minThreads[project] ?? 0),
    });
  }
  return { checks, listFailures };
}
