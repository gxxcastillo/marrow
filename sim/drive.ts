// Drives one run of the activity: a real stamp, calibration, the planned calendar, the final model check.
import { Executor, type Env, type HandEdit, type Refusal, type Unexpected } from "./activity";
import type { ViewFailure, ViewMismatch } from "./view";
import { assignRoles, type CalDay } from "./calendar";
import { addMachineB, addScenarios, scenarioDays, type ScenarioName } from "./calendar-b";
import type { MachineName } from "./cli";
import { dryEnv } from "./env";
import { Fleet } from "./fleet";
import { dailyChecks, type DayRecord } from "./invariants";
import { Model } from "./model";
import type { ContentLoss } from "./conflict";
import type { Reconcile } from "./reconcile";
import { finalCheck, measureCosts, planCalendar, type ProjectCheck, type ScaleRecord } from "./plan";
import { DEFAULT_PROFILE, type Profile } from "./profile";
import { runScenario } from "./scenarios";
import type { ScenarioResult } from "./scenario-ctx";
import { Tracker, observe } from "./tracker";
import { NAMES } from "./world";

export interface Loss { machine: MachineName; project: string; id: string; createdDay: number; createdOn: MachineName; seed: number }
export interface ContentLost extends ContentLoss { machine: MachineName; project: string; day: number; seed: number }
export interface TwoMachine {
  machineBProjects: string[];
  checkB?: { allMatch: boolean; checks: ProjectCheck[]; listFailures: string[] };
  losses: Loss[]; // model threads a machine does not list after the final syncs
  viewMismatches: ViewMismatch[];
  viewFailures: ViewFailure[]; // listings that failed or showed nothing for a project the model says has threads
  contentLosses: ContentLost[]; // lines of a conflicted file, from either side, missing after the next sync
  reconciles: Reconcile[]; // refused syncs settled by following the printed git steps
  everyThreadOnBoth: boolean | null; // null: not checked (dry environment)
  scenarioThreads: Record<string, { open: number; closed: number }>; // threads the scenarios made, kept out of `threads`
}
export interface ActivityLog {
  roles: Record<string, string>;
  scale: ScaleRecord;
  threads: { total: number; perProject: Record<string, { open: number; closed: number }> };
  cliCalls: Record<string, number>;
  handEdits: { count: number; byKind: Record<string, number>; list: HandEdit[] };
  expectedRefusals: Refusal[];
  unexpected: Unexpected[];
  expectedFailures: { day: number; machine: MachineName; args: string[]; code: number; detail: string }[];
  check?: { allMatch: boolean; checks: ProjectCheck[]; listFailures: string[] };
  twoMachine: TwoMachine;
  scenarios: ScenarioResult[];
  daily: DayRecord[]; // the end-of-day invariant checks, one record per simulated day (empty without a real world)
}

export interface ScenarioOptions { enabled: boolean; days?: Partial<Record<ScenarioName, number>> }

const allMatch = (r: { checks: ProjectCheck[]; listFailures: string[] }): boolean =>
  r.checks.every((c) => c.countsMatch && c.idsMatch && c.fieldMismatches.length === 0 && c.enough) && r.listFailures.length === 0;

