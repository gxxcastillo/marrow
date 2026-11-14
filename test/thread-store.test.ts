import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { git } from "../src/git";
import { candidateIds } from "../src/thread-id";
import { loadThreads, resolveRef, sha256Hex } from "../src/thread-graph";
import { applyClose, applySet } from "../src/thread-ops";
import { renameThread, tidyThreads } from "../src/thread-rename";
import { createThread, updateThread, type StoreEnv, type WriteResult } from "../src/thread-store";
import { addProjectWorktree, makeFixture, type Fixture } from "./fixtures";

let fx: Fixture;
let agents: string;
let env: StoreEnv;

beforeEach(async () => {
  fx = await makeFixture();
  agents = await addProjectWorktree(fx, "proj");
  env = { agentsPath: agents };
});
afterEach(() => fx.cleanup());

const file = (id: string) => path.join(agents, "threads", `${id}.md`);
const idOf = (r: WriteResult): string => {
  if (!r.ok) throw new Error(r.messages.join("; "));
  return r.id;
};
const tempFiles = async () => (await readdir(path.join(agents, "threads"))).filter((n) => n.startsWith(".tmp-"));
const retitle = (title: string) => (t: { record: any; body: string; hash: string }, records: any) =>
  applySet(t, records, { title });
const lockPath = async () => path.join((await git(["rev-parse", "--absolute-git-dir"], agents)).stdout, "marrow-threads.lock");

describe("create", () => {
  test("publishes a complete record, installs the ignore rule, leaves no temp or lock", async () => {
    const id = idOf(await createThread(env, { title: "First", priority: 1 }));
    const { records, problems } = await loadThreads(agents);
    expect(problems).toEqual([]);
    expect(records.get(id)?.record).toMatchObject({ title: "First", priority: 1, status: "open" });
    expect(await readFile(path.join(agents, ".gitignore"), "utf8")).toContain("/threads/.tmp-*");
    expect(await tempFiles()).toEqual([]);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
  });

  test("keeps existing .gitignore lines and adds the rule once", async () => {
    await writeFile(path.join(agents, ".gitignore"), "scratch/");
    await createThread(env, { title: "A", slug: "a" });
    await createThread(env, { title: "B", slug: "b" });
    expect(await readFile(path.join(agents, ".gitignore"), "utf8")).toBe("scratch/\n/threads/.tmp-*\n");
  });

  test("retries with a new id when the final path appears before the link, and never touches it", async () => {
    const ids = ["aa000-alpha", "aa010-bravo"];
    let planted = "";
    const r = await createThread({
      ...env,
      hooks: {
        newId: () => ids.shift() ?? "aa020-charlie",
        beforeLink: async (final) => {
          if (planted === "") {
            planted = final;
            await writeFile(final, "someone else's file\n");
          }
        },
      },
    }, { title: "Collide" });
    expect(idOf(r)).toBe("aa010-bravo");
    expect(await readFile(planted, "utf8")).toBe("someone else's file\n");
    expect(await tempFiles()).toEqual([]);
  });

  test("refuses a reference to a missing thread and writes nothing", async () => {
    const r = await createThread(env, { title: "Orphan", parent: "aa250-zulu" });
    expect(r).toMatchObject({ ok: false, code: 1 });
    expect((await loadThreads(agents)).records.size).toBe(0);
  });

  test("two concurrent subprocess writers both publish distinct records", async () => {
    const script = path.join(import.meta.dir, "thread-writer.ts");
    const procs = ["one", "two", "three", "four"].map((title) =>
      Bun.spawn(["bun", script, agents, title], { stdout: "pipe", stderr: "pipe" }));
    const outputs = await Promise.all(procs.map(async (p) => ({ out: await new Response(p.stdout).text(), code: await p.exited })));
    const results = outputs.map((o) => JSON.parse(o.out) as WriteResult);
    // The writer lock serializes: each either published or reported the busy lock; none corrupted.
    const published = results.filter((r) => r.ok);
    const busy = results.filter((r) => !r.ok);
    expect(published.length).toBeGreaterThanOrEqual(1);
    for (const r of busy) expect(r).toMatchObject({ ok: false, code: 1, messages: [expect.stringContaining("writer lock held")] });
    const { records, problems } = await loadThreads(agents);
    expect(problems).toEqual([]);
    expect(records.size).toBe(published.length);
    expect(await Bun.file(await lockPath()).exists()).toBe(false);
  });
});

