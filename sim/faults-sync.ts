// Faults that involve the shared origin or the parent repository: a stale stamp, and divergent
// edits to the same thread body on both machines.
import path from "node:path";
import type { MachineName } from "./cli";
import { follow, printedSteps, record } from "./reconcile";
import { statusLine, verifyDoctor } from "./faults";
import type { ScenarioCtx, ScenarioResult } from "./scenario-ctx";

const MARKER = /^(<{7}|={7}|>{7})( .*)?$/;
// A status row without its LAST COMMIT column, which every sync changes. `status` cuts that column
// short only when the table is wide, so whole rows compare equal by luck.
export const statusColumns = (line: string): string => line.replace(/\s{2,}\d{4}-.*$/, "");

// With conflict markers in a thread file on B: the thread reads, `doctor` and `status` must each say
// so, and `sync` must refuse and change neither HEAD nor the index.
export async function lookAtConflict(ctx: ScenarioCtx, id: string): Promise<Record<string, boolean | string[]>> {
  const { project } = ctx;
  const read = (name: string, args: string[], expect?: RegExp) => ctx.run(`${name}, conflict markers in a body`, "B", args, expect);
  const lines = (r: { stdout: string; stderr: string }, pattern: RegExp): string[] =>
    `${r.stdout}\n${r.stderr}`.split("\n").filter((l) => pattern.test(l)).map((l) => ctx.env.norm?.(l) ?? l);
  const warn = new RegExp(`^thread: WARN threads/${id}\\.md has conflict markers`);
  // The counted form that names the file: `could not check .agents for conflicted files` is not it.
  const counted = new RegExp(`^FAIL\\s+${project}: \\d+ conflicted files? in \\.agents \\(.*threads/${id}\\.md`);
  const row = new RegExp(`\\s{2,}${project}\\s{2,}.*conflicted \\(\\d+ files?\\)`);
  const notices = {
    "thread list": lines(await read("thread list", ["thread", "list", "--all", "--project", project]), warn),
    "thread show": lines(await read("thread show", ["thread", "show", id, "--project", project]), warn),
    doctor: lines(await read("doctor", ["doctor"], /conflicted file/), counted),
    status: lines(await read("status", ["status"]), row),
  };
  const cwd = ctx.fx.memory(project, "B");
  const state = async (when: string) => ({
    head: (await ctx.git(`HEAD ${when} the sync`, "B", cwd, ["rev-parse", "HEAD"])).stdout,
    index: (await ctx.git(`index ${when} the sync`, "B", cwd, ["ls-files", "--stage"])).stdout,
  });
  const before = await state("before");
  const sync = await ctx.sync("sync, conflict markers in a body", "B", /has unresolved conflicts/);
  const after = await state("after");
  return {
    refusedWithMarkers: sync.code !== 0 && /has unresolved conflicts/.test(sync.stdout + sync.stderr),
    headUnchanged: before.head !== "" && before.head === after.head,
    indexUnchanged: before.index !== "" && before.index === after.index,
    conflictNotices: Object.entries(notices).flatMap(([command, found]) => found.map((l) => `${command}: ${l}`)),
    commandsWithoutNotice: Object.entries(notices).filter(([, found]) => found.length === 0).map(([command]) => command),
  };
}

export async function runStaleStamp(ctx: ScenarioCtx): Promise<ScenarioResult> {
  const { project } = ctx;
  const m: MachineName = "A";
  const parent = ctx.fx.parent(project, m);
  await ctx.ex[m].state(project, ctx.day, ctx.now());
  await ctx.freshBoth();
  // The probe thread exists before the baseline: a project with thread records gets a different
  // working-memory block expectation, so a baseline taken without one would not be comparable.
  const probe = await ctx.create(m, "stale stamp probe", "thread create before the baseline");
  await ctx.sync("sync with the probe thread", m);
  const base = await ctx.baseline(m);
  ctx.to("observed");
  const head = (await ctx.git("parent HEAD before the commits", m, parent, ["rev-parse", "HEAD"])).stdout.trim();
  let committed = /^[0-9a-f]{40}$/.test(head);
  for (let i = 1; i <= 3; i++) if ((await ctx.git(`parent commit ${i} past the stamp`, m, parent, ["commit", "--allow-empty", "-m", `parent work ${i}`])).code !== 0) committed = false;
  // `sync` warns about the stamp only when it commits something that is not current-state.md.
  const made = ctx.model.visible(project, m).find((t) => t.id === probe.id);
  if (made) {
    const file = path.join(ctx.fx.memory(project, m), "threads", `${made.id}.md`);
    await ctx.fx.write(file, `${await ctx.fx.read(file)}\nNoted while the stamp is stale.\n`);
    ctx.model.touch(made, m, ctx.day);
  }
  const sync = await ctx.sync("sync, stale stamp", m);
  const status = await ctx.run("status, stale stamp", m, ["status"]);
  await ctx.run("doctor, stale stamp", m, ["doctor"]);
  const pastSync = new RegExp(`^${project}: WARN current-state\\.md not in this sync; parent HEAD is 3 commits past its stamp`);
  const bySync = `${sync.stdout}\n${sync.stderr}`.split("\n").filter((l) => pastSync.test(l));
  const byStatus = status.stdout.split("\n").filter((l) => l.includes(` ${project} `) && l.includes("stale (parent 3 commits past stamp)"));
  const warned = [...bySync, ...byStatus].map(ctx.env.norm ?? ((t) => t));
  ctx.to("recovery");
  // B's parent repo never gets the three commits, so B's later stamps would read as stale on A.
  // Reset to the recorded commit, and only when all three commits were made.
  const dropped = committed ? (await ctx.git("drop the three parent commits, keeping the work tree", m, parent, ["reset", "--soft", head])).code === 0 : false;
  await ctx.ex[m].state(project, ctx.day, ctx.now());
  ctx.note("repair: parent commits dropped, current-state.md rewritten with a stamp at the parent HEAD");
  const synced = await ctx.sync("sync after the new stamp", m);
  const after = (await ctx.run("status after the new stamp", m, ["status"])).step;
  if (probe.id) await ctx.close(m, probe.id);
  await ctx.sync("sync after closing the probe", m);
  const doctorOk = await verifyDoctor(ctx, m, base.doctor);
  const lineBefore = statusLine(base.status, project);
  const lineAfter = statusLine(after, project);
  const missing = [...(bySync.length ? [] : ["sync"]), ...(byStatus.length ? [] : ["status"])];
  ctx.result.healthy = doctorOk && synced.ok && statusColumns(lineAfter) === statusColumns(lineBefore) && dropped && missing.length === 0;
  const reason = committed ? (dropped ? "" : "; reset to the recorded commit failed") : "; the parent HEAD could not be read or a parent commit failed, so nothing was reset";
  Object.assign(ctx.result.checks, { parentCommitsMade: committed, parentReset: dropped, warnings: warned, missingWarnings: missing, statusLineBefore: lineBefore, statusLineDuring: statusLine(status.step, project), statusLineAfter: lineAfter });
  ctx.result.summary = `stale stamp in ${project} on A (3 parent commits past it): stale warning missing from: ${missing.join(", ") || "neither sync nor status"}; status line back to baseline: ${statusColumns(lineAfter) === statusColumns(lineBefore)}; healthy: ${ctx.result.healthy}${reason}`;
  return ctx.result;
}

