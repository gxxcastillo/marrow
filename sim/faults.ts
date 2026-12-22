// Faults injected into the throwaway world, each once on a chosen day and then repaired: a
// read-only threads/ directory, a duplicate managed note and a corrupt git index. Every file touch
// goes through the guarded fixture, so nothing outside the temp root can change.
import path from "node:path";
import type { MachineName } from "./cli";
import { noWorseThan, type ScenarioCtx, type ScenarioResult, type Step } from "./scenario-ctx";

// The doctor after a repair, compared with the doctor before the fault.
export async function verifyDoctor(ctx: ScenarioCtx, machine: MachineName, baseline: Step): Promise<boolean> {
  ctx.to("recovery");
  const after = (await ctx.run("doctor after repair", machine, ["doctor"])).step;
  const ok = noWorseThan(baseline, after);
  Object.assign(ctx.result.checks, { doctorExitBefore: baseline.code, doctorExitAfter: after.code, doctorNoWorse: ok });
  return ok;
}

export const statusLine = (step: Step, project: string): string => step.stdout.split("\n").find((l) => l.includes(project)) ?? "(no line)";

const DENIED = /thread: cannot write .*EACCES/;

export async function runReadonly(ctx: ScenarioCtx): Promise<ScenarioResult> {
  const { project } = ctx;
  const m: MachineName = "A";
  await ctx.freshBoth();
  const base = await ctx.baseline(m);
  ctx.to("observed");
  const probe = await ctx.create(m, "readonly probe", "thread create before the fault");
  const dir = path.join(ctx.fx.memory(project, m), "threads");
  await ctx.fx.chmod(dir, 0o555);
  const seen: Record<string, number> = {};
  try {
    ctx.to("observed");
    seen.create = (await ctx.create(m, "readonly probe 2", "thread create, threads/ read-only", DENIED)).step.code;
    if (probe.id) seen.close = (await ctx.close(m, probe.id, DENIED)).code;
    seen.list = (await ctx.run("thread list, threads/ read-only", m, ["thread", "list", "--all", "--project", project])).code;
    seen.doctor = (await ctx.run("doctor, threads/ read-only", m, ["doctor"])).code;
    seen.sync = (await ctx.sync("sync, threads/ read-only", m)).code;
    seen.status = (await ctx.run("status, threads/ read-only", m, ["status"])).code;
  } finally {
    await ctx.fx.chmod(dir, 0o755); // always restored, so the world can be removed
  }
  ctx.to("recovery");
  ctx.note("repair: chmod 755 on threads/");
  const again = await ctx.create(m, "readonly probe 3", "thread create after the repair");
  const closed = probe.id ? await ctx.close(m, probe.id) : undefined;
  if (again.id) await ctx.close(m, again.id);
  await ctx.sync("sync after the repair", m);
  const doctorOk = await verifyDoctor(ctx, m, base.doctor);
  ctx.result.healthy = doctorOk && again.step.code === 0 && (closed?.code ?? 0) === 0;
  Object.assign(ctx.result.checks, { exitCodesWhileReadOnly: JSON.stringify(seen), createWorksAfter: again.step.code === 0 });
  ctx.result.summary = `read-only threads/: create ${seen.create}, close ${seen.close ?? "n/a"}, list ${seen.list}, doctor ${seen.doctor}, sync ${seen.sync}, status ${seen.status}; healthy after chmod 755: ${ctx.result.healthy}`;
  return ctx.result;
}

const NOTE_BLOCK = /^> \[!NOTE\](?:\r?\n>.*)*/m;

