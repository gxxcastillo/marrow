// Machine B's calendar and the scenario schedule, merged into the calendar machine A already has.
// Machine A's calendar and random stream are untouched: B draws from its own stream.
import { around, bernoulli, OP_GAP_SEC, weekdayOf, type CalDay, type CalOp, type OpType } from "./calendar";
import type { Profile } from "./profile";
import { Rng } from "./rng";

export const SCENARIOS = ["collision", "readonly", "duplicate-note", "corrupt-index", "stale-stamp", "divergent"] as const;
export type ScenarioName = (typeof SCENARIOS)[number];
export const SCENARIO_OFFSET_SEC = 10 * 3600; // after A's sessions, B's session and A's status

const sortOps = (ops: CalOp[]): CalOp[] =>
  ops.map((o, i) => [o, i] as const).sort((a, b) => a[0].offsetSec - b[0].offsetSec || a[1] - b[1]).map(([o]) => o);

// Adds machine B's sessions to a machine A calendar.
export function addMachineB(calendar: CalDay[], names: string[], profile: Profile, seed: number): CalDay[] {
  const b = profile.machineB;
  const rng = new Rng(seed ^ 0xb0b5);
  const subset = rng.shuffle(names).slice(0, Math.min(names.length, b.projectsMin + rng.int(b.projectsMax - b.projectsMin + 1)));
  let working = 0;
  let bDays = 0;
  return calendar.map((d) => {
    if (!profile.workingWeekdays.includes(d.weekday) || ++working % b.everyNthWorkingDay !== 0) return d;
    const ops: CalOp[] = [];
    let offset = b.sessionOffsetSec;
    const push = (type: OpType, project?: string) => { ops.push({ type, project, offsetSec: offset, machine: "B" }); offset += OP_GAP_SEC; };
    if (bDays++ === 0) push("refresh");
    const today = rng.shuffle(subset).filter(() => bernoulli(b.projectProbability, rng));
    if (today.length === 0) today.push(subset[0]);
    for (const name of today) {
      for (let i = 0, n = Math.max(1, around(b.createsPerSession, rng)); i < n; i++) {
        push("create", name);
        if (bernoulli(profile.closeRate, rng)) push("close", name);
        if (bernoulli(profile.reparentPerCreate, rng)) push("reparent", name);
        if (bernoulli(profile.renamePerCreate, rng)) push("rename", name);
        if (bernoulli(profile.blockerChangePerCreate, rng)) push("blocker", name);
        if (bernoulli(profile.bodyEditPerCreate, rng)) push("bodyEdit", name);
      }
      push("state", name);
      push("sync", name);
    }
    push("status");
    if (bDays % b.doctorEveryBDays === 0) push("doctor");
    return { ...d, ops: sortOps([...d.ops, ...ops]) };
  });
}

// One working day per scenario, chosen by seed. With fewer eligible days than scenarios, days repeat.
// `override` pins scenarios to days (used by short runs).
export function scenarioDays(days: number, workingWeekdays: number[], seed: number, override: Partial<Record<ScenarioName, number>> = {}): Record<ScenarioName, number> {
  const all = Array.from({ length: days }, (_, d) => d).filter((d) => workingWeekdays.includes(weekdayOf(d)));
  const late = all.filter((d) => d >= Math.min(3, days - 1));
  const pool = new Rng(seed ^ 0x5ce2).shuffle(late.length > 0 ? late : all.length > 0 ? all : [0]);
  const out = {} as Record<ScenarioName, number>;
  SCENARIOS.forEach((s, i) => { out[s] = override[s] ?? pool[i % pool.length]; });
  return out;
}

export function addScenarios(calendar: CalDay[], scenarios: Partial<Record<ScenarioName, number>>): CalDay[] {
  const perDay = new Map<number, number>();
  const added = new Map<number, CalOp[]>();
  for (const s of SCENARIOS) {
    const day = scenarios[s];
    if (day === undefined || day < 0 || day >= calendar.length) continue;
    const k = perDay.get(day) ?? 0;
    perDay.set(day, k + 1);
    added.set(day, [...(added.get(day) ?? []), { type: "scenario", scenario: s, offsetSec: SCENARIO_OFFSET_SEC + k * 1800 }]);
  }
  return calendar.map((d) => (added.has(d.day) ? { ...d, ops: [...d.ops, ...added.get(d.day)!] } : d));
}