// Calibrates, plans the calendar (scaling once if needed), runs it and checks the model.
// `check` is false for the dry environment, which has no vault to compare with.
export async function runActivity(env0: Env, seed: number, days: number, profile: Profile, check: boolean, fixedScale?: number, scn: ScenarioOptions = { enabled: true }): Promise<ActivityLog> {
  const tracker = new Tracker();
  const checks = !env0.dry && env0.fx !== undefined;
  const env = checks ? observe(env0, tracker) : env0;
  const model = new Model();
  const fleet = new Fleet();
  const exs: Record<MachineName, Executor> = {
    A: new Executor(env, model, seed, profile, { machine: "A", fleet }),
    B: new Executor(env, model, seed, profile, { machine: "B", fleet }),
  };
  const ex = exs.A;
  for (const p of env.projects) await ex.state(p, 0, env.start); // a real stamp, so status is meaningful
  const cost = await measureCosts(ex, env.projects[0]);
  const schedule = scenarioDays(days, profile.workingWeekdays, seed, scn.days);
  const extend = (c: CalDay[], prof: Profile): CalDay[] => addScenarios(addMachineB(c, env.projects, prof, seed), scn.enabled ? schedule : {});
  const { calendar, scale } = planCalendar(env.projects, profile, seed, days, cost, fixedScale, extend);
  const planned = new Set(calendar.flatMap((d) => d.ops.filter((o) => o.type === "create").map((o) => o.project as string)));
  const minThreads = Object.fromEntries([...planned].map((p) => [p, profile.minThreadsPerProject]));
  const scenarios: ScenarioResult[] = [];
  const touchedByB = new Set(calendar.flatMap((d) => d.ops.filter((o) => o.machine === "B" && o.project).map((o) => o.project as string)));
  const daily: DayRecord[] = [];
  for (const d of calendar) {
    for (const op of d.ops) {
      if (op.type !== "scenario") { await exs[op.machine ?? "A"].exec(op, d.day); continue; }
      if (env.fx) { scenarios.push(await runScenario(op.scenario as ScenarioName, d.day, op.offsetSec, seed, env, model, fleet, exs)); tracker.scenario(scenarios[scenarios.length - 1].project); }
    }
    const machines: MachineName[] = ["A", "B"]; // B is attached at setup, so it is checked every day
    if (checks) daily.push(await dailyChecks({ env, model, fleet, tracker, day: d.day, machines, scenarios, reconciles: [...exs.A.reconciles, ...exs.B.reconciles] }));
  }
  // The last syncs: A pushes, B pulls and pushes, A pulls. After them every checkout should list every thread.
  const end = new Date(Date.parse(env.start) + days * 86_400_000 + 20 * 3600_000).toISOString().replace(".000Z", "Z");
  for (const m of ["A", "B", "A"] as MachineName[]) for (const p of env.projects) await exs[m].syncProject(p, days, end, "final-sync", { fresh: false });
  const result = check ? await finalCheck(env, model, end, minThreads) : undefined;
  const resultB = check ? await finalCheck(env, model, end, {}, "check-B", "B") : undefined;
  const losses: Loss[] = [];
  for (const [machine, r] of [["A", result], ["B", resultB]] as const) {
    for (const c of r?.checks ?? []) for (const id of c.missing) {
      const t = model.threads(c.project).find((x) => x.id === id);
      losses.push({ machine, project: c.project, id, createdDay: t?.createdDay ?? -1, createdOn: t?.createdOn ?? "A", seed });
    }
  }
  const byKind: Record<string, number> = {};
  for (const m of ["A", "B"] as MachineName[]) for (const e of exs[m].handEdits) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  const perProject = Object.fromEntries(env.projects.map((p) => [p, { open: model.counts(p).open, closed: model.counts(p).closed }]));
  const extra = Object.fromEntries(env.projects.map((p) => [p, { open: model.countsAll(p).open - model.counts(p).open, closed: model.countsAll(p).closed - model.counts(p).closed }]));
  const both = [exs.A, exs.B];
  const contentLosses = both.flatMap((e) => e.reconciles.flatMap((r) => r.lost.map((l) => ({ ...l, machine: r.machine, project: r.project, day: r.day, seed }))));
  const sum = (f: (e: Executor) => Record<string, number>) => both.reduce<Record<string, number>>((m, e) => { for (const [k, v] of Object.entries(f(e))) m[k] = (m[k] ?? 0) + v; return m; }, {});
  return {
    roles: assignRoles(env.projects, profile, seed), scale,
    threads: { total: env.projects.reduce((n, p) => n + model.counts(p).total, 0), perProject },
    cliCalls: sum((e) => e.cliCalls), handEdits: { count: both.reduce((n, e) => n + e.handEdits.length, 0), byKind, list: both.flatMap((e) => e.handEdits) },
    expectedRefusals: both.flatMap((e) => e.refusals), unexpected: both.flatMap((e) => e.unexpected), expectedFailures: both.flatMap((e) => e.expectedFailures),
    ...(result ? { check: { allMatch: allMatch(result), ...result } } : {}),
    twoMachine: {
      machineBProjects: [...touchedByB].sort(),
      ...(resultB ? { checkB: { allMatch: allMatch(resultB), ...resultB } } : {}),
      losses, viewMismatches: both.flatMap((e) => e.viewMismatches), viewFailures: both.flatMap((e) => e.viewFailures),
      reconciles: both.flatMap((e) => e.reconciles),
      contentLosses,
      everyThreadOnBoth: result && resultB ? losses.length === 0 && contentLosses.length === 0 && [...result.checks, ...resultB.checks].every((c) => c.idsMatch) : null,
      scenarioThreads: extra,
    },
    scenarios, daily,
  };
}

// Generates and runs the calendar against the dry environment: no spawns, no world.
export async function runCalendarOnly(seed: number, days: number, profile = DEFAULT_PROFILE, scale?: number): Promise<ActivityLog> {
  return runActivity(dryEnv(NAMES), seed, days, profile, false, scale, { enabled: false });
}