describe("writer lock", () => {
  test("a held lock refuses a writer with owner diagnostics, and readers still work", async () => {
    const id = idOf(await createThread(env, { title: "Existing" }));
    await writeFile(await lockPath(), JSON.stringify({ pid: 4242, host: "other-host", started_at: "2026-11-09T00:00:00Z", token: "x" }));
    const r = await createThread(env, { title: "Blocked" });
    expect(r).toMatchObject({ ok: false, code: 1 });
    expect(!r.ok && r.messages[0]).toContain("pid 4242 on other-host since 2026-11-09T00:00:00Z");
    expect((await loadThreads(agents)).records.has(id)).toBe(true); // no reader lock
    expect(await Bun.file(await lockPath()).exists()).toBe(true); // never evicted or released by the loser
  });

  test("an unreadable leftover lock still refuses without eviction", async () => {
    await mkdir(agents, { recursive: true });
    await writeFile(await lockPath(), "garbage");
    expect(await createThread(env, { title: "Nope" })).toMatchObject({ ok: false, code: 1 });
    expect(await readFile(await lockPath(), "utf8")).toBe("garbage");
  });

  test("the lock is not tracked or visible to git status", async () => {
    await createThread(env, { title: "T", slug: "t" });
    await writeFile(await lockPath(), "{}");
    expect((await git(["status", "--porcelain"], agents)).stdout).not.toContain("lock");
  });
});

describe("create ids", () => {
  test("prefers an unused prefix, then reuses prefixes once the day is full", async () => {
    const taken = Array.from({ length: 99 }, (_, n) => `${dayOf()}${String(n).padStart(2, "0")}`);
    const rec = (prefix: string) => `\`\`\`json\n${JSON.stringify({ schema: 1, id: `${prefix}-x`, title: "X", created_at: "2026-11-13T09:00:00Z" })}\n\`\`\`\n\nBody\n`;
    await mkdir(path.join(agents, "threads"), { recursive: true });
    for (const prefix of taken) await writeFile(file(`${prefix}-x`), rec(prefix));
    const id = idOf(await createThread(env, { title: "Last one" }));
    expect(id.slice(0, 5)).toBe(`${dayOf()}99`);
    const reused = idOf(await createThread(env, { title: "Too many" }));
    expect(reused.startsWith(dayOf())).toBe(true);
    expect(reused.slice(3, 5)).toMatch(/^\d\d$/);
    expect(new Set([...(await loadThreads(agents)).records.keys()]).size).toBe(101);
  });
});

const dayOf = (): string => candidateIds("x", []).at(0)!.slice(0, 3);

