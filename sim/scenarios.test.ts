// What a fault scenario must record or see before it may pass, over scripted command output.
import { describe, expect, test } from "bun:test";
import type { Env, Executor, Unexpected } from "./activity";
import type { MachineName } from "./cli";
import { runCollision } from "./collision";
import { runDuplicateNote } from "./faults";
import { lookAtConflict, runStaleStamp } from "./faults-sync";
import type { Fixture } from "./fixture";
import { Fleet } from "./fleet";
import { Model } from "./model";
import { ScenarioCtx } from "./scenario-ctx";

interface Out { code?: number; stdout?: string; stderr?: string }
const result = (o: Out) => ({ seq: 0, code: 0, stdout: "", stderr: "", ms: 1, ...o });
const START = "2026-01-05T09:00:00Z";

// A scenario context on project "p" whose commands, git and files are all scripted.
function scripted(script: (args: string[], machine: MachineName) => Out, files: Record<string, string> = {}, git: (args: string[]) => Out = () => ({})) {
  const executor = (m: MachineName) => ({
    unexpected: [] as Unexpected[], reconciles: [], state: async () => {},
    syncProject: async (p: string) => result(script(["sync", p], m)),
  });
  const env = { start: START, projects: ["p"], bare: [], run: async (args: string[], _now: string, _phase: string, m: MachineName) => result(script(args, m)) } as unknown as Env;
  const fx = {
    parent: () => "/w/p", memory: () => "/w/p/.agents",
    read: async (f: string) => files[f] ?? "", write: async (f: string, text: string) => { files[f] = text; },
    git: async (_m: MachineName, _cwd: string, args: string[]) => result(git(args)),
  } as unknown as Fixture;
  const ex = { A: executor("A"), B: executor("B") };
  const ctx = new ScenarioCtx("test", 3, "p", 0, env, fx, new Model(), new Fleet(), ex as unknown as Record<MachineName, Executor>, undefined as never, START);
  return { ctx, ex, files };
}

describe("exits inside a scenario", () => {
  const refuse = () => ({ code: 1, stderr: "p: ERROR reconcile manually:\n" });

  test("a non-zero exit is unexpected unless the step expects that refusal", async () => {
    const { ctx, ex } = scripted(refuse, {}, () => ({ code: 1, stderr: "fatal: no\n" }));
    await ctx.run("declared", "A", ["status"], /reconcile manually:/);
    await ctx.sync("declared sync", "B", /reconcile manually:/);
    await ctx.io("B").git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], "check: merge in progress");
    expect([...ex.A.unexpected, ...ex.B.unexpected]).toEqual([]);

    await ctx.run("thread show", "A", ["thread", "show", "x"]);
    await ctx.run("another refusal", "A", ["status"], /ambiguous ref/);
    await ctx.sync("sync", "B");
    await ctx.git("HEAD", "B", "/w/p", ["rev-parse", "HEAD"]);
    expect(ex.A.unexpected.map((u) => u.args.join(" "))).toEqual(["thread show x", "status"]);
    expect(ex.B.unexpected.map((u) => u.args.join(" "))).toEqual(["sync p", "git rev-parse HEAD"]);
  });
});

describe("duplicate note", () => {
  const file = "/w/p/AGENTS.md";
  const note = "> [!NOTE]\n> marrow note\n";
  async function run(warns: boolean) {
    const files = { [file]: `# p\n\n${note}` };
    const warning = "WARN  p: AGENTS.md has 2 marrow .agents notes (another copy below the first)\n";
    const { ctx } = scripted((args) => (args[0] === "doctor" ? { stdout: `${warns && files[file].split("[!NOTE]").length > 2 ? warning : ""}doctor: OK\n` } : {}), files);
    return runDuplicateNote(ctx);
  }

  test("passes only when doctor warns about the duplicate", async () => {
    expect((await run(true)).healthy).toBe(true);
    expect((await run(false)).healthy).toBe(false);
  });
});