export async function runDuplicateNote(ctx: ScenarioCtx): Promise<ScenarioResult> {
  const { project } = ctx;
  const m: MachineName = "B";
  await ctx.freshBoth();
  const file = path.join(ctx.fx.parent(project, m), "AGENTS.md");
  const original = await ctx.fx.read(file);
  const block = NOTE_BLOCK.exec(original)?.[0];
  if (!block) { ctx.result.summary = "no managed note block in the parent AGENTS.md; fault not injected"; ctx.note(`first bytes: ${JSON.stringify(original.slice(0, 80))}`); return ctx.result; }
  const base = await ctx.baseline(m);
  ctx.to("observed");
  await ctx.fx.write(file, `${original.replace(/\n*$/, "\n")}\n## A pasted section\n\nSome notes copied from another repo.\n\n${block}\n`);
  let seen = "";
  try {
    seen = (await ctx.run("doctor, duplicate note", m, ["doctor"])).stdout;
    await ctx.run("refresh, duplicate note", m, ["refresh"]);
    await ctx.run("status, duplicate note", m, ["status"]);
  } finally {
    await ctx.fx.write(file, original);
  }
  ctx.note("repair: the file restored to its content before the copy was added");
  const restored = (await ctx.fx.read(file)) === original;
  const doctorOk = await verifyDoctor(ctx, m, base.doctor);
  const duplicate = new RegExp(`^WARN\\s+${project}: AGENTS\\.md has 2 marrow \\.agents notes`);
  const warned = seen.split("\n").filter((l) => duplicate.test(l));
  ctx.result.healthy = doctorOk && restored && warned.length > 0;
  Object.assign(ctx.result.checks, { duplicateWarnings: warned.map(ctx.env.norm ?? ((t) => t)), restoredExactly: restored });
  ctx.result.summary = `duplicate managed note in ${project} AGENTS.md on B: doctor warned ${warned.length} time(s); healthy after restoring: ${ctx.result.healthy}`;
  return ctx.result;
}

export async function runCorruptIndex(ctx: ScenarioCtx): Promise<ScenarioResult> {
  const { project } = ctx;
  const m: MachineName = "A";
  await ctx.freshBoth();
  const base = await ctx.baseline(m);
  const index = path.join(await ctx.fx.admin(project, m), "index");
  ctx.to("observed");
  const probe = await ctx.create(m, "index probe", "thread create before the fault");
  await ctx.fx.write(index, "this is not a git index\n");
  const seen: Record<string, number> = {};
  seen.sync = (await ctx.sync("sync, corrupt index", m, /the conflict check failed.*index/)).code;
  seen.status = (await ctx.run("status, corrupt index", m, ["status"])).code;
  seen.doctor = (await ctx.run("doctor, corrupt index", m, ["doctor"], /could not check \.agents for conflicted files.*index/)).code;
  seen.list = (await ctx.run("thread list, corrupt index", m, ["thread", "list", "--all", "--project", project])).code;
  // With the index unreadable, `thread create` refuses through its ignore check.
  seen.create = (await ctx.create(m, "index probe 2", "thread create, corrupt index", /thread: .* is not effective in /)).step.code;
  ctx.to("recovery");
  const fix = await ctx.git("rebuild the index from HEAD", m, ctx.fx.memory(project, m), ["read-tree", "HEAD"]);
  const gitStatus = await ctx.git("git status after the repair", m, ctx.fx.memory(project, m), ["status", "--short"]);
  const synced = await ctx.sync("sync after the repair", m);
  if (probe.id) await ctx.close(m, probe.id);
  await ctx.sync("sync after closing the probe", m);
  const doctorOk = await verifyDoctor(ctx, m, base.doctor);
  ctx.result.healthy = doctorOk && fix.code === 0 && gitStatus.code === 0 && synced.ok;
  Object.assign(ctx.result.checks, { exitCodesWithCorruptIndex: JSON.stringify(seen), repairExit: fix.code, syncAfterRepairExit: synced.code });
  ctx.result.summary = `corrupt index in ${project} on A: sync ${seen.sync}, status ${seen.status}, doctor ${seen.doctor}, list ${seen.list}, create ${seen.create}; healthy after read-tree: ${ctx.result.healthy}`;
  return ctx.result;
}
