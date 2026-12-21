// Filesystem failures in thread writes: preparation, the primary record's temp file, later
// reference rewrites and temp cleanup. Faults are injected through the store's `FsHooks`, or
// are real (a read-only threads/) where a test goes through the CLI.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { main } from "../src/cli";
import { git } from "../src/git";
import { loadThreads } from "../src/thread-graph";
import { applySet } from "../src/thread-ops";
import { renameThread, tidyThreads } from "../src/thread-rename";
import { createThread, updateThread, type StoreEnv, type WriteHooks } from "../src/thread-store";
import { addProjectWorktree, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";
import { cloneThread, footprint, seedThread } from "./thread-seed";

let fx: Fixture;
let agents: string;
let env: StoreEnv;

beforeEach(async () => {
  fx = await makeFixture();
  agents = await addProjectWorktree(fx, "proj");
  env = { agentsPath: agents };
});
afterEach(async () => {
  await chmod(path.join(agents, "threads"), 0o755).catch(() => {});
  await fx.cleanup();
});

const file = (id: string) => path.join(agents, "threads", `${id}.md`);
const bytes = (id: string) => readFile(file(id), "utf8");
const temps = async () => (await readdir(path.join(agents, "threads")).catch(() => [] as string[])).filter((n) => n.startsWith(".tmp-"));
const lockPath = async () => path.join((await git(["rev-parse", "--absolute-git-dir"], agents)).stdout, "marrow-threads.lock");
const retitle = (title: string) => (t: any, records: any) => applySet(t, records, { title });
const boom = (what: string) => new Error(`EIO: simulated ${what}`);

// Temp writes for these ids fail; `attempted` lists every temp write that was tried, in order.
function failTempWrites(...ids: string[]): { hooks: WriteHooks; attempted: string[] } {
  const attempted: string[] = [];
  const hooks: WriteHooks = {
    writeFile: async (target, text, flag) => {
      const hit = ids.find((id) => path.basename(target).startsWith(`.tmp-${id}-`));
      if (flag === "wx") attempted.push(path.basename(target).split("-")[1]);
      if (hit) throw boom(`write of ${hit}`);
      await writeFile(target, text, { flag });
    },
  };
  return { hooks, attempted };
}

// Replaces what follows a record's closing fence, as a file saved with CRLF line endings has it.
async function withSuffix(id: string, suffix: string): Promise<string> {
  const text = await bytes(id);
  const next = text.slice(0, text.lastIndexOf("```") + 3) + suffix;
  await writeFile(file(id), next);
  return next;
}
const suffixOf = (text: string): string => text.slice(text.lastIndexOf("```") + 3);

describe("preparation failures", () => {
  beforeEach(async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
  });

  test("a failed mkdir of threads/ exits 1 with the alias notice and path, and a retry succeeds", async () => {
    const before = await footprint(agents);
    const hooks: WriteHooks = { mkdir: async () => { throw boom("mkdir"); } };
    const r = await updateThread({ ...env, hooks }, "aa100-old", retitle("Late"));
    expect(r).toMatchObject({ ok: false, code: 1, notices: ["thread: aa100-old is now aa100-alpha"] });
    expect(!r.ok && r.messages[0]).toContain(`thread: cannot create ${path.join(agents, "threads")}: EIO: simulated mkdir`);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
    const after = await footprint(agents);
    expect(after.threads).toEqual(before.threads); // record bytes unchanged
    expect((await updateThread(env, "aa100-old", retitle("Late"))).ok).toBe(true);
    expect((await loadThreads(agents)).records.get("aa100-alpha")?.record.title).toBe("Late");
  });

  test("a failed .gitignore write exits 1 naming the file, changes nothing, and a retry succeeds", async () => {
    const before = await footprint(agents);
    const hooks: WriteHooks = { writeFile: async () => { throw boom(".gitignore write"); } };
    for (const r of [await updateThread({ ...env, hooks }, "aa100-old", retitle("Late")), await createThread({ ...env, hooks }, { title: "New", slug: "new" })]) {
      expect(r).toMatchObject({ ok: false, code: 1 });
      expect(!r.ok && r.messages).toEqual([`thread: cannot write ${path.join(agents, ".gitignore")}: EIO: simulated .gitignore write`]);
    }
    expect(await footprint(agents)).toEqual(before);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
    expect((await createThread(env, { title: "New", slug: "new" })).ok).toBe(true);
    expect((await footprint(agents)).gitignore).toBe("/threads/.tmp-*\n");
  });
});