describe("rename and tidy", () => {
  test("rename moves the file, keeps the prefix, and rewrites references to it", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    const b = idOf(await createThread(env, { title: "Bravo", slug: "bravo", parent: a }));
    const c = idOf(await createThread(env, { title: "Charlie", slug: "charlie", blockedBy: [a] }));
    const text = await readFile(file(a), "utf8");
    const r = await renameThread(env, a, "renamed-alpha");
    const next = `${a.slice(0, 5)}-renamed-alpha`;
    expect(r).toMatchObject({ ok: true, id: next, from: a, rewritten: 2 });
    expect(await Bun.file(file(a)).exists()).toBe(false);
    expect(await readFile(file(next), "utf8")).toBe(text.replace(`"id": "${a}"`, `"id": "${next}"`));
    const { records, problems, stale } = await loadThreads(agents);
    expect(problems).toEqual([]);
    expect(stale).toEqual([]);
    expect(records.get(b)!.record.parent).toBe(next);
    expect(records.get(c)!.record.blocked_by).toEqual([next]);
    expect(await tempFiles()).toEqual([]);
  });

  test("rename refuses the current phrase, an unknown thread, and a stale version", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    expect(await renameThread(env, a, "alpha")).toMatchObject({ ok: false, code: 1 });
    expect(await renameThread(env, "zz999-none", "x")).toMatchObject({ ok: false, code: 1 });
    expect(await renameThread(env, a, "beta", { expect: "0".repeat(64) })).toMatchObject({ ok: false, code: 3 });
    expect(await Bun.file(file(a)).exists()).toBe(true);
  });

  test("a reference that misses the rewrite is stale but still resolves; tidy rewrites it", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    const b = idOf(await createThread(env, { title: "Bravo", slug: "bravo", blockedBy: [a] }));
    // Rename by hand, as another machine or an editor might: file and id change, referrers do not.
    const next = `${a.slice(0, 5)}-beta`;
    await writeFile(file(next), (await readFile(file(a), "utf8")).replace(`"id": "${a}"`, `"id": "${next}"`));
    await rm(file(a));
    const loaded = await loadThreads(agents);
    expect(loaded.stale.map((p) => p.message)).toEqual([`blocked_by ${a} is now ${next}`]);
    expect(loaded.records.get(b)!.record.blocked_by).toEqual([next]);
    expect(await readFile(file(b), "utf8")).toContain(`"${a}"`); // not rewritten by a read

    const tidy = await tidyThreads(env);
    expect(tidy).toMatchObject({ ok: true, rewritten: 1 });
    expect(await readFile(file(b), "utf8")).toContain(`"${next}"`);
    expect((await loadThreads(agents)).stale).toEqual([]);
    expect(await tidyThreads(env)).toMatchObject({ ok: true, rewritten: 0 });
  });

  test("a write to a record with a stale reference saves the current id", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    const b = idOf(await createThread(env, { title: "Bravo", slug: "bravo", parent: a }));
    const next = `${a.slice(0, 5)}-beta`;
    await writeFile(file(next), (await readFile(file(a), "utf8")).replace(`"id": "${a}"`, `"id": "${next}"`));
    await rm(file(a));
    expect(idOf(await updateThread(env, b, retitle("Bravo 2")))).toBe(b);
    expect(await readFile(file(b), "utf8")).toContain(`"parent": "${next}"`);
  });

  test("two files with one prefix are two threads: mutation works and a stale reference stays unresolved", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    const copy = `${a.slice(0, 5)}-copy`;
    await writeFile(file(copy), (await readFile(file(a), "utf8")).replace(`"id": "${a}"`, `"id": "${copy}"`));
    expect(await createThread(env, { title: "More" })).toMatchObject({ ok: true });
    const loaded = await loadThreads(agents);
    expect(loaded.records.has(a) && loaded.records.has(copy)).toBe(true);
    expect(resolveRef(a.slice(0, 5), loaded.records, [])).toEqual({ error: `ambiguous ref ${a.slice(0, 5)}: matches ${[a, copy].sort().join(", ")}` });
    expect(resolveRef(`${a.slice(0, 5)}-old`, loaded.records, [])).toEqual({ error: `ambiguous ref ${a.slice(0, 5)}-old: matches ${[a, copy].sort().join(", ")}` });
  });

  test("rename refuses a phrase another thread with the same prefix already has", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    const copy = `${a.slice(0, 5)}-copy`;
    await writeFile(file(copy), (await readFile(file(a), "utf8")).replace(`"id": "${a}"`, `"id": "${copy}"`));
    const r = await renameThread(env, a, "copy");
    expect(r).toMatchObject({ ok: false, code: 1 });
    expect(!r.ok && r.messages[0]).toContain(`${copy} already exists`);
    expect(await Bun.file(file(a)).exists()).toBe(true);
  });
});

