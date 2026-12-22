// The checks run after every simulated day, against the ground-truth model. They only read:
// `doctor`, `status`, `thread list --ready` and `git remote -v` in the vault. Calls go through
// Env.run, so the guard sees each one, in the phase "invariant".
import type { Env } from "./activity";
import type { MachineName } from "./cli";
import type { Fleet } from "./fleet";
import { diffIds, judgeDoctor, listedIds, parseStatus, prefixWarns, statusIssues } from "./judge";
import type { Model } from "./model";
import { readySet } from "./ready";
import type { Reconcile } from "./reconcile";
import type { ScenarioResult } from "./scenario-ctx";
import type { Tracker } from "./tracker";

export const INVARIANTS = ["doctor", "ready", "status", "sync-conflict", "vault-private"] as const;
export type InvariantName = (typeof INVARIANTS)[number];
// A break with a known cause is reported and does not fail the run.
export const MANUAL_CONFLICT = "manual conflict: `sync` refused, both sides were kept; failures and lost lines are counted apart";

export interface Break { invariant: InvariantName; day: number; machine?: MachineName; project?: string; detail: string; known?: string }
export interface Skip { invariant: InvariantName; day: number; machine?: MachineName; project?: string; reason: string }
// Facts the checks noticed that no invariant covers, kept for the report.
export interface Observation { kind: "dirty-after-refresh" | "refused-sync"; day: number; machine: MachineName; project: string; detail: string }
export interface DayRecord {
  day: number;
  threads: Record<string, { open: number; closed: number }>; // busy-month threads per project at the end of the day
  runs: Record<InvariantName, number>; // comparisons made
  breaks: Break[];
  skips: Skip[];
  observed: Observation[];
  ms: number; // wall time of this day's checks
}

export interface DayContext {
  env: Env; model: Model; fleet: Fleet; tracker: Tracker;
  day: number; machines: MachineName[]; scenarios: ScenarioResult[]; reconciles: Reconcile[];
}

const clip = (xs: string[], n = 4): string => (xs.length > n ? `${xs.slice(0, n).join(", ")} and ${xs.length - n} more` : xs.join(", "));
const other = (m: MachineName): MachineName => (m === "A" ? "B" : "A");
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\/|^[^/\s]+@[^/\s]+:/i;
const first = (r: { stdout: string; stderr: string }): string => (r.stderr || r.stdout).trim().split("\n")[0] ?? "";

