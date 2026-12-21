// Drives one run of the activity: a real stamp, calibration, the planned calendar, the final model check.
import { Executor, type Env, type HandEdit, type Refusal, type Unexpected } from "./activity";
import { assignRoles } from "./calendar";
import { dryEnv } from "./env";
import { Model } from "./model";
import { finalCheck, measureCosts, planCalendar, type ProjectCheck, type ScaleRecord } from "./plan";
import { DEFAULT_PROFILE, type Profile } from "./profile";
import { NAMES } from "./world";

export interface ActivityLog {
  roles: Record<string, string>;
  scale: ScaleRecord;
  threads: { total: number; perProject: Record<string, { open: number; closed: number }> };
  cliCalls: Record<string, number>;
  handEdits: { count: number; byKind: Record<string, number>; list: HandEdit[] };
  expectedRefusals: Refusal[];
  unexpected: Unexpected[];
  expectedFailures: { day: number; args: string[]; code: number; detail: string }[];
  check?: { allMatch: boolean; checks: ProjectCheck[]; listFailures: string[] };
}

// Calibrates, plans the calendar (scaling once if needed), runs it and checks the model.
// `check` is false for the dry environment, which has no vault to compare with.
export async function runActivity(env: Env, seed: number, days: number, profile: Profile, check: boolean, fixedScale?: number): Promise<ActivityLog> {
  const model = new Model();
  const ex = new Executor(env, model, seed, profile);
  for (const p of env.projects) await ex.state(p, 0, env.start); // a real stamp, so status is meaningful
  const cost = await measureCosts(ex, env.projects[0]);
  const { calendar, scale } = planCalendar(env.projects, profile, seed, days, cost, fixedScale);
  const planned = new Set(calendar.flatMap((d) => d.ops.filter((o) => o.type === "create").map((o) => o.project as string)));
  const minThreads = Object.fromEntries([...planned].map((p) => [p, profile.minThreadsPerProject]));
  await ex.runDays(calendar);
  const end = new Date(Date.parse(env.start) + days * 86_400_000 + 20 * 3600_000).toISOString().replace(".000Z", "Z");
  const result = check ? await finalCheck(env, model, end, minThreads) : undefined;
  const byKind: Record<string, number> = {};
  for (const e of ex.handEdits) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  const perProject = Object.fromEntries(env.projects.map((p) => [p, { open: model.counts(p).open, closed: model.counts(p).closed }]));
  return {
    roles: assignRoles(env.projects, profile, seed), scale,
    threads: { total: env.projects.reduce((n, p) => n + model.counts(p).total, 0), perProject },
    cliCalls: ex.cliCalls, handEdits: { count: ex.handEdits.length, byKind, list: ex.handEdits },
    expectedRefusals: ex.refusals, unexpected: ex.unexpected, expectedFailures: ex.expectedFailures,
    ...(result ? { check: { allMatch: result.checks.every((c) => c.countsMatch && c.idsMatch && c.fieldMismatches.length === 0 && c.enough) && result.listFailures.length === 0, ...result } } : {}),
  };
}

// Generates and runs the calendar against the dry environment: no spawns, no world.
export async function runCalendarOnly(seed: number, days: number, profile = DEFAULT_PROFILE, scale?: number): Promise<ActivityLog> {
  return runActivity(dryEnv(NAMES), seed, days, profile, false, scale);
}

