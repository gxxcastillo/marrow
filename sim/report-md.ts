// Writes the Markdown report from one or more run logs.
import { commandRows, growth, isHarness, lifecycle, monthCost, type ProjectCost } from "./analysis";
import { classifyBreak, EARLIER, evidence, findings, META, exercised, missingFrom } from "./findings";
import { INVARIANTS, type Break, type InvariantName } from "./invariants";
import type { SimLog } from "./run";
import { START } from "./world";

const numeric = (rows: (string | number)[][], i: number): boolean => i > 0 && rows.every((r) => /^[\d.\s/()-]*$/.test(String(r[i])));
const table = (head: string[], rows: (string | number)[][]): string =>
  [`| ${head.join(" | ")} |`, `| ${head.map((_, i) => (numeric(rows, i) ? "---:" : "---")).join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const fence = (text: string): string => "```\n" + text + "\n```";
const f1 = (n: number): string => n.toFixed(1);
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;
export function ranges(days: number[]): string {
  const s = [...new Set(days)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < s.length; ) { let j = i; while (s[j + 1] === s[j] + 1) j++; out.push(j > i ? `${s[i]}-${s[j]}` : `${s[i]}`); i = j + 1; }
  return out.join(", ");
}

interface Tagged extends Break { seed: number }
const breaksOf = (logs: SimLog[]): Tagged[] => logs.flatMap((l) => (l.activity?.daily ?? []).flatMap((d) => d.breaks.map((b) => ({ ...b, seed: l.seed }))));

function invariantSection(logs: SimLog[]): string {
  const all = breaksOf(logs);
  const lines = INVARIANTS.map((inv: InvariantName) => {
    const mine = all.filter((b) => b.invariant === inv).sort((a, b) => a.seed - b.seed || a.day - b.day);
    const days = logs.flatMap((l) => l.activity?.daily ?? []);
    const runs = days.reduce((n, d) => n + d.runs[inv], 0);
    const skips = days.reduce((n, d) => n + d.skips.filter((s) => s.invariant === inv).length, 0);
    const share = `${runs} compared, ${skips} skipped of ${runs + skips}${runs + skips ? ` (${Math.round((100 * skips) / (runs + skips))}% skipped)` : ""}`;
    if (runs === 0 && mine.length === 0) return `- ${inv}: NOT CHECKED. ${share}, 0 breaks.`;
    if (mine.length === 0) return `- ${inv}: PASS. ${share}, 0 breaks.`;
    const first = mine[0];
    const causes = [...new Set(mine.map((b) => classifyBreak(b)))].map((k) => (k ? META[k].title : "no known cause"));
    const unknown = mine.filter((b) => !classifyBreak(b)).length;
    return `- ${inv}: ${mine.every((b) => b.known) ? "KNOWN" : "FAIL"}. ${share}, ${mine.length} breaks (${unknown} with no known cause). First: seed ${first.seed} day ${first.day}. Cause: ${causes.join("; ")}.`;
  });
  const groups = new Map<string, { b: Tagged; days: number[] }>();
  for (const b of all) {
    const k = [b.seed, b.invariant, b.machine, b.project, b.detail].join("|");
    const g = groups.get(k) ?? { b, days: [] };
    g.days.push(b.day);
    groups.set(k, g);
  }
  const rows = [...groups.values()].map(({ b, days }) => `- seed ${b.seed}, ${b.invariant}${b.machine ? `, machine ${b.machine}` : ""}${b.project ? `, ${b.project}` : ""}, ${days.length > 1 ? "days" : "day"} ${ranges(days)}: ${b.detail}${classifyBreak(b) ? ` (${META[classifyBreak(b) as string].title})` : ""}`);
  const skipped = new Map<string, number>();
  for (const l of logs) for (const d of l.activity?.daily ?? []) for (const s of d.skips) skipped.set(`${s.invariant}: ${s.reason}`, (skipped.get(`${s.invariant}: ${s.reason}`) ?? 0) + 1);
  return [
    "## Invariants", "",
    "Checked at the end of every simulated day, on machines A and B every day. `sync-conflict` counts refused syncs that were reconciled that day. A fault day is skipped for `doctor` when the scenario did not recover.", "",
    ...lines, "",
    rows.length ? `### Breaks (${rows.length} distinct, grouped by seed, check, machine, project and text)\n\n${rows.join("\n")}` : "### Breaks\n\nNone.", "",
    skipped.size ? `### Skipped comparisons\n\n${[...skipped].sort().map(([k, n]) => `- ${k} (${n})`).join("\n")}` : "",
  ].join("\n");
}