export async function dailyChecks(c: DayContext): Promise<DayRecord> {
  const started = performance.now();
  const rec: DayRecord = {
    day: c.day, breaks: [], skips: [], observed: [], ms: 0,
    threads: Object.fromEntries(c.env.projects.map((p) => [p, { open: c.model.counts(p).open, closed: c.model.counts(p).closed }])),
    runs: { doctor: 0, ready: 0, status: 0, "sync-conflict": 0, "vault-private": 0 },
  };
  const now = new Date(Date.parse(c.env.start) + c.day * 86_400_000 + 22 * 3600_000).toISOString().replace(".000Z", "Z");
  const norm = (t: string): string => c.env.norm?.(t) ?? t;
  const brk = (b: Omit<Break, "day">) => rec.breaks.push({ day: c.day, ...b, detail: norm(b.detail) });
  const skip = (s: Omit<Skip, "day">) => rec.skips.push({ day: c.day, ...s });
  const obs = (o: Omit<Observation, "day">) => rec.observed.push({ day: c.day, ...o });
  const unhealthy = c.scenarios.filter((s) => s.day === c.day && s.healthy === false);

  // Threads `m` has seen that the other machine changed, where the change has not reached `m`.
  const staleThreads = (m: MachineName, p: string) => c.model.visible(p, m)
    .filter((t) => t.changedOn === other(m) && (c.fleet.isBehind(m, p) || c.tracker.hasUnsyncedThreads(other(m), p)));

  for (const m of c.machines) {
    // doctor: nothing but the two environment warnings and one warning per shared id prefix.
    if (unhealthy.length > 0) skip({ invariant: "doctor", machine: m, reason: `fault day: ${unhealthy.map((s) => s.scenario).join(", ")} not repaired` });
    else {
      const r = await c.env.run(["doctor"], now, "invariant", m);
      rec.runs.doctor++;
      const owed = c.env.projects.flatMap((p) => prefixWarns(p, c.model.visible(p, m).map((t) => t.id)));
      // A rename that has not reached `m` leaves an old id in that project's warning, as in `ready`.
      const stale = new Set(c.env.projects.filter((p) => staleThreads(m, p).length > 0 && owed.some((l) => l.startsWith(`WARN  ${p}: `))));
      for (const p of stale) skip({ invariant: "doctor", machine: m, project: p, reason: "exact ids in prefix warnings not compared: changes from the other machine have not reached this one" });
      for (const l of judgeDoctor(r, owed, stale)) brk({ invariant: "doctor", machine: m, detail: l });
    }
    // status: no unavailable project, a summary the rows back, and a clean row where the sim knows it is clean.
    const s = await c.env.run(["status"], now, "invariant", m);
    rec.runs.status++;
    const view = s.code === 0 ? parseStatus(s.stdout) : undefined;
    if (!view) brk({ invariant: "status", machine: m, detail: s.code === 0 ? "status output could not be read" : `status exit ${s.code}: ${first(s)}` });
    else {
      for (const i of statusIssues(view)) brk({ invariant: "status", machine: m, detail: i });
      for (const row of view.rows) {
        const causes = c.tracker.causesOf(m, row.key);
        if (!row.status.startsWith("clean") && causes.length === 1 && causes[0] === "refresh") obs({ kind: "dirty-after-refresh", machine: m, project: row.key, detail: `only a refresh since the last sync; status reads "${row.status}"` });
        if (!c.tracker.isClean(m, row.key) || c.fleet.isBehind(m, row.key)) continue;
        if (!row.status.startsWith("clean, synced")) brk({ invariant: "status", machine: m, project: row.key, detail: `last event was a successful sync with nothing since; status reads "${row.status}"` });
      }
    }
    // ready: the listing equals the ready set over the threads this machine has seen. Where the
    // machine's view of a thread is unknown (the other machine changed it and the change has not
    // reached this checkout, or a scenario left the checkout untrusted) the pair is skipped.
    for (const p of c.env.projects) {
      const seen = c.model.visible(p, m);
      const stale = staleThreads(m, p);
      const why = c.tracker.causesOf(m, p).includes("scenario") ? "a scenario left this checkout untrusted until the next sync"
        : stale.length > 0 ? "threads this machine has seen were changed on the other machine and the change has not reached it"
        : undefined;
      if (why) { skip({ invariant: "ready", machine: m, project: p, reason: why }); continue; }
      const listed = listedIds(await c.env.run(["thread", "list", "--ready", "--json", "--project", p], now, "invariant", m));
      rec.runs.ready++;
      if (typeof listed === "string") { brk({ invariant: "ready", machine: m, project: p, detail: listed }); continue; }
      const d = diffIds(readySet(c.model, p, seen), listed);
      if (d.missing.length + d.extra.length > 0) brk({ invariant: "ready", machine: m, project: p, detail: `--ready lacks ${d.missing.length} (${clip(d.missing)}) and adds ${d.extra.length} (${clip(d.extra)})` });
    }
    // vault: only local-path remotes; nothing published.
    const fx = c.env.fx;
    if (fx) {
      const g = await fx.git(m, fx.vault(m), ["remote", "-v"], now);
      rec.runs["vault-private"]++;
      const urls = [...new Set(g.stdout.split("\n").filter(Boolean).map((l) => l.split(/\s+/)[1] ?? ""))];
      if (g.code !== 0) brk({ invariant: "vault-private", machine: m, detail: `git remote -v exit ${g.code}` });
      for (const u of urls) {
        const shown = fx.norm(u);
        if (URL_LIKE.test(u) || !shown.startsWith("<root>/")) brk({ invariant: "vault-private", machine: m, detail: `vault remote is not a local path inside the world: ${shown}` });
      }
    }
  }
  for (const r of c.tracker.refusals.filter((x) => Math.floor((Date.parse(x.now) - Date.parse(c.env.start)) / 86_400_000) === c.day)) {
    obs({ kind: "refused-sync", machine: r.machine, project: r.project, detail: `changes since the last sync: ${r.causes.join(", ") || "none seen"}` });
  }
  if (c.tracker.publishCalls > 0) brk({ invariant: "vault-private", detail: `${c.tracker.publishCalls} publish call(s) seen` });
  // sync: a refused sync whose printed steps left conflicted files. `sync` handled it as designed.
  const today = c.reconciles.filter((x) => x.day === c.day);
  rec.runs["sync-conflict"] = today.length;
  for (const r of today.filter((x) => x.conflicts.length > 0)) {
    brk({ invariant: "sync-conflict", machine: r.machine, project: r.project, known: MANUAL_CONFLICT, detail: `${r.conflicts.length} conflicted file(s) after the printed steps: ${clip(r.conflicts.map((x) => x.file))}` });
  }
  rec.ms = Math.round(performance.now() - started);
  return rec;
}
