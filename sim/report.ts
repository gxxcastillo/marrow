// Console summary of the two-machine part of a run: scenarios, losses and timing.
import type { ActivityLog } from "./drive";
import type { Timing } from "./timing";

const first = (text: string): string => text.trim().split("\n").slice(0, 2).join(" | ").slice(0, 160);

export function printTwoMachine(act: ActivityLog, timing?: Timing): void {
  const t = act.twoMachine;
  console.log(`machine B projects: ${t.machineBProjects.join(", ") || "none"}; scenario threads kept out of the totals: ${JSON.stringify(t.scenarioThreads)}`);
  for (const s of act.scenarios) {
    console.log(`scenario ${s.scenario} day ${s.day} (${s.project}): ${s.summary}${s.healthy === null ? "" : s.healthy ? " [healthy]" : " [NOT HEALTHY]"}`);
    for (const step of [...s.observed, ...s.recovery].slice(0, 40)) console.log(`    ${step.machine} exit ${step.code} ${step.label}: ${first(step.stdout + step.stderr)}`);
    for (const n of s.notes) console.log(`    note: ${n}`);
  }
  console.log(`reconciled refused syncs: ${t.reconciles.length}${t.reconciles.length ? ` (with conflicts: ${t.reconciles.filter((x) => x.conflicts.length).length})` : ""}`);
  for (const r of t.reconciles) {
    const notes = [...r.events, ...(r.conflicts.length ? [`conflicts kept both sides: ${r.conflicts.map((c) => c.file).join(", ")}`] : [])];
    console.log(`  reconcile day ${r.day} ${r.machine} ${r.project}: ${r.steps.map((s) => `git ${s.args.join(" ")} [${s.code}]`).join("; ")}${notes.length ? ` | ${notes.join(" | ")}` : ""}`);
  }
  const unhealthy = act.scenarios.filter((s) => s.healthy === false);
  const failed = t.reconciles.flatMap((r) => r.failures.map((f) => `day ${r.day} ${r.machine} ${r.project}: ${f}`));
  console.log(`!!! view mismatches: ${t.viewMismatches.length}; view failures: ${t.viewFailures.length}`);
  for (const v of t.viewMismatches.slice(0, 20)) console.log(`  VIEW MISMATCH day ${v.day} ${v.machine} ${v.project}: model ${v.expected}, listed ${v.listed}`);
  for (const v of t.viewFailures.slice(0, 20)) console.log(`  VIEW FAILURE day ${v.day} ${v.machine} ${v.project} (${v.kind}): ${v.detail}`);
  console.log(`!!! reconcile failures: ${failed.length}; content losses: ${t.contentLosses.length}; unhealthy scenarios: ${unhealthy.length}`);
  for (const f of failed) console.log(`  RECONCILE FAILURE ${f}`);
  for (const l of t.contentLosses) console.log(`  CONTENT LOST on ${l.machine}: ${l.project} ${l.file} (${l.side} side, day ${l.day}, seed ${l.seed}): ${l.line.slice(0, 100)}`);
  for (const s of unhealthy) console.log(`  UNHEALTHY scenario ${s.scenario} day ${s.day} (${s.project}): ${s.summary}`);
  console.log(`!!! every model thread on both machines after the final syncs: ${t.everyThreadOnBoth}; lost: ${t.losses.length}`);
  for (const l of t.losses) console.log(`  LOST on ${l.machine}: ${l.project} ${l.id} (created day ${l.createdDay} on ${l.createdOn}, seed ${l.seed})`);
  for (const c of t.checkB?.checks ?? []) console.log(`check B ${c.countsMatch && c.idsMatch && c.fieldMismatches.length === 0 ? "ok  " : "MISS"} ${c.project}: model ${JSON.stringify(c.model)} vs list ${JSON.stringify(c.actual)}${c.missing.length ? `, ${c.missing.length} missing` : ""}${c.extra.length ? `, ${c.extra.length} extra` : ""}`);
  for (const [bucket, cmds] of Object.entries(timing ?? {})) console.log(`timing ${bucket}: ${Object.entries(cmds).map(([k, v]) => `${k} ${v.medianMs}ms x${v.n}`).join(", ")}`);
}

// The end-of-day invariant checks: one line per check, then each break with its day.
export function printInvariants(act: ActivityLog): void {
  const breaks = act.daily.flatMap((d) => d.breaks);
  const by = new Map<string, number>();
  for (const b of breaks) by.set(b.invariant, (by.get(b.invariant) ?? 0) + 1);
  console.log(`!!! invariant breaks: ${breaks.length}${breaks.length ? ` ${JSON.stringify(Object.fromEntries(by))}` : ""}; days checked ${act.daily.length}, checks ${Math.round(act.daily.reduce((n, d) => n + d.ms, 0))} ms`);
  const seen = new Set<string>();
  for (const b of breaks) {
    const k = `${b.invariant}|${b.machine}|${b.project}|${b.detail}`;
    if (seen.has(k)) continue;
    seen.add(k);
    console.log(`  BREAK first on day ${b.day}${b.machine ? ` ${b.machine}` : ""} ${b.invariant}${b.project ? ` ${b.project}` : ""}: ${b.detail.slice(0, 160)}${b.known ? ` [${b.known}]` : ""}`);
  }
}