function scenarioSection(logs: SimLog[]): string {
  const rows = logs.flatMap((l) => (l.activity?.scenarios ?? []).map((s) => [l.seed, s.scenario, s.day, s.project, s.healthy === null ? "n/a" : s.healthy ? "healthy" : "NOT HEALTHY", s.summary.replace(/\|/g, "/")]));
  const c = logs.flatMap((l) => (l.activity?.scenarios ?? []).filter((s) => s.scenario === "collision").map((s) => `- seed ${l.seed}: prefix ${s.checks.prefix}, ${s.checks.attempts} creates on B to reach it, collided ${s.checks.collided}, threads lost ${(s.checks.lost as string[] | undefined)?.length ?? "?"}, duplicated ${(s.checks.duplicated as string[] | undefined)?.length ?? "?"}, \`sync\` refused ${s.checks.syncRefused}.`));
  return ["## Collision and fault results", "", table(["seed", "scenario", "day", "project", "result", "summary"], rows), "", "Collision:", ...c].join("\n");
}

const costTable = (c: ProjectCost[]): string =>
  table(["project", "threads", "thread calls", "syncs", "shared calls (share)", "calls", "wall s", "hand edits"], c.map((p) => [p.project, p.threads, p.threadCalls, p.syncs, f1(p.sharedCalls), f1(p.calls), f1(p.wallSec), p.handEdits]));

function costSection(logs: SimLog[]): string {
  const parts = logs.filter((l) => l.activity).map((l) => {
    const act = l.activity!;
    const c = monthCost(l.ops, act, Object.keys(act.threads.perProject));
    const avg = (f: (p: ProjectCost) => number) => c.reduce((n, p) => n + f(p), 0) / c.length;
    const t = avg((p) => p.threads);
    const bare = l.ops.filter((o) => o.phase === "activity" && !isHarness(o) && o.args[0] === "thread" && !o.args.includes("--project")).length;
    return { bare, seed: l.seed, days: l.days, c, calls: avg((p) => p.calls), wall: avg((p) => p.wallSec), threads: t, text: `Seed ${l.seed}, ${l.days} days: a project created ${f1(t)} threads on average (${Math.min(...c.map((p) => p.threads))}-${Math.max(...c.map((p) => p.threads))}). Its thread bookkeeping took ${f1(avg((p) => p.threadCalls))} \`thread\` calls, ${f1(avg((p) => p.syncs))} \`sync\` calls and ${f1(avg((p) => p.sharedCalls))} calls from its share of \`status\`, \`doctor\` and \`refresh\`: ${f1(avg((p) => p.calls))} calls and ${f1(avg((p) => p.wallSec))} s of wall time (${f1(avg((p) => p.calls) / t)} calls and ${f1(avg((p) => p.wallSec) / t)} s per thread), plus ${f1(avg((p) => p.handEdits))} hand edits to \`current-state.md\`, plans and thread bodies.` };
  });
  return ["## What a month costs per project", "",
    "Counts calendar operations only: `thread` commands with `--project`, `sync <project>` and an equal share of fleet-wide `status`, `doctor` and `refresh`. Both machines are included. The sim's own listings after a sync and the daily invariant checks are left out.", "",
    ...parts.flatMap((p) => [`- ${p.text}`]),
    `- \`thread\` calls without \`--project\`: ${parts.map((p) => `seed ${p.seed} ${p.bare}`).join(", ")}${parts.every((p) => p.bare === 0) ? " (every calendar thread call names its project)" : " (these count in the fleet-wide share)"}.`,
    ...(parts.length > 1 ? [`- Across ${parts.length} seeds: ${f1(parts.reduce((n, p) => n + p.calls, 0) / parts.length)} calls and ${f1(parts.reduce((n, p) => n + p.wall, 0) / parts.length)} s of wall time per project (${f1(parts.reduce((n, p) => n + p.threads, 0) / parts.length)} threads each).`] : []), "", ...parts.flatMap((p) => [`Seed ${p.seed}:`, "", costTable(p.c), ""])].join("\n");
}