describe("the primary record's temp file", () => {
  test("a failed temp write in set, create and rename exits 1 with the notice and path, and leaves the record alone", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    const before = await bytes("aa100-alpha");
    const { hooks } = failTempWrites("aa100-alpha", "aa100-renamed", "ab200-new");
    const set = await updateThread({ ...env, hooks }, "aa100-old", retitle("Late"));
    expect(set).toMatchObject({ ok: false, code: 1, notices: ["thread: aa100-old is now aa100-alpha"] });
    expect(!set.ok && set.messages.join("\n")).toMatch(/thread: cannot write .*\.tmp-aa100-alpha-.*EIO: simulated write of aa100-alpha/);
    const rename = await renameThread({ ...env, hooks }, "aa100-old", "renamed");
    expect(rename).toMatchObject({ ok: false, code: 1, notices: ["thread: aa100-old is now aa100-alpha"] });
    expect(!rename.ok && rename.messages.join("\n")).toMatch(/^thread: cannot write \S*\.tmp-aa100-renamed-\S*: EIO.*$/m);
    const create = await createThread({ ...env, hooks: { ...hooks, newId: () => "ab200-new" } }, { title: "New" });
    expect(create).toMatchObject({ ok: false, code: 1 });
    expect(!create.ok && create.messages[0]).toContain(`cannot write ${path.join(agents, "threads", ".tmp-ab200-new-")}`);
    expect(await bytes("aa100-alpha")).toBe(before);
    expect(await readdir(path.join(agents, "threads"))).toEqual(["aa100-alpha.md"]);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
    expect((await updateThread(env, "aa100-old", retitle("Late"))).ok).toBe(true);
    expect((await renameThread(env, "aa100-alpha", "renamed")).ok).toBe(true);
    expect((await createThread({ ...env, hooks: { newId: () => "ab200-new" } }, { title: "New" })).ok).toBe(true);
  });

  test("a temp that cannot be removed stays in place, is reported, and the writer lock is released", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    const before = await bytes("aa100-alpha");
    const hooks: WriteHooks = {
      writeFile: async (target, text, flag) => {
        if (flag === "w") return void (await writeFile(target, text));
        await writeFile(target, text.slice(0, 20), { flag }); // a partial temp
        throw boom("write");
      },
      unlink: async () => { throw boom("unlink"); },
    };
    const r = await updateThread({ ...env, hooks }, "aa100-alpha", retitle("Late"));
    expect(r).toMatchObject({ ok: false, code: 1 });
    expect(!r.ok && r.messages).toHaveLength(2);
    expect(!r.ok && r.messages[1]).toMatch(/^thread: could not remove .*\.tmp-aa100-alpha-.*EIO: simulated unlink$/);
    const left = await temps();
    expect(left).toHaveLength(1);
    expect(await bytes("aa100-alpha")).toBe(before);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
    // Readers skip the leftover and the next write is not blocked by it.
    expect((await loadThreads(agents)).problems).toEqual([]);
    expect((await updateThread(env, "aa100-alpha", retitle("Late"))).ok).toBe(true);
    expect(await temps()).toEqual(left);
  });

  test("a rename whose temp cleanup fails still publishes, and reports the leftover as a warning", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    const hooks: WriteHooks = { unlink: async () => { throw boom("unlink"); } };
    const r = await renameThread({ ...env, hooks }, "aa100-alpha", "renamed");
    expect(r).toMatchObject({ ok: true, id: "aa100-renamed" });
    expect(r.ok && r.warnings[0]).toMatch(/^thread: renamed aa100-alpha; could not remove .*\.tmp-aa100-renamed-/);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
    expect(await Bun.file(file("aa100-alpha")).exists()).toBe(false);
  });
});