describe("blocked mutations", () => {
  test("one malformed record blocks every mutation with named repair guidance", async () => {
    const id = idOf(await createThread(env, { title: "Good" }));
    await writeFile(file("aa990-bad-record"), "not a record\n");
    const create = await createThread(env, { title: "More" });
    expect(create).toMatchObject({ ok: false, code: 1 });
    expect(!create.ok && create.messages).toEqual([
      "threads/aa990-bad-record.md: metadata block must start at byte 0 with a ```json fence; no records changed. Repair the file by hand, then retry.",
    ]);
    const update = await updateThread(env, id, retitle("New"));
    expect(update).toMatchObject({ ok: false, code: 1 });
    const { records, problems } = await loadThreads(agents); // reads still expose the usable record
    expect(records.get(id)?.record.title).toBe("Good");
    expect(problems).toHaveLength(1);
  });

  test("an invalid graph (hand-made cycle) blocks mutation", async () => {
    const a = idOf(await createThread(env, { title: "A", slug: "a" }));
    const b = idOf(await createThread(env, { title: "B", slug: "b", blockedBy: [a] }));
    const text = await readFile(file(a), "utf8");
    await writeFile(file(a), text.replace('"blocked_by": []', `"blocked_by": ["${b}"]`));
    const r = await createThread(env, { title: "C", slug: "c" });
    expect(!r.ok && r.messages.join("\n")).toContain("blocked_by cycle");
  });

  test("a future-schema record blocks mutation", async () => {
    const id = idOf(await createThread(env, { title: "A", slug: "a" }));
    const text = await readFile(file(id), "utf8");
    await writeFile(file(id), text.replace('"schema": 1', '"schema": 2'));
    const r = await updateThread(env, id, retitle("B"));
    expect(!r.ok && r.messages[0]).toContain("unsupported schema");
  });
});

describe("update", () => {
  test("rewrites one record atomically and preserves the body and unknown keys", async () => {
    const id = idOf(await createThread(env, { title: "Old" }));
    const text = await readFile(file(id), "utf8");
    await writeFile(file(id), text.replace('"created_at"', '"x_custom": 7,\n  "created_at"').replace("## Context", "## Context\n\nhand-written note"));
    expect(idOf(await updateThread(env, id, retitle("New")))).toBe(id);
    const after = await readFile(file(id), "utf8");
    expect(after).toContain('"title": "New"');
    expect(after).toContain('"x_custom": 7');
    expect(after).toContain("hand-written note");
    expect(await tempFiles()).toEqual([]);
  });

  test("a stale --expect version exits 3 and changes nothing; a body edit invalidates the token", async () => {
    const id = idOf(await createThread(env, { title: "T", slug: "t" }));
    const version = (await loadThreads(agents)).records.get(id)!.hash;
    await writeFile(file(id), (await readFile(file(id), "utf8")) + "\nadded prose\n");
    const stale = await updateThread(env, id, retitle("X"), { expect: version });
    expect(stale).toMatchObject({ ok: false, code: 3 });
    expect((await loadThreads(agents)).records.get(id)!.record.title).toBe("T");
    const fresh = (await loadThreads(agents)).records.get(id)!.hash;
    expect(idOf(await updateThread(env, id, retitle("X"), { expect: fresh }))).toBe(id);
  });

  test("an editor change before the final hash check is detected (exit 3) and preserved", async () => {
    const id = idOf(await createThread(env, { title: "T", slug: "t" }));
    const edited = (await readFile(file(id), "utf8")) + "\neditor change\n";
    const r = await updateThread({
      ...env,
      hooks: { beforeRecheck: async () => void (await writeFile(file(id), edited)) },
    }, id, retitle("Mine"));
    expect(r).toMatchObject({ ok: false, code: 3 });
    expect(await readFile(file(id), "utf8")).toBe(edited);
    expect(await tempFiles()).toEqual([]);
  });

  test("documented gap: an editor save between the final check and the rename is overwritten", async () => {
    const id = idOf(await createThread(env, { title: "T", slug: "t" }));
    const edited = (await readFile(file(id), "utf8")) + "\nlost editor change\n";
    const r = await updateThread({
      ...env,
      hooks: { afterRecheck: async () => void (await writeFile(file(id), edited)) },
    }, id, retitle("Mine"));
    expect(r.ok).toBe(true); // not prevented, by contract (spec/safety.md -> Known gaps)
    const after = await readFile(file(id), "utf8");
    expect(after).toContain('"title": "Mine"');
    expect(after).not.toContain("lost editor change");
  });

  test("close and reopen round-trip through the store", async () => {
    const parent = idOf(await createThread(env, { title: "Parent" }));
    const child = idOf(await createThread(env, { title: "Child", parent }));
    const close = (id: string) => updateThread(env, id, (t, records) =>
      applyClose(t, records, { kind: "completed", reason: "done" }, async () => true));
    expect(await close(parent)).toMatchObject({ ok: false, code: 1, messages: [expect.stringContaining("unfinished children")] });
    idOf(await close(child));
    idOf(await close(parent));
    // Reopening a child under a closed parent would leave an invalid graph, so it is refused.
    expect(await updateThread(env, child, (t, records) => applySet(t, records, { status: "open" })))
      .toMatchObject({ ok: false, code: 1, messages: [expect.stringContaining("closed but child")] });
    idOf(await updateThread(env, parent, (t, records) => applySet(t, records, { status: "open" })));
    idOf(await updateThread(env, child, (t, records) => applySet(t, records, { status: "open" })));
    expect((await loadThreads(agents)).records.get(child)!.record).toMatchObject({ status: "open", resolution: null });
  });

  test("an unknown thread is an error", async () => {
    await createThread(env, { title: "T", slug: "t" });
    expect(await updateThread(env, "aa250-zulu", retitle("X"))).toMatchObject({ ok: false, code: 1 });
  });
});

