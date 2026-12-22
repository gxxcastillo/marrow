// Same-day id collision. Machine A creates a thread and pushes it. Machine B, which has not pulled,
// creates threads until one shares A's five-character prefix (the day prefix and the two-digit
// suffix) or 300 attempts have passed. Then it measures what marrow does with the shared prefix.
import type { MachineName } from "./cli";
import type { ScenarioCtx, ScenarioResult } from "./scenario-ctx";

export const MAX_ATTEMPTS = 300;
export const prefixOf = (id: string): string => id.slice(0, 5);

export async function runCollision(ctx: ScenarioCtx): Promise<ScenarioResult> {
  const { project } = ctx;
  await ctx.freshBoth();
  const a = await ctx.create("A", "collision probe A");
  if (!a.id) { ctx.result.summary = "machine A could not create the probe thread"; ctx.result.healthy = false; return ctx.result; }
  await ctx.sync("A pushes its thread", "A");
  const prefix = prefixOf(a.id);
  const created: string[] = [a.id];
  let attempts = 0;
  let other: string | undefined;
  ctx.to("observed");
  while (attempts < MAX_ATTEMPTS && !other) {
    attempts++;
    const c = await ctx.create("B", `collision filler ${attempts}`, `B create attempt ${attempts}`);
    if (c.step.code === 0) ctx.result.observed.pop(); // the attempts are in the op log; the steps keep the interesting commands and every failure
    if (!c.id) { ctx.note(`attempt ${attempts} failed: exit ${c.step.code}`); break; }
    created.push(c.id);
    if (prefixOf(c.id) === prefix) other = c.id;
  }
  ctx.result.checks = { prefix, attempts, collided: other !== undefined, maxAttempts: MAX_ATTEMPTS };
  if (other) ctx.result.checks.threads = [a.id, other].map((id) => ctx.env.norm?.(id) ?? id);
  await reconcileB(ctx, prefix);
  if (!other) {
    await cleanup(ctx, created);
    return ctx.result;
  }

  // With the shared prefix on both machines.
  ctx.to("observed");
  const warnings: string[] = [];
  for (const m of ["B", "A"] as MachineName[]) {
    await ctx.run(`thread show <prefix> on ${m}`, m, ["thread", "show", prefix, "--project", project], /ambiguous ref/);
    await ctx.run(`thread list on ${m}`, m, ["thread", "list", "--all", "--project", project]);
    const doctor = await ctx.run(`doctor on ${m}`, m, ["doctor"]);
    const warned = doctor.stdout.split("\n").filter((l) => l.startsWith("WARN") && l.includes(`share the prefix ${prefix};`));
    warnings.push(...warned.map((l) => `${m} doctor: ${ctx.env.norm?.(l) ?? l}`));
    await ctx.run(`status on ${m}`, m, ["status"]);
  }
  await ctx.run("thread show <full id of A's thread>", "A", ["thread", "show", a.id, "--project", project]);
  await ctx.run("thread show <full id of B's thread>", "A", ["thread", "show", other, "--project", project]);
  ctx.result.checks.prefixWarnings = warnings;
  await cleanup(ctx, created);
  return ctx.result;
}

// Closes every thread the scenario made (by full id), syncs both machines and checks that each
// machine lists each of them exactly once and closed. A close that exits non-zero, or a thread
// still open afterwards, leaves the scenario unhealthy.
async function cleanup(ctx: ScenarioCtx, ids: string[]): Promise<void> {
  ctx.to("recovery");
  await ctx.freshBoth();
  const closeFailed: string[] = [];
  for (const id of ids) {
    const step = await ctx.close("A", id);
    if (step.code !== 0) closeFailed.push(`${ctx.env.norm?.(id) ?? id}: exit ${step.code}`);
  }
  await ctx.freshBoth();
  const lost: string[] = [];
  const duplicated: string[] = [];
  const stillOpen: string[] = [];
  for (const m of ["A", "B"] as MachineName[]) {
    const r = await ctx.run(`thread list after cleanup on ${m}`, m, ["thread", "list", "--all", "--json", "--project", ctx.project]);
    let rows: { id?: string; status?: string }[] = [];
    try { rows = JSON.parse(r.stdout); } catch { ctx.note(`thread list on ${m} after cleanup was not JSON (exit ${r.code})`); }
    for (const id of ids) {
      const mine = rows.filter((x) => x.id === id);
      const name = `${m}:${ctx.env.norm?.(id) ?? id}`;
      if (mine.length === 0) lost.push(name);
      else if (mine.length > 1) duplicated.push(name);
      if (mine.some((x) => x.status !== "closed")) stillOpen.push(name);
    }
  }
  const doctorB = await ctx.run("doctor after cleanup", "B", ["doctor"]);
  const c = ctx.result.checks;
  const rec = c.reconcileFailures === 0 && c.contentLost === 0;
  Object.assign(c, { extraThreads: ids.length, lost, duplicated, closeFailed, stillOpen, doctorAfterCleanupExit: doctorB.code });
  // A run that reached no shared prefix tested nothing. A reached one must have been reported: by
  // `doctor` on both machines and by the sync that pulled it.
  const warned = c.prefixWarnings as string[] | undefined;
  const reported = c.collided === true && ["A", "B"].every((m) => warned?.some((l) => l.startsWith(`${m} `))) && (c.syncNotes as string[]).length > 0;
  ctx.result.healthy = closeFailed.length === 0 && stillOpen.length === 0 && rec && reported;
  ctx.result.summary = `${c.collided ? `collision on prefix ${c.prefix} after ${c.attempts} attempts` : `no collision in ${c.attempts} attempts (prefix ${c.prefix} was not reached)`}; ${lost.length} thread(s) lost, ${closeFailed.length} close failure(s), ${stillOpen.length} left open; healthy: ${ctx.result.healthy}`;
}

// B is behind with local changes: `sync` refuses and prints manual steps. Follow them, then sync both.
async function reconcileB(ctx: ScenarioCtx, prefix: string): Promise<void> {
  const notes: string[] = []; // the `note:` a sync prints when its fast-forward creates the shared prefix
  const sync = async (label: string, machine: MachineName, expect?: RegExp) => {
    const r = await ctx.sync(label, machine, expect);
    const said = r.stderr.split("\n").filter((l) => l.includes("note: pulled threads ") && l.includes(`share the prefix ${prefix};`));
    notes.push(...said.map((l) => `${machine}: ${ctx.env.norm?.(l) ?? l}`));
    return r;
  };
  const refused = await sync("B sync, behind with local changes", "B", /reconcile manually:/);
  ctx.result.checks.syncRefused = !refused.ok;
  ctx.to("recovery");
  const rec = refused.ok ? undefined : await ctx.followRefusal("B", refused);
  if (refused.ok) ctx.note("B sync succeeded without reconciling; the printed steps were not needed");
  else if (!rec) ctx.note("sync refused but printed no git steps to follow");
  else if (rec.blocked) ctx.note("unresolved paths remain after the printed steps; sync was not run again");
  if (!rec?.blocked) await sync("B sync after reconcile", "B");
  if (rec && !rec.blocked) await ctx.verify("B", rec);
  await sync("A sync", "A");
  if (rec) ctx.note(`reconcile: ${rec.steps.length} git step(s), ${rec.conflicts.length} conflicted file(s), ${rec.events.length} event(s): ${rec.events.join("; ")}`);
  Object.assign(ctx.result.checks, { reconcileFailures: (rec?.failures.length ?? 0) + (rec?.blocked ? 1 : 0), contentLost: rec?.lost.length ?? 0, syncNotes: notes });
}