describe("rename when the old file vanishes before its removal", () => {
  test("counts as success and keeps the new file", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    const hooks: WriteHooks = { afterRenameLink: async () => { await rm(file("aa100-alpha")); } };
    const r = await renameThread({ ...env, hooks }, "aa100-alpha", "renamed");
    expect(r).toMatchObject({ ok: true, id: "aa100-renamed" });
    expect(await Bun.file(file("aa100-renamed")).exists()).toBe(true);
    expect(await Bun.file(file("aa100-alpha")).exists()).toBe(false);
    expect(await temps()).toEqual([]);
  });
});

// aa100-alpha is renamed; ab101 (parent), ac102 and ad103 (blockers) name it. ac102 is the one that fails.
async function seedReferrers(): Promise<Record<string, string>> {
  await seedThread(agents, "aa100-alpha", "Alpha");
  await seedThread(agents, "ab101-one", "One", { parent: "aa100-alpha" });
  await seedThread(agents, "ac102-two", "Two", { blockedBy: ["aa100-alpha"] });
  await seedThread(agents, "ad103-three", "Three", { blockedBy: ["aa100-alpha"] });
  const text: Record<string, string> = {};
  text["ab101-one"] = await withSuffix("ab101-one", "\r\n\r\n## Context\r\nfirst\r\n"); // no framing, CRLF body
  text["ac102-two"] = await withSuffix("ac102-two", "\n\r\n## Context\r\nsecond\r\n\r\n"); // one LF, then CRLF
  text["ad103-three"] = await withSuffix("ad103-three", "\n\n## Context\r\nthird"); // canonical framing, no final newline
  return text;
}

describe("later rewrites after a rename", () => {
  test("a failed rewrite warns, keeps earlier and later rewrites, and a tidy finishes the rest byte for byte", async () => {
    const original = await seedReferrers();
    const { hooks, attempted } = failTempWrites("ac102-two");
    const r = await renameThread({ ...env, hooks }, "aa100-alpha", "renamed");
    expect(r).toMatchObject({ ok: true, id: "aa100-renamed", from: "aa100-alpha", rewritten: 2 });
    expect(r.ok && r.warnings).toHaveLength(1);
    expect(r.ok && r.warnings[0]).toMatch(/^thread: could not update references in ac102-two \(thread: cannot write .*EIO: simulated write of ac102-two\); they still resolve by prefix$/);
    expect(attempted).toEqual(["aa100", "ab101", "ac102", "ad103"]);
    expect(await Bun.file(file("aa100-alpha")).exists()).toBe(false);
    expect(await bytes("ac102-two")).toBe(original["ac102-two"]);
    const { records, problems } = await loadThreads(agents);
    expect(problems).toEqual([]);
    expect(records.get("ab101-one")?.record.parent).toBe("aa100-renamed");
    expect(records.get("ad103-three")?.record.blocked_by).toEqual(["aa100-renamed"]);
    for (const id of ["ab101-one", "ad103-three"]) expect(suffixOf(await bytes(id))).toBe(suffixOf(original[id]));
    expect(await temps()).toEqual([]);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);

    const tidy = await tidyThreads(env);
    expect(tidy).toMatchObject({ ok: true, rewritten: 1, warnings: [] });
    expect((await loadThreads(agents)).records.get("ac102-two")?.record.blocked_by).toEqual(["aa100-renamed"]);
    expect(suffixOf(await bytes("ac102-two"))).toBe(suffixOf(original["ac102-two"]));
    expect(await tidyThreads(env)).toMatchObject({ ok: true, rewritten: 0, warnings: [] });
  });

  test("a record that changed since it was read warns too, without aborting", async () => {
    await seedReferrers();
    let first = true;
    const hooks: WriteHooks = { beforeRecheck: async () => { if (first) await rm(file("ab101-one")); first = false; } };
    const r = await renameThread({ ...env, hooks }, "aa100-alpha", "renamed");
    expect(r).toMatchObject({ ok: true, rewritten: 2 });
    expect(r.ok && r.warnings).toHaveLength(1);
    expect(r.ok && r.warnings[0]).toContain("could not update references in ab101-one (thread: ab101-one changed since it was read");
    expect(await temps()).toEqual([]);
  });
});