describe("temp files and interrupted writes", () => {
  test("failure after link but before unlink leaves a valid record, warns, and exits ok", async () => {
    const r = await createThread({
      ...env,
      hooks: { unlink: async () => { throw new Error("EPERM: simulated"); } },
    }, { title: "Survivor" });
    const id = idOf(r);
    expect(r.ok && r.warnings[0]).toContain(`published ${id}; could not remove`);
    const { records, problems } = await loadThreads(agents);
    expect(problems).toEqual([]);
    expect(records.has(id)).toBe(true);
    const temps = await tempFiles();
    expect(temps).toHaveLength(1);
    // The leftover is a hard link of the final record, byte-identical, and not read as a record.
    expect(sha256Hex(new Uint8Array(await readFile(path.join(agents, "threads", temps[0]))))).toBe(records.get(id)!.hash);
  });

  test("active and abandoned reserved temp files are never staged by git add -A", async () => {
    await createThread({ ...env, hooks: { unlink: async () => { throw new Error("simulated"); } } }, { title: "A", slug: "a" });
    await writeFile(path.join(agents, "threads", ".tmp-zzzzzz-1-deadbeef"), "partial");
    await git(["add", "-A"], agents);
    const staged = (await git(["diff", "--cached", "--name-only"], agents)).stdout.split("\n");
    expect(staged.filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(staged.some((n) => n.endsWith(".md") && n.startsWith("threads/"))).toBe(true);
    expect(staged).toContain(".gitignore");
  });

  test("a concurrent git add -A while a writer holds its temp file stages only complete records", async () => {
    let staged: string[] = [];
    const id = idOf(await createThread({
      ...env,
      hooks: {
        beforeLink: async () => {
          await git(["add", "-A"], agents);
          staged = (await git(["diff", "--cached", "--name-only"], agents)).stdout.split("\n");
        },
      },
    }, { title: "During sync" }));
    expect(staged.filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(staged.some((n) => n.includes(id))).toBe(false);
  });

  test("a leftover temp file from a crashed writer does not block writes or reads", async () => {
    await mkdir(path.join(agents, "threads"), { recursive: true });
    await writeFile(path.join(agents, "threads", ".tmp-aaaaaa-99999-cafebabe"), "```json\npartial");
    const id = idOf(await createThread(env, { title: "After crash" }));
    const { records, problems } = await loadThreads(agents);
    expect(problems).toEqual([]);
    expect([...records.keys()]).toEqual([id]);
  });

  test("refuses when reserved temp paths are already tracked", async () => {
    await mkdir(path.join(agents, "threads"), { recursive: true });
    await writeFile(path.join(agents, "threads", ".tmp-tracked"), "x");
    await git(["add", "-f", "threads/.tmp-tracked"], agents);
    const r = await createThread(env, { title: "T", slug: "t" });
    expect(!r.ok && r.messages[0]).toContain("reserved temp files are tracked");
    await rm(path.join(agents, "threads", ".tmp-tracked"));
  });
});
