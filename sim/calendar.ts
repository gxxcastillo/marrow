// The calendar: which operations happen on which day. It is data only. Targets (which thread to
// close, which parent to pick) are chosen when an operation runs, against the ground-truth model.
import type { MachineName } from "./cli";
import type { Profile, Role } from "./profile";
import { Rng } from "./rng";

export type OpType =
  | "create" | "close" | "reparent" | "rename" | "blocker" // thread commands
  | "bodyEdit" | "plan" | "state" // hand edits
  | "sync" | "status" | "doctor" | "refresh"
  | "scenario"; // a collision or fault scenario (scenarios.ts)

export interface CalOp {
  type: OpType;
  project?: string; // absent for status, doctor and refresh
  offsetSec: number; // seconds after the day's 09:00 start
  machine?: MachineName; // absent means machine A
  scenario?: string; // for type "scenario"
}
export interface CalDay {
  day: number; // 0-based
  weekday: number; // UTC, Sunday is 0
  ops: CalOp[];
}

export const SESSION_GAP_SEC = 3 * 3600;
export const OP_GAP_SEC = 7;

// START (2026-01-05) is a Monday.
const START_WEEKDAY = 1;
export const weekdayOf = (day: number): number => (START_WEEKDAY + day) % 7;

function isActive(role: Role, day: number, working: boolean, phase: number, rng: Rng): boolean {
  if (!working) return false;
  if (role.dormantAfterDay !== undefined && day >= role.dormantAfterDay) return false;
  if (role.burstDays !== undefined) return (day + phase) % (role.burstDays + (role.gapDays ?? 0)) < role.burstDays;
  return rng.next() < (role.activeProbability ?? 1);
}

// n with mean `mean`: the mean times a uniform factor in [0.5, 1.5), rounded to an integer.
export const around = (mean: number, rng: Rng): number => Math.round(mean * (0.5 + rng.next()));
export const bernoulli = (p: number, rng: Rng): boolean => rng.next() < p;

export function assignRoles(names: string[], profile: Profile, seed: number): Record<string, string> {
  const roles = new Rng(seed ^ 0x701e5).shuffle(profile.projectRoles);
  return Object.fromEntries(names.map((n, i) => [n, roles[i % roles.length]]));
}

export function generateCalendar(names: string[], profile: Profile, seed: number, days: number): CalDay[] {
  const rng = new Rng(seed ^ 0xca1e);
  const roles = assignRoles(names, profile, seed);
  const phase = Object.fromEntries(names.map((n) => [n, rng.int(10)]));
  const calendar: CalDay[] = [];
  const activeDays = new Map<string, number[]>();
  for (let day = 0; day < days; day++) {
    const weekday = weekdayOf(day);
    const working = profile.workingWeekdays.includes(weekday);
    const ops: CalOp[] = [];
    let offset = 0;
    const push = (type: OpType, project?: string) => { ops.push({ type, project, offsetSec: offset }); offset += OP_GAP_SEC; };
    for (const name of rng.shuffle(names)) {
      const role = profile.roles[roles[name]];
      if (!isActive(role, day, working, phase[name], rng)) continue;
      activeDays.set(name, [...(activeDays.get(name) ?? []), day]);
      const creates = Math.max(1, around(role.createsPerActiveDay, rng));
      for (let s = 0; s < profile.sessionsPerActiveDay; s++) {
        offset = Math.max(offset, s * SESSION_GAP_SEC);
        const share = Math.floor(creates / profile.sessionsPerActiveDay) + (s < creates % profile.sessionsPerActiveDay ? 1 : 0);
        for (let i = 0; i < share; i++) {
          push("create", name);
          if (bernoulli(profile.closeRate, rng)) push("close", name);
          if (bernoulli(profile.reparentPerCreate, rng)) push("reparent", name);
          if (bernoulli(profile.renamePerCreate, rng)) push("rename", name);
          if (bernoulli(profile.blockerChangePerCreate, rng)) push("blocker", name);
          if (bernoulli(profile.bodyEditPerCreate, rng)) push("bodyEdit", name);
        }
        if (s === profile.sessionsPerActiveDay - 1) push("state", name);
        push("sync", name);
      }
    }
    offset = Math.max(offset, 8 * 3600);
    push("status");
    if (day % profile.doctorEveryDays === profile.doctorEveryDays - 1) push("doctor");
    if (day % profile.refreshEveryDays === 3 % profile.refreshEveryDays) push("refresh");
    calendar.push({ day, weekday, ops });
  }
  // Plan files: per project and calendar week, one or two on that week's active days.
  for (const [name, list] of activeDays) {
    for (let week = 0; week * 7 < days; week++) {
      const inWeek = list.filter((d) => Math.floor(d / 7) === week);
      if (inWeek.length === 0) continue;
      const [lo, hi] = profile.plansPerWeek;
      const n = Math.min(inWeek.length, lo + rng.int(hi - lo + 1));
      for (const day of rng.shuffle(inWeek).slice(0, n)) {
        const ops = calendar[day].ops;
        const at = ops.findIndex((o) => o.type === "state" && o.project === name);
        ops.splice(at, 0, { type: "plan", project: name, offsetSec: ops[at].offsetSec });
      }
    }
  }
  return calendar;
}

export function countOps(calendar: CalDay[]): Record<OpType, number> {
  const out = {} as Record<OpType, number>;
  for (const d of calendar) for (const o of d.ops) out[o.type] = (out[o.type] ?? 0) + 1;
  return out;
}
