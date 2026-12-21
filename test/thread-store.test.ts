import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { git } from "../src/git";
import { candidateIds } from "../src/thread-id";
import { loadThreads, resolveRef, sha256Hex, type Loaded } from "../src/thread-graph";
import { applyClose, applySet, blockerConflict } from "../src/thread-ops";
import { renameThread, tidyThreads } from "../src/thread-rename";
import { createThread, updateThread, type StoreEnv, type WriteResult } from "../src/thread-store";
import { addProjectWorktree, makeFixture, type Fixture } from "./fixtures";
import { cloneThread, footprint, seedThread } from "./thread-seed";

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
const retitle = (title: string) => (t: Loaded, records: any) =>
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
    await cloneThread(agents, a, next);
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
    await cloneThread(agents, a, next);
    await rm(file(a));
    expect(idOf(await updateThread(env, b, retitle("Bravo 2")))).toBe(b);
    expect(await readFile(file(b), "utf8")).toContain(`"parent": "${next}"`);
  });

  test("two files with one prefix are two threads: mutation works and a stale reference stays unresolved", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    const copy = `${a.slice(0, 5)}-copy`;
    await cloneThread(agents, a, copy);
    expect(await createThread(env, { title: "More" })).toMatchObject({ ok: true });
    const loaded = await loadThreads(agents);
    expect(loaded.records.has(a) && loaded.records.has(copy)).toBe(true);
    expect(resolveRef(a.slice(0, 5), loaded.records, [])).toEqual({ error: `ambiguous ref ${a.slice(0, 5)}: matches ${[a, copy].sort().join(", ")}` });
    expect(resolveRef(`${a.slice(0, 5)}-old`, loaded.records, [])).toEqual({ error: `ambiguous ref ${a.slice(0, 5)}-old: matches ${[a, copy].sort().join(", ")}` });
  });

  test("rename refuses a phrase another thread with the same prefix already has", async () => {
    const a = idOf(await createThread(env, { title: "Alpha", slug: "alpha" }));
    const copy = `${a.slice(0, 5)}-copy`;
    await cloneThread(agents, a, copy);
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

  test("stale rename and stale update share one retry advice", async () => {
    const id = idOf(await createThread(env, { title: "T", slug: "t" }));
    const zeros = "0".repeat(64);
    const update = await updateThread(env, id, retitle("X"), { expect: zeros });
    const renamed = await renameThread(env, id, "other", { expect: zeros });
    expect(update).toMatchObject({ ok: false, code: 3 });
    expect(renamed).toEqual(update);
    expect(!update.ok && update.messages[0]).toContain("retry if the change still applies");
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

// Records seeded with a hand-chosen suffix (everything after the closing fence).
const suffixOf = (text: string): string => text.slice(text.indexOf("\n```") + 4);
async function seedFramed(id: string, suffix: string, seed: Parameters<typeof seedThread>[3] = {}): Promise<void> {
  const text = await readFile(await seedThread(agents, id, id, seed), "utf8");
  await writeFile(file(id), text.slice(0, text.indexOf("\n```") + 4) + suffix);
}
const SUFFIXES = ["", "\n", "\n\n", "\n\n\n\nBody", "\nBody, no blank line\n", "\n\nCaf\u00e9 \u65e5\u672c\n\n```json\n{}\n```\n\n\n"];

describe("framing after the fence survives rewrites", () => {
  test.each(SUFFIXES)("set, close and reopen change only the metadata block (suffix %j)", async (suffix) => {
    await seedFramed("aa010-alpha", suffix);
    const before = await readFile(file("aa010-alpha"), "utf8");
    idOf(await updateThread(env, "aa010-alpha", (t, records) => applySet(t, records, { title: "Changed", priority: 0 })));
    const set = await readFile(file("aa010-alpha"), "utf8");
    expect(set).not.toBe(before);
    expect(suffixOf(set)).toBe(suffix);
    idOf(await updateThread(env, "aa010-alpha", (t, records) => applyClose(t, records, { kind: "completed", reason: "done" }, async () => true)));
    const closed = await readFile(file("aa010-alpha"), "utf8");
    expect(closed).toContain('"status": "closed"');
    expect(suffixOf(closed)).toBe(suffix);
    idOf(await updateThread(env, "aa010-alpha", (t, records) => applySet(t, records, { status: "open" })));
    expect(suffixOf(await readFile(file("aa010-alpha"), "utf8"))).toBe(suffix);
  });

  test("rename keeps the target's suffix and each rewritten dependent's own suffix", async () => {
    await seedFramed("aa010-alpha", "\nno blank line, no final newline");
    await seedFramed("aa020-bravo", "\n\n\n\nspaced\n\n\n", { parent: "aa010-alpha" });
    await seedFramed("aa030-charlie", "", { blockedBy: ["aa010-alpha"] });
    const bravo = await readFile(file("aa020-bravo"), "utf8");
    const r = await renameThread(env, "aa010-alpha", "renamed");
    expect(r).toMatchObject({ ok: true, id: "aa010-renamed", rewritten: 2 });
    expect(suffixOf(await readFile(file("aa010-renamed"), "utf8"))).toBe("\nno blank line, no final newline");
    const after = await readFile(file("aa020-bravo"), "utf8");
    expect(after).toBe(bravo.replace('"parent": "aa010-alpha"', '"parent": "aa010-renamed"'));
    expect(suffixOf(await readFile(file("aa030-charlie"), "utf8"))).toBe("");
  });

  test("tidy rewrites a stale reference and keeps the record's suffix", async () => {
    await seedFramed("aa010-alpha", "\n\nx\n");
    await seedFramed("aa020-bravo", "\n\n\n\nkept\n\n", { blockedBy: ["aa010-alpha"] });
    await rm(file("aa010-alpha"));
    await seedFramed("aa010-beta", "\nz");
    const bravo = await readFile(file("aa020-bravo"), "utf8");
    expect(await tidyThreads(env)).toMatchObject({ ok: true, rewritten: 1 });
    expect(await readFile(file("aa020-bravo"), "utf8")).toBe(bravo.replace('"aa010-alpha"', '"aa010-beta"'));
  });

  test("a write that heals a stale reference keeps the suffix", async () => {
    await seedFramed("aa020-bravo", "\n\n\nkept", { parent: "aa010-alpha" });
    await seedFramed("aa010-beta", "");
    idOf(await updateThread(env, "aa020-bravo", retitle("Again")));
    const text = await readFile(file("aa020-bravo"), "utf8");
    expect(text).toContain('"parent": "aa010-beta"');
    expect(suffixOf(text)).toBe("\n\n\nkept");
  });

  test.each(SUFFIXES)("a semantic no-op on canonical metadata keeps the file bytes and hash (suffix %j)", async (suffix) => {
    await seedFramed("aa010-alpha", suffix);
    const before = await readFile(file("aa010-alpha"), "utf8");
    const hash = (await loadThreads(agents)).records.get("aa010-alpha")!.hash;
    idOf(await updateThread(env, "aa010-alpha", (t, records) => applySet(t, records, { title: "aa010-alpha" }), { expect: hash }));
    expect(await readFile(file("aa010-alpha"), "utf8")).toBe(before);
    expect((await loadThreads(agents)).records.get("aa010-alpha")!.hash).toBe(hash);
    expect(await tempFiles()).toEqual([]);
  });

  test("a real change invalidates an old --expect token, including a change to the suffix alone", async () => {
    await seedFramed("aa010-alpha", "\n\nBody\n");
    const old = (await loadThreads(agents)).records.get("aa010-alpha")!.hash;
    idOf(await updateThread(env, "aa010-alpha", retitle("Changed"), { expect: old }));
    expect(await updateThread(env, "aa010-alpha", retitle("Again"), { expect: old })).toMatchObject({ ok: false, code: 3 });
    const mid = (await loadThreads(agents)).records.get("aa010-alpha")!.hash;
    await writeFile(file("aa010-alpha"), (await readFile(file("aa010-alpha"), "utf8")).replace(/\n+$/, "\n\n\n"));
    expect(await updateThread(env, "aa010-alpha", retitle("Again"), { expect: mid })).toMatchObject({ ok: false, code: 3 });
  });

  test("non-canonical metadata is rewritten canonically with its suffix untouched", async () => {
    const compact = JSON.stringify({ schema: 1, id: "aa010-alpha", title: "A", created_at: "2026-11-13T09:00:00Z" });
    await mkdir(path.join(agents, "threads"), { recursive: true });
    await writeFile(file("aa010-alpha"), `\`\`\`json\n${compact}\n\`\`\`\nBody\n\n\n`);
    idOf(await updateThread(env, "aa010-alpha", retitle("B")));
    const text = await readFile(file("aa010-alpha"), "utf8");
    expect(text).toContain('  "title": "B",');
    expect(suffixOf(text)).toBe("\nBody\n\n\n");
  });

  test("new records use the canonical blank-line separator", async () => {
    const id = idOf(await createThread(env, { title: "Fresh" }));
    expect(suffixOf(await readFile(file(id), "utf8"))).toBe("\n\n## Context\n");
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

// Protocol steps 3 and 4 (spec/cli.md -> thread -> Write protocol): nothing is prepared until the
// operation has been validated, so a rejected operation leaves the project as it found it.
const RULE = "/threads/.tmp-*";
const IGNORE_STATES: Array<[string, string | null, string]> = [
  ["no .gitignore", null, `${RULE}\n`],
  ["custom .gitignore with a final newline", "scratch/\nnotes.md\n", `scratch/\nnotes.md\n${RULE}\n`],
  ["custom .gitignore without a final newline", "scratch/", `scratch/\n${RULE}\n`],
];
const start = async (gitignore: string | null) => {
  if (gitignore !== null) await writeFile(path.join(agents, ".gitignore"), gitignore);
};
const seedGraph = async () => {
  await seedThread(agents, "aa100-alpha");
  await seedThread(agents, "ab101-child", "Child", { parent: "aa100-alpha" });
  await seedThread(agents, "ac102-closed", "Closed", { status: "closed" });
  await seedThread(agents, "ad103-user", "User", { userBlocker: "ask" });
  await seedThread(agents, "ba200-other", "Other");
  await seedThread(agents, "ae104-twin", "Twin");
  await seedThread(agents, "ae104-twin2", "Twin two");
  await seedThread(agents, "af105-stop", "The of a");
};
const noExpect = "0".repeat(64);
const setOp = (change: Parameters<typeof applySet>[2]) => (t: any, records: any) => applySet(t, records, change);
const closeOp = (t: any, records: any) => applyClose(t, records, { kind: "completed", reason: "done" }, async () => true);
const blockerRefs = { addBlockers: ["aa100"], removeBlockers: ["aa100-alpha"] };
const conflictCheck = (r: { addBlockers: string[]; removeBlockers: string[] }) => blockerConflict(r.addBlockers, r.removeBlockers);

const REJECTIONS: Array<[string, () => Promise<WriteResult>, 1 | 2 | 3]> = [
  ["create with an unknown parent", () => createThread(env, { title: "X", parent: "zz999-none" }), 1],
  ["create with an ambiguous parent prefix", () => createThread(env, { title: "X", parent: "ae104" }), 1],
  ["create with an unknown blocker", () => createThread(env, { title: "X", blockedBy: ["zz999-none"] }), 1],
  ["create with every candidate id taken", () => createThread({ ...env, hooks: { newId: () => "aa100-alpha" } }, { title: "X" }), 1],
  ["update of an unknown thread", () => updateThread(env, "zz999-none", setOp({ title: "X" })), 1],
  ["update of an ambiguous prefix", () => updateThread(env, "ae104", setOp({ title: "X" })), 1],
  ["update with a stale --expect", () => updateThread(env, "ba200-other", setOp({ title: "X" }), { expect: noExpect }), 3],
  ["entering active with a user blocker", () => updateThread(env, "ad103-user", setOp({ status: "active" })), 1],
  ["set --status closed", () => updateThread(env, "ba200-other", setOp({ status: "closed" })), 2],
  ["closing a thread with an unfinished child", () => updateThread(env, "aa100-alpha", closeOp), 1],
  ["closing a closed thread", () => updateThread(env, "ac102-closed", closeOp), 1],
  ["removing an absent blocker", () => updateThread(env, "ba200-other", setOp({ removeBlockers: ["aa100-alpha"] })), 1],
  ["a blocker named to add and to remove", () => updateThread(env, "ba200-other", () => { throw new Error("not reached"); }, { refs: blockerRefs, check: conflictCheck }), 2],
  ["a blocker conflict with a stale --expect", () => updateThread(env, "ba200-other", () => { throw new Error("not reached"); }, { refs: blockerRefs, check: conflictCheck, expect: noExpect }), 2],
  ["a proposed parent cycle", () => updateThread(env, "aa100-alpha", (t, records, refs) => applySet(t, records, { parent: refs.parent[0] }), { refs: { parent: ["ab101-child"] } }), 1],
  ["rename of an unknown thread", () => renameThread(env, "zz999-none", "x"), 1],
  ["rename to the current phrase", () => renameThread(env, "aa100-alpha", "alpha"), 1],
  ["rename onto an existing id", () => renameThread(env, "ae104-twin", "twin2"), 1],
  ["rename with a stale --expect", () => renameThread(env, "aa100-alpha", "beta", { expect: noExpect }), 3],
  ["rename of a title with no usable phrase", () => renameThread(env, "af105-stop", undefined), 2],
];

describe("validation before preparation", () => {
  for (const [label, gitignore] of IGNORE_STATES) {
    test(`rejected operations leave ${label} and the records untouched`, async () => {
      await seedGraph();
      await start(gitignore);
      const before = await footprint(agents);
      for (const [name, run, code] of REJECTIONS) {
        const r = await run();
        expect({ name, ok: r.ok, code: r.ok ? 0 : r.code }).toEqual({ name, ok: false, code });
        expect({ name, ...(await footprint(agents)) }).toEqual({ name, ...before });
      }
      expect(await Bun.file(await lockPath()).exists()).toBe(false);
    });

    test(`a no-op tidy succeeds without installing the rule over ${label}`, async () => {
      await seedGraph();
      await start(gitignore);
      const before = await footprint(agents);
      expect(await tidyThreads(env)).toMatchObject({ ok: true, rewritten: 0 });
      expect(await footprint(agents)).toEqual(before);
    });

    test(`the first successful write installs the rule once over ${label}`, async () => {
      await seedGraph();
      await start(gitignore);
      const installed = gitignore === null ? `${RULE}\n` : `${gitignore}${gitignore.endsWith("\n") ? "" : "\n"}${RULE}\n`;
      idOf(await updateThread(env, "ba200-other", retitle("Retitled")));
      expect(await readFile(path.join(agents, ".gitignore"), "utf8")).toBe(installed);
      idOf(await createThread(env, { title: "More", slug: "more" }));
      idOf(await renameThread(env, "ba200-other", "renamed-other"));
      expect(await readFile(path.join(agents, ".gitignore"), "utf8")).toBe(installed);
    });
  }

  test("an invalid first create does not create threads/ or .gitignore", async () => {
    const before = await footprint(agents);
    expect(before).toEqual({ gitignore: null, threads: null });
    expect(await createThread(env, { title: "Orphan", parent: "aa250-zulu" })).toMatchObject({ ok: false, code: 1 });
    expect(await createThread({ ...env, hooks: { newId: () => "!bad" } }, { title: "X" })).toMatchObject({ ok: false, code: 1 });
    expect(await footprint(agents)).toEqual(before);
  });

  test("malformed records and invalid graphs leave the footprint untouched for every verb", async () => {
    await seedGraph();
    const bad = path.join(agents, "threads", "aa990-bad-record.md");
    const attempts: Array<() => Promise<WriteResult>> = [
      () => createThread(env, { title: "X" }), () => updateThread(env, "ba200-other", setOp({ title: "X" })),
      () => renameThread(env, "ba200-other", "x"), () => tidyThreads(env),
    ];
    await writeFile(bad, "not a record\n");
    const before = await footprint(agents);
    for (const attempt of attempts) {
      const r = await attempt();
      expect(!r.ok && r.messages.join("\n")).toContain("aa990-bad-record.md: metadata block must start");
    }
    expect(await footprint(agents)).toEqual(before);

    await rm(bad);
    await seedThread(agents, "ag106-loop-a", "Loop A", { blockedBy: ["ah107-loop-b"] });
    await seedThread(agents, "ah107-loop-b", "Loop B", { blockedBy: ["ag106-loop-a"] });
    const cyclic = await footprint(agents);
    for (const attempt of attempts) {
      const r = await attempt();
      expect(!r.ok && r.messages.join("\n")).toContain("cycle");
    }
    expect(await footprint(agents)).toEqual(cyclic);
  });

  test("validation completes before preparation: the hook sees the project unchanged, then the rule lands", async () => {
    await seedGraph();
    const before = await footprint(agents);
    let seen: unknown = null;
    const hooks = { beforePrepare: async () => void (seen = await footprint(agents)) };
    idOf(await updateThread({ ...env, hooks }, "ba200-other", retitle("Late")));
    expect(seen).toEqual(before);
    expect((await footprint(agents)).gitignore).toBe(`${RULE}\n`);
  });

  test("a rename with several referrers and a tidy prepare once per mutation", async () => {
    await seedThread(agents, "aa100-alpha");
    await seedThread(agents, "ab101-one", "One", { parent: "aa100-alpha" });
    await seedThread(agents, "ac102-two", "Two", { blockedBy: ["aa100-alpha"] });
    let prepared = 0;
    const hooks = { beforePrepare: async () => void prepared++ };
    expect(await renameThread({ ...env, hooks }, "aa100-alpha", "renamed")).toMatchObject({ ok: true, rewritten: 2 });
    expect(prepared).toBe(1);

    const next = "aa100-other";
    await cloneThread(agents, "aa100-renamed", next);
    await rm(file("aa100-renamed"));
    prepared = 0;
    expect(await tidyThreads({ ...env, hooks })).toMatchObject({ ok: true, rewritten: 2 });
    expect(prepared).toBe(1);
  });

  test("a stale reference makes tidy install the rule on its first write", async () => {
    await seedThread(agents, "aa100-alpha");
    await seedThread(agents, "ab101-dep", "Dep", { blockedBy: ["aa100-alpha"] });
    await rm(file("aa100-alpha"));
    await seedThread(agents, "aa100-beta", "Alpha");
    expect((await footprint(agents)).gitignore).toBeNull();
    expect(await tidyThreads(env)).toMatchObject({ ok: true, rewritten: 1 });
    expect((await footprint(agents)).gitignore).toBe(`${RULE}\n`);
  });

  test("an ineffective rule refuses before threads/ is created and leaves .gitignore alone", async () => {
    const text = `${RULE}\n!${RULE}\n`;
    await writeFile(path.join(agents, ".gitignore"), text);
    const r = await createThread(env, { title: "T", slug: "t" });
    expect(!r.ok && r.messages[0]).toContain("is not effective");
    expect(await footprint(agents)).toEqual({ gitignore: text, threads: null });
  });

  test("reserved temps are ignored by git before the record is published", async () => {
    await seedGraph();
    const seen: string[] = [];
    const inspect = async () => {
      const temps = await tempFiles();
      expect(temps).toHaveLength(1);
      expect((await git(["check-ignore", "-q", "--", `threads/${temps[0]}`], agents)).code).toBe(0);
      seen.push(temps[0]);
    };
    idOf(await updateThread({ ...env, hooks: { beforeRecheck: inspect } }, "ba200-other", retitle("Ignored temp")));
    idOf(await createThread({ ...env, hooks: { beforeLink: inspect } }, { title: "Ignored temp too", slug: "ignored" }));
    expect(seen).toHaveLength(2);
    expect(await tempFiles()).toEqual([]);
  });

  test("permitted late failure: an editor race after preparation keeps the rule, the threads, and no temp", async () => {
    await seedGraph();
    const edited = (await readFile(file("ba200-other"), "utf8")) + "\neditor change\n";
    const r = await updateThread({ ...env, hooks: { beforeRecheck: async () => void (await writeFile(file("ba200-other"), edited)) } }, "ba200-other", retitle("Mine"));
    expect(r).toMatchObject({ ok: false, code: 3 });
    const after = await footprint(agents);
    expect(after.gitignore).toBe(`${RULE}\n`); // the rule stays: it protects any leftover temp
    expect(after.threads!["ba200-other.md"]).toBe(edited);
    expect(Object.keys(after.threads!).filter((n) => n.startsWith(".tmp-"))).toEqual([]);
  });

  test("permitted late failure: an exhausted create keeps the rule and creates no record", async () => {
    await mkdir(path.join(agents, "threads"), { recursive: true });
    const ids = Array.from({ length: 10 }, (_, n) => `aa${String(n).padStart(3, "0")}-taken`);
    const queue = [...ids];
    const r = await createThread({
      ...env,
      hooks: { newId: () => queue.shift()!, beforeLink: async (final) => void (await writeFile(final, "planted\n")) },
    }, { title: "Collide" });
    expect(r).toMatchObject({ ok: false, code: 1 });
    const after = await footprint(agents);
    expect(after.gitignore).toBe(`${RULE}\n`);
    expect(Object.keys(after.threads!).sort()).toEqual(ids.map((id) => `${id}.md`).sort());
  });
});

// Refs reach the store as typed and resolve under the writer lock. `beforeLock` runs after the caller
// has handed its refs over and before the lock exists, so a change made there is what the
// resolution must see.
describe("resolution under the writer lock", () => {
  test("a rename before the lock is followed: the update lands on the renamed thread with a notice", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    await seedThread(agents, "ba200-dep", "Dep");
    const r = await updateThread({
      ...env,
      hooks: { beforeLock: async () => void idOf(await renameThread(env, "aa100-alpha", "renamed")) },
    }, "aa100-alpha", retitle("Retitled"), {});
    expect(r).toMatchObject({ ok: true, id: "aa100-renamed", notices: ["thread: aa100-alpha is now aa100-renamed"] });
    expect(await Bun.file(file("aa100-alpha")).exists()).toBe(false);
    expect((await loadThreads(agents)).records.get("aa100-renamed")!.record.title).toBe("Retitled");
  });

  test("a relationship ref resolves under the lock and is stored as the current id", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    await seedThread(agents, "ba200-dep", "Dep");
    const hooks = { beforeLock: async () => void idOf(await renameThread(env, "aa100-alpha", "renamed")) };
    const created = await createThread({ ...env, hooks }, { title: "Child", slug: "child", parent: "aa100-alpha" });
    expect(created).toMatchObject({ ok: true, notices: ["thread: aa100-alpha is now aa100-renamed"] });
    expect((await loadThreads(agents)).records.get(idOf(created))!.record.parent).toBe("aa100-renamed");

    const hooks2 = { beforeLock: async () => void idOf(await renameThread(env, "ba200-dep", "moved")) };
    const set = await updateThread({ ...env, hooks: hooks2 }, "aa100-renamed", (t, records, refs) =>
      applySet(t, records, { addBlockers: refs.addBlockers }), { refs: { addBlockers: ["ba200-dep"] } });
    expect(set).toMatchObject({ ok: true, id: "aa100-renamed", notices: ["thread: ba200-dep is now ba200-moved"] });
    expect((await loadThreads(agents)).records.get("aa100-renamed")!.record.blocked_by).toEqual(["ba200-moved"]);
  });

  test("a prefix that became shared before the lock is refused as ambiguous and nothing changes", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    await seedThread(agents, "ba200-dep", "Dep");
    const before = await footprint(agents);
    const arrive = { beforeLock: async () => void (await seedThread(agents, "aa100-copy", "Copy")) };
    for (const run of [
      (hooks: object) => updateThread({ ...env, hooks }, "aa100", retitle("X")),
      (hooks: object) => renameThread({ ...env, hooks }, "aa100", "other"),
      (hooks: object) => createThread({ ...env, hooks }, { title: "X", slug: "x", parent: "aa100" }),
    ]) {
      await rm(file("aa100-copy"), { force: true });
      const r = await run(arrive);
      expect(r).toMatchObject({ ok: false, code: 1 });
      expect(!r.ok && r.messages[0]).toContain("ambiguous ref aa100: matches aa100-alpha, aa100-copy");
      expect(await readFile(file("aa100-alpha"), "utf8")).toBe(before.threads!["aa100-alpha.md"]);
      expect((await footprint(agents)).gitignore).toBeNull();
    }
  });

  test("an id start that became ambiguous before the lock is refused, not applied to the old match", async () => {
    await seedThread(agents, "aa100-alpine", "Alpine");
    const text = await readFile(file("aa100-alpine"), "utf8");
    const r = await updateThread({
      ...env,
      hooks: { beforeLock: async () => void (await seedThread(agents, "ba200-alpha", "Alpha")) },
    }, "alp", retitle("X"));
    expect(!r.ok && r.messages[0]).toBe("thread: ambiguous ref alp: matches aa100-alpine, ba200-alpha");
    expect(await readFile(file("aa100-alpine"), "utf8")).toBe(text);
  });

  test("a thread removed before the lock is an unknown thread", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    const r = await updateThread({ ...env, hooks: { beforeLock: async () => void (await rm(file("aa100-alpha"))) } }, "aa100-alpha", retitle("X"));
    expect(r).toMatchObject({ ok: false, code: 1, messages: ["thread: unknown thread: aa100-alpha"] });
  });

  test("a project-qualified ref resolves with the store's project names; a foreign project is refused", async () => {
    await seedThread(agents, "aa100-alpha", "Alpha");
    const named = { ...env, names: ["proj"] };
    expect(idOf(await updateThread(named, "proj#aa100", retitle("Qualified")))).toBe("aa100-alpha");
    const foreign = await updateThread(named, "other#aa100", retitle("X"));
    expect(!foreign.ok && foreign.messages[0]).toBe("thread: ref other#aa100 names a different project");
  });

  test("notices ride on failures too", async () => {
    await seedThread(agents, "aa100-beta", "Beta");
    const r = await updateThread(env, "aa100-old", retitle("X"), { expect: noExpect });
    expect(r).toMatchObject({ ok: false, code: 3, notices: ["thread: aa100-old is now aa100-beta"] });
  });
});
