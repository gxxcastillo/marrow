// Per-command wall time of the activity, grouped by simulated day, so a slowdown as the vault
// grows shows up. Wall times vary between runs, so none of this is compared for determinism.
import { commandKey, type OpRecord } from "./cli";

export interface TimingStat { n: number; medianMs: number; maxMs: number }
export type Timing = Record<string, Record<string, TimingStat>>; // bucket -> command -> stat

export const BUCKETS = [5, 10, 20, 30] as const;
export const bucketOf = (day: number): string => {
  const hi = BUCKETS.find((b) => day < b) ?? BUCKETS[BUCKETS.length - 1];
  const lo = BUCKETS[BUCKETS.indexOf(hi) - 1] ?? 0;
  return `days ${lo + 1}-${hi}`;
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

// Only the activity phase counts here; scenario commands go under "scenarios".
export function timingByDay(ops: OpRecord[], start: string): Timing {
  const groups = new Map<string, Map<string, number[]>>();
  for (const o of ops) {
    const group = o.phase === "activity" ? bucketOf(Math.floor((Date.parse(o.now) - Date.parse(start)) / 86_400_000)) : o.phase.startsWith("scenario:") ? "scenarios" : undefined;
    if (!group) continue;
    const byCommand = groups.get(group) ?? new Map<string, number[]>();
    const key = commandKey(o.args);
    byCommand.set(key, [...(byCommand.get(key) ?? []), o.ms]);
    groups.set(group, byCommand);
  }
  const out: Timing = {};
  for (const [g, byCommand] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    out[g] = {};
    for (const [key, ms] of [...byCommand].sort((a, b) => a[0].localeCompare(b[0]))) out[g][key] = { n: ms.length, medianMs: Math.round(median(ms)), maxMs: Math.round(Math.max(...ms)) };
  }
  return out;
}