describe("tidy failures", () => {
  async function seedStale(): Promise<Record<string, string>> {
    const text = await seedReferrers();
    await cloneThread(agents, "aa100-alpha", "aa100-renamed");
    await rm(file("aa100-alpha"));
    return text;
  }

  test("a failed rewrite warns per record, the others are written, and a later tidy completes the work", async () => {
    const original = await seedStale();
    const { hooks, attempted } = failTempWrites("ac102-two");
    const r = await tidyThreads({ ...env, hooks });
    expect(r).toMatchObject({ ok: true, rewritten: 2 });
    expect(r.ok && r.warnings).toHaveLength(1);
    expect(r.ok && r.warnings[0]).toContain("could not update references in ac102-two (");
    expect(attempted).toEqual(["ab101", "ac102", "ad103"]);
    expect(await bytes("ac102-two")).toBe(original["ac102-two"]);
    expect(await tidyThreads(env)).toMatchObject({ ok: true, rewritten: 1, warnings: [] });
    const { records, problems } = await loadThreads(agents);
    expect(problems).toEqual([]);
    for (const id of ["ab101-one", "ac102-two", "ad103-three"]) expect(suffixOf(await bytes(id))).toBe(suffixOf(original[id]));
    expect(records.get("ac102-two")?.record.blocked_by).toEqual(["aa100-renamed"]);
    expect(await temps()).toEqual([]);
  });

  test("a tidy whose every rewrite fails reports each failure and rewrites nothing", async () => {
    const original = await seedStale();
    const { hooks } = failTempWrites("ab101-one", "ac102-two", "ad103-three");
    const r = await tidyThreads({ ...env, hooks });
    expect(r).toMatchObject({ ok: true, rewritten: 0 });
    expect(r.ok && r.warnings).toHaveLength(3);
    for (const id of Object.keys(original)) expect(await bytes(id)).toBe(original[id]);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
    expect(await tidyThreads(env)).toMatchObject({ ok: true, rewritten: 3 });
  });
});

describe("through the CLI", () => {
  const run = (argv: string[]) => captureLogs(() => main(["thread", ...argv, "--project", "proj"], fx.marrowHome, fx.toolRoot));
  const writable = process.getuid?.() !== 0; // a read-only directory does not stop root

  test.skipIf(!writable)("set with a read-only threads/ prints the notice first, then the path, exits 1, and a retry works", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    const before = await bytes("aa100-alpha");
    await chmod(path.join(agents, "threads"), 0o555);
    const r = await run(["set", "aa100-old", "--title", "Late"]);
    await chmod(path.join(agents, "threads"), 0o755);
    expect(r.code).toBe(1);
    expect(r.errLines[0]).toBe("thread: aa100-old is now aa100-alpha");
    expect(r.errLines[1]).toMatch(/^thread: cannot write .*\.tmp-aa100-alpha-.*(EACCES|EPERM)/);
    expect(r.outLines).toEqual([]);
    expect(await bytes("aa100-alpha")).toBe(before);
    expect((await run(["set", "aa100-alpha", "--title", "Late"])).code).toBe(0);
  });

  test.skipIf(!writable)("a tidy that rewrites nothing because of failures does not say there are no stale references", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    await seedThread(agents, "ab101-dep", "Dep", { blockedBy: ["aa100-alpha"] });
    await cloneThread(agents, "aa100-alpha", "aa100-renamed");
    await rm(file("aa100-alpha"));
    await chmod(path.join(agents, "threads"), 0o555);
    const r = await run(["tidy"]);
    await chmod(path.join(agents, "threads"), 0o755);
    expect(r.code).toBe(0);
    expect(r.outLines).toEqual(["no references updated (1 failed)"]);
    expect(r.errLines).toHaveLength(1);
    expect(r.errLines[0]).toContain("could not update references in ab101-dep (");
    const retry = await run(["tidy"]);
    expect(retry.outLines).toEqual(["updated references in 1 records"]);
    expect((await run(["tidy"])).outLines).toEqual(["no stale references"]);
  });
});