function timingSection(l: SimLog): string {
  const act = l.activity;
  if (!act) return "";
  const rows = (phase: "activity" | "invariant") => commandRows(l.ops, phase).map((r) => [r.cmd, r.n, r.medianMs, r.p95Ms, r.maxMs]);
  const g = growth(l.ops, act, START, l.days);
  const head = ["command", "n", "median ms", "p95 ms", "max ms"];
  const life = lifecycle(l.ops, act);
  return [`### Seed ${l.seed}`, "", "Calendar commands (`activity` phase):", "", table(head, rows("activity")), "",
    "Daily invariant checks (`invariant` phase):", "", table(head, rows("invariant")), "",
    "Median ms (calls) by window. Windows end at days 5, 10, 20 and 30; day numbers start at 1. The final syncs after the last day are in the totals above and in no window.", "",
    table(["command", ...g.windows.map((w) => w.label)], [
      ["threads at the end (open / closed)", ...g.windows.map((w) => `${w.open} / ${w.closed}`)],
      ...g.commands.map((c) => [c, ...g.windows.map((w) => (w.cells[c] ? `${w.cells[c].medianMs} (${w.cells[c].n})` : "-"))]),
    ]), "",
    `Thread lifecycle: ${life.threads} threads, ${f1(life.callsPerThread)} CLI calls and ${f1(life.handEditsPerThread)} hand edits per thread (${Object.entries(life.handEditsByKind).map(([k, n]) => `${k} ${n}`).join(", ")}). Calls by command: ${Object.entries(life.byCommand).sort().map(([k, n]) => `${k} ${n}`).join(", ")}.`, ""].join("\n");
}

function fixedSection(logs: SimLog[]): string {
  const fs = findings(logs);
  const times = (key: string): number => fs.find((f) => f.key === key)?.hits.reduce((n, h) => n + h.count, 0) ?? 0;
  const seen = logs.flatMap(evidence);
  const failing = logs.flatMap((l) => (l.activity?.scenarios ?? []).flatMap((s) => {
    const missing = missingFrom(s);
    return missing?.length ? [`Seed ${l.seed}, day ${s.day}, ${s.scenario}: still failing; missing ${missing.join(", ")}.`, ""] : [];
  }));
  const count = (key: string) => times(key) || (logs.some((l) => exercised(l, key)) ? 0 : "not exercised");
  return ["## Earlier problems", "",
    table(["problem", "times seen"], EARLIER.map((key) => [META[key].title, count(key)])), "",
    ...failing,
    "### What marrow printed where a problem used to be", "",
    ...(seen.length ? seen.flatMap((e) => [`Seed ${e.seed}, day ${e.day}, ${e.shows}:`, "", fence(e.text), ""])
      : [failing.length ? "Nothing: no scenario passed every condition." : "Nothing: no run reached a divergent edit or a shared prefix.", ""])].join("\n");
}

function findingsSection(logs: SimLog[]): string {
  const fs = findings(logs);
  if (fs.length === 0) return "## Findings\n\nNone.";
  return ["## Findings", "", `${plural(fs.length, "distinct problem")}.`, "", ...fs.flatMap((f, i) => [
    `### ${i + 1}. ${f.title}`, "", `- Command: ${f.command}`,
    `- Seen: ${f.hits.map((h) => `seed ${h.seed}, ${h.days.length > 1 ? "days" : "day"} ${ranges(h.days)} (${plural(h.count, "time")})`).join("; ")}`,
    `- Why it is a problem: ${f.why}`, "- Observed:", "", fence(f.hits.flatMap((h) => h.samples.map((x) => (f.hits.length > 1 ? `seed ${h.seed}: ` : "") + x)).join("\n\n")), ""])].join("\n");
}

export function renderReport(logs: SimLog[]): string {
  const sorted = [...logs].sort((a, b) => a.seed - b.seed);
  const run = sorted.map((l) => {
    const a = l.activity;
    return [l.seed, l.days, l.ops.length, f1(l.wallMs / 1000), a?.unexpected.length ?? "-", a?.twoMachine.losses.length ?? "-", (a?.twoMachine.viewMismatches.length ?? 0) + (a?.twoMachine.viewFailures.length ?? 0), (a?.daily ?? []).reduce((n, d) => n + d.ms, 0) / 1000 | 0];
  });
  return [
    `# Simulation report: seed${sorted.length > 1 ? "s" : ""} ${sorted.map((l) => l.seed).join(", ")}`, "",
    `Simulated days start on ${START.slice(0, 10)}. Breaks and findings give calendar day indexes (day 0 is the first day).`, "",
    table(["seed", "days", "ops", "wall s", "unexpected exits", "threads lost", "view problems", "daily checks s"], run), "",
    invariantSection(sorted), "", scenarioSection(sorted), "", costSection(sorted),
    "## Command timing and growth", "", ...sorted.map(timingSection), fixedSection(sorted), findingsSection(sorted), ""].join("\n");
}