describe("stale stamp", () => {
  const probe = "/w/p/.agents/threads/ab111-probe.md";
  async function run(says: { sync: boolean; status: boolean }) {
    let past = 0;
    let committed = "";
    const files: Record<string, string> = { [probe]: "probe\n" };
    const script = (args: string[]): Out => {
      // Like marrow, the sync warns only when it commits something that is not current-state.md.
      if (args[0] === "sync") {
        const dirty = files[probe] !== committed;
        committed = files[probe];
        return says.sync && dirty && past > 0 ? { stderr: `p: WARN current-state.md not in this sync; parent HEAD is ${past} commits past its stamp @abc.\n` } : {};
      }
      if (args[0] === "status") return { stdout: `/w/p  p  clean, synced${says.status && past > 0 ? `, stale (parent ${past} commits past stamp)` : ""}  2026-01-08 sync\n` };
      return args[1] === "create" ? { stdout: "created p#ab111-probe\n" } : { stdout: "doctor: OK\n" };
    };
    const git = (args: string[]): Out => {
      if (args[0] === "commit") past++;
      if (args[0] === "reset") past = 0;
      return args[0] === "rev-parse" ? { stdout: `${"a".repeat(40)}\n` } : {};
    };
    return runStaleStamp(scripted(script, files, git).ctx);
  }

  test("passes only when both sync and status report the stale stamp", async () => {
    expect((await run({ sync: true, status: true })).healthy).toBe(true);
    for (const [says, missing] of [[{ sync: false, status: true }, "sync"], [{ sync: true, status: false }, "status"]] as const) {
      const r = await run(says);
      expect(r.healthy).toBe(false);
      expect(r.checks.missingWarnings).toEqual([missing]);
    }
  });
});

describe("collision", () => {
  // `shared` is B's thread id suffix when it collides with A's; otherwise B's ids never share A's prefix.
  async function run(collide: boolean, notePrefix = "ab111") {
    const ids: string[] = [];
    const { ctx } = scripted((args, m) => {
      if (args[1] === "create") {
        const id = m === "A" ? "ab111-a" : collide ? "ab111-b" : `ab2${String(ids.length).padStart(2, "0")}-b`;
        ids.push(id);
        return { stdout: `created p#${id}\n` };
      }
      if (args[1] === "list") return { stdout: JSON.stringify(ids.map((id) => ({ id, status: "closed" }))) };
      if (args[1] === "show" && args[2] === "ab111") return { code: 1, stderr: "thread: ambiguous ref ab111: matches two\n" };
      if (args[0] === "sync") return { stderr: collide ? `p: note: pulled threads ab111-a, ab111-b share the prefix ${notePrefix}; refer to them by full id\n` : "" };
      if (args[0] === "doctor") return { stdout: collide ? "WARN  p: threads ab111-a, ab111-b share the prefix ab111; refer to them by full id\ndoctor: OK\n" : "doctor: OK\n" };
      return {};
    });
    return runCollision(ctx);
  }

  test("a run that never reaches a shared prefix does not pass", async () => {
    const r = await run(false);
    expect(r.checks.collided).toBe(false);
    expect(r.healthy).toBe(false);
  });
  test("a reached prefix passes only with a sync note about that prefix", async () => {
    expect((await run(true)).healthy).toBe(true);
    expect((await run(true, "cd222")).healthy).toBe(false);
  });
});

describe("conflict markers", () => {
  const id = "ab111-x";
  const marked = `thread: WARN threads/${id}.md has conflict markers; resolve them by hand\n`;
  const counted = (file: string) => `FAIL  p: 1 conflicted file in .agents (threads/${file}.md); resolve them\n`;
  async function look(doctor: string, status = "conflicted (1 file)") {
    const { ctx } = scripted((args) => {
      if (args[0] === "thread") return { stderr: marked };
      if (args[0] === "doctor") return { code: 1, stdout: doctor };
      if (args[0] === "status") return { stdout: `1 project: 1 with conflicted files\n/w/p  p  ${status}  x\n` };
      return { code: 1, stderr: "p: ERROR threads has unresolved conflicts\n" };
    });
    return (await lookAtConflict(ctx, id)).commandsWithoutNotice;
  }

  test("doctor and status count only when they name the conflicted thread and project", async () => {
    expect(await look(counted(id))).toEqual([]);
    expect(await look("FAIL  p: could not check .agents for conflicted files (git failed)\n")).toEqual(["doctor"]);
    expect(await look(counted("cd222-y"))).toEqual(["doctor"]);
    expect(await look(counted(id), "unavailable (could not check for conflicted files)")).toEqual(["status"]);
  });
});