// Both machines edit the end of the same thread body. B is behind, so `sync` refuses and prints
// the manual steps; following them leaves a conflict that is resolved by hand.
export async function runDivergent(ctx: ScenarioCtx): Promise<ScenarioResult> {
  const { project, fx } = ctx;
  await ctx.freshBoth();
  let target = ctx.model.visible(project, "A").find((t) => t.status !== "closed" && t.scenario === undefined);
  let madeId: string | undefined;
  if (!target) {
    const made = await ctx.create("A", "divergent target");
    madeId = made.id;
    await ctx.freshBoth();
    target = ctx.model.visible(project, "A").find((t) => t.id === made.id);
  }
  if (!target) { ctx.result.summary = "no thread to edit"; return ctx.result; }
  const file = (m: MachineName) => path.join(fx.memory(project, m), "threads", `${target!.id}.md`);
  const base = await ctx.baseline("B");
  ctx.to("observed");
  await fx.write(file("A"), `${await fx.read(file("A"))}\nA edited this body on machine A.\n`);
  ctx.model.touch(target, "A", ctx.day);
  await ctx.sync("A sync with its edit", "A");
  await fx.write(file("B"), `${await fx.read(file("B"))}\nB edited this body on machine B.\n`);
  ctx.model.touch(target, "B", ctx.day);
  const refused = await ctx.sync("B sync, behind with a local edit", "B", /reconcile manually:/);
  const printed = printedSteps(refused.stdout + refused.stderr);
  const followed = printed ? await follow(ctx.io("B"), printed.steps, true) : undefined;
  const popCode = followed?.steps.find((x) => x.args[0] === "stash" && x.args[1] === "pop")?.code ?? null;
  const conflicted = (await fx.read(file("B"))).split("\n").some((l) => MARKER.test(l));
  const seen = await lookAtConflict(ctx, target.id);

  ctx.to("recovery");
  // Keep both sides of the conflicted files, finish the printed steps, drop only the stash this run made.
  const rec = printed && followed ? ctx.keep(await record(ctx.io("B"), await follow(ctx.io("B"), printed.steps, false, followed), printed.branch, { day: ctx.day, machine: "B", project })) : undefined;
  ctx.note("repair: marker lines removed, both edits kept, stash dropped if this run created it");
  const bSync = await ctx.sync("B sync after the repair", "B");
  if (rec) await ctx.verify("B", rec);
  const aSync = await ctx.sync("A sync after the repair", "A");
  if (madeId) { await ctx.close("A", madeId); await ctx.sync("A sync after closing the target", "A"); await ctx.sync("B sync after closing the target", "B"); }
  const [bBody, aBody] = [await fx.read(file("B")), await fx.read(file("A"))];
  const bothKept = ["A edited this body", "B edited this body"].every((s) => bBody.includes(s));
  const converged = aBody === bBody && !bBody.split("\n").some((l) => MARKER.test(l));
  const doctorOk = await verifyDoctor(ctx, "B", base.doctor);
  const clean = !!rec && !rec.blocked && rec.failures.length === 0 && rec.lost.length === 0;
  const refusedSafely = seen.refusedWithMarkers === true && seen.headUnchanged === true && seen.indexUnchanged === true && (seen.commandsWithoutNotice as string[]).length === 0;
  ctx.result.healthy = doctorOk && converged && bothKept && bSync.ok && aSync.ok && clean && refusedSafely;
  Object.assign(ctx.result.checks, { thread: ctx.env.norm?.(target.id) ?? target.id, syncRefused: refused.code !== 0, stashPopExit: popCode, markersAfterPop: conflicted, conflictedFiles: rec?.conflicts.map((c) => c.file) ?? [], contentLost: rec?.lost.length ?? -1, reconcileFailures: rec?.failures.length ?? -1, bothEditsKept: bothKept, machinesConverged: converged, ...seen });
  ctx.result.summary = `divergent body edits on ${project}: B sync exit ${refused.code}, stash pop exit ${popCode}, markers ${conflicted}; both kept and converged: ${bothKept && converged}; healthy: ${ctx.result.healthy}`;
  return ctx.result;
}
