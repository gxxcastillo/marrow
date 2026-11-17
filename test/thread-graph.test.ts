import { describe, expect, test } from "bun:test";
import { ancestorsOf, byPriority, graphProblems, isReady, resolveRef, type Records } from "../src/thread-graph";
import { healRefs } from "../src/thread-refs";
import { applyClose, applyCreate, applySet, type OpResult } from "../src/thread-ops";
import { recordFromObject, type ThreadRecord } from "../src/thread-record";

const ids = { a: "aa000-alpha", b: "aa010-bravo", c: "aa020-charlie", d: "aa030-delta" };

function rec(id: string, over: Record<string, unknown> = {}): ThreadRecord {
  return recordFromObject({ schema: 1, id, title: `thread ${id}`, created_at: "2026-11-09T21:00:00Z", ...over });
}
function world(...list: ThreadRecord[]): Records {
  return new Map(list.map((record) => [record.id, { record, body: "", framing: "\n\n", hash: "h" }]));
}
const closed = (id: string, over: Record<string, unknown> = {}) =>
  rec(id, { status: "closed", resolution: { kind: "completed", reason: "done" }, ...over });
const messages = (records: Records) => graphProblems(records).map((p) => `${p.file}: ${p.message}`);
const ok = (r: OpResult): ThreadRecord => {
  if (!r.ok) throw new Error(r.refusal.message);
  return r.record;
};
const refusal = (r: OpResult): string => (r.ok ? "" : r.refusal.message);

describe("graph validation", () => {
  test("a clean graph has no problems", () => {
    expect(graphProblems(world(rec(ids.a), rec(ids.b, { parent: ids.a }), rec(ids.c, { blocked_by: [ids.a] })))).toEqual([]);
  });

  test("reports missing and self references", () => {
    const out = messages(world(rec(ids.a, { parent: ids.a, blocked_by: [ids.b] })));
    expect(out).toContain("threads/aa000-alpha.md: parent refers to the thread itself");
    expect(out).toContain("threads/aa000-alpha.md: blocked_by aa010-bravo does not exist");
  });

  test("rejects parent, blocker, wait-graph, and duplicate-chain cycles", () => {
    expect(messages(world(rec(ids.a, { parent: ids.b }), rec(ids.b, { parent: ids.a }))).join("\n")).toContain("parent cycle");
    expect(messages(world(rec(ids.a, { blocked_by: [ids.b] }), rec(ids.b, { blocked_by: [ids.a] }))).join("\n")).toContain("blocked_by cycle");
    // A child blocked on its own parent: neither parent-only nor blocker-only graph has a cycle.
    const wait = messages(world(rec(ids.a), rec(ids.b, { parent: ids.a, blocked_by: [ids.a] })));
    expect(wait.join("\n")).toContain("wait cycle");
    expect(wait.join("\n")).not.toContain("parent cycle");
    const dup = (id: string, of: string) => closed(id, { resolution: { kind: "duplicate", reason: "same", duplicate_of: of } });
    expect(messages(world(dup(ids.a, ids.b), dup(ids.b, ids.a))).join("\n")).toContain("duplicate_of cycle");
  });

  test("a closed blocker or child releases the wait edge", () => {
    expect(graphProblems(world(closed(ids.a), rec(ids.b, { parent: ids.a, blocked_by: [ids.a] })))).toEqual([
      expect.objectContaining({ message: expect.stringContaining("closed but child aa010-bravo is not closed") }),
    ]);
    expect(graphProblems(world(closed(ids.a), closed(ids.b, { parent: ids.a, blocked_by: [ids.a] })))).toEqual([]);
  });

  test("two threads may share a prefix; the full id is the identity", () => {
    expect(messages(world(rec("aa000-alpha"), rec("aa000-renamed"), rec(ids.c)))).toEqual([]);
    const records = world(rec("aa000-alpha"), rec("aa000-renamed", { blocked_by: ["aa000-alpha"] }));
    expect(messages(records)).toEqual([]);
  });

  test("a closed parent with an unfinished child is invalid", () => {
    expect(messages(world(closed(ids.a), rec(ids.b, { parent: ids.a }))).join("\n")).toContain("closed but child aa010-bravo");
  });
});

describe("derived views", () => {
  test("ready means open, no unfinished blocker, no user blocker, no unfinished child", () => {
    const records = world(
      rec(ids.a),
      rec(ids.b, { blocked_by: [ids.a] }),
      rec(ids.c, { user_blocker: "approve the plan" }),
      rec(ids.d, { status: "deferred" }),
      closed("aa040-echo"),
      rec("aa050-foxtrot", { blocked_by: ["aa040-echo"] }),
      rec("aa060-golf", { status: "active" }),
      rec("aa070-hotel"),
      rec("aa080-juliet", { parent: "aa070-hotel", status: "deferred" }),
      rec("aa090-kilo"),
      closed("aa100-mike", { parent: "aa090-kilo" }),
    );
    const ready = [...records.values()].filter((l) => isReady(l.record, records)).map((l) => l.record.id);
    expect(ready).toEqual([ids.a, "aa050-foxtrot", "aa090-kilo"]);
  });

  test("ancestors run root first and terminate on bad graphs", () => {
    const records = world(rec(ids.a), rec(ids.b, { parent: ids.a }), rec(ids.c, { parent: ids.b }));
    expect(ancestorsOf(ids.c, records).map((r) => r.id)).toEqual([ids.a, ids.b]);
    expect(ancestorsOf(ids.a, world(rec(ids.a, { parent: ids.b }), rec(ids.b, { parent: ids.a }))).length).toBe(1);
  });

  test("refs resolve ids and project-qualified forms", () => {
    const records = world(rec(ids.a));
    expect(resolveRef(ids.a, records, ["proj"])).toEqual({ id: ids.a });
    expect(resolveRef(`proj#${ids.a}`, records, ["proj"])).toEqual({ id: ids.a });
    expect(resolveRef(`other#${ids.a}`, records, ["proj"])).toHaveProperty("error");
    expect(resolveRef("nope00", records, ["proj"])).toHaveProperty("error");
  });

  test("references to a renamed thread's old phrase are pointed at the current id", () => {
    const records = world(
      rec("aa000-new-phrase"),
      rec(ids.b, { parent: "aa000-old-phrase", blocked_by: ["aa000-older-phrase", "aa000-new-phrase", "aa020-gone"] }),
      closed("aa030-delta", { resolution: { kind: "duplicate", reason: "same", duplicate_of: "aa000-old-phrase" } }),
    );
    const stale = healRefs(records).map((s) => `${s.id}: ${s.message}`);
    expect(stale).toEqual([
      "aa010-bravo: parent aa000-old-phrase is now aa000-new-phrase",
      "aa010-bravo: blocked_by aa000-older-phrase is now aa000-new-phrase",
      "aa030-delta: resolution.duplicate_of aa000-old-phrase is now aa000-new-phrase",
    ]);
    expect(records.get(ids.b)!.record).toMatchObject({ parent: "aa000-new-phrase", blocked_by: ["aa000-new-phrase", "aa020-gone"] });
    expect(messages(records)).toContain("threads/aa010-bravo.md: blocked_by aa020-gone does not exist"); // a missing prefix is still an error
  });

  test("a prefix shared by two threads is not healed", () => {
    const records = world(rec("aa000-one"), rec("aa000-two"), rec(ids.b, { parent: "aa000-old" }));
    expect(healRefs(records)).toEqual([]);
  });
});

describe("ordering", () => {
  test("priority first, then oldest created_at as an instant, then id", () => {
    const records = world(
      rec("aa000-alpha", { priority: 3 }),
      rec("aa010-bravo", { created_at: "2026-11-09T23:00:00-08:00" }), // 07:00Z on the 10th, later than the 9th below
      rec("aa020-charlie", { created_at: "2026-11-09T22:00:00Z" }),
      rec("aa030-delta", { created_at: "2026-11-09T22:00:00Z" }),
      rec("aa040-echo", { priority: 0, created_at: "2026-11-11T00:00:00Z" }),
    );
    expect([...records.values()].sort(byPriority).map((l) => l.record.id)).toEqual(["aa040-echo", "aa020-charlie", "aa030-delta", "aa010-bravo", "aa000-alpha"]);
  });
});

describe("prefix refs", () => {
  const names = ["proj"];
  const records = world(rec("kt230-fleet-compaction"), rec("kt240-fleet-audit"), rec("ab120-sync-auto"), rec("km310-ship-it"));

  test("resolve a unique id prefix, a unique phrase prefix, or the qualified form", () => {
    expect(resolveRef("kt23", records, names)).toEqual({ id: "kt230-fleet-compaction" });
    expect(resolveRef("proj#ab1", records, names)).toEqual({ id: "ab120-sync-auto" });
    expect(resolveRef("sync", records, names)).toEqual({ id: "ab120-sync-auto" });
    expect(resolveRef("km3", records, names)).toEqual({ id: "km310-ship-it" });
  });

  test("a bare prefix or an exact id names one thread", () => {
    expect(resolveRef("kt230", records, names)).toEqual({ id: "kt230-fleet-compaction" });
    expect(resolveRef("km310-ship-it", records, names)).toEqual({ id: "km310-ship-it" });
  });

  test("an out-of-date phrase resolves by prefix and says so", () => {
    expect(resolveRef("kt230-old-name", records, names)).toEqual({ id: "kt230-fleet-compaction", renamedFrom: "kt230-old-name" });
    expect(resolveRef("proj#km310-other", records, names)).toEqual({ id: "km310-ship-it", renamedFrom: "km310-other" });
    expect(resolveRef("kt230-fleet", records, names)).toEqual({ id: "kt230-fleet-compaction" });
    expect(resolveRef("zz999-nope", records, names)).toEqual({ error: "unknown thread: zz999-nope" });
  });

  test("a prefix shared by two threads is ambiguous", () => {
    const shared = world(rec("kt230-one"), rec("kt230-two"));
    expect(resolveRef("kt230-old", shared, names)).toEqual({ error: "ambiguous ref kt230-old: matches kt230-one, kt230-two" });
  });

  test("an ambiguous prefix lists the matches; short or unmatched refs are unknown", () => {
    expect(resolveRef("kt2", records, names)).toEqual({ error: "ambiguous ref kt2: matches kt230-fleet-compaction, kt240-fleet-audit" });
    expect(resolveRef("fle", records, names)).toEqual({ error: "ambiguous ref fle: matches kt230-fleet-compaction, kt240-fleet-audit" });
    expect(resolveRef("eg", records, names)).toEqual({ error: "unknown thread: eg" });
    expect(resolveRef("zzz", records, names)).toEqual({ error: "unknown thread: zzz" });
  });
});

describe("lifecycle operations", () => {
  const target = (r: ThreadRecord) => ({ record: r, body: "body\n", framing: "\n\n", hash: "h" });

  test("create defaults and validates", () => {
    const r = ok(applyCreate(ids.a, { title: "New" }));
    expect(r).toMatchObject({ status: "open", priority: 2, parent: null });
    expect(refusal(applyCreate(ids.a, { title: "x".repeat(201) }))).toContain("title");
    expect(refusal(applyCreate(ids.a, { title: "ok", priority: 9 }))).toContain("priority");
  });

  test("entering active requires no blockers", () => {
    const records = world(rec(ids.a), rec(ids.b, { blocked_by: [ids.a] }), rec(ids.c, { user_blocker: "need approval" }));
    expect(refusal(applySet(target(records.get(ids.b)!.record), records, { status: "active" }))).toContain("unfinished blocker aa000-alpha");
    expect(refusal(applySet(target(records.get(ids.c)!.record), records, { status: "active" }))).toContain("user blocker");
    expect(ok(applySet(target(records.get(ids.b)!.record), records, { status: "active", removeBlockers: [ids.a] })).status).toBe("active");
  });

  test("a blocker added to an active thread leaves it active", () => {
    const records = world(rec(ids.a), rec(ids.b, { status: "active" }));
    const next = ok(applySet(target(records.get(ids.b)!.record), records, { addBlockers: [ids.a] }));
    expect(next).toMatchObject({ status: "active", blocked_by: [ids.a] });
  });

  test("set cannot close, and removing an absent blocker is refused", () => {
    const records = world(rec(ids.a));
    const result = applySet(target(records.get(ids.a)!.record), records, { status: "closed" });
    expect(result).toMatchObject({ ok: false, refusal: { code: 2 } });
    expect(refusal(applySet(target(records.get(ids.a)!.record), records, { removeBlockers: [ids.b] }))).toContain("not in blocked_by");
  });

  test("adding and removing the same thread is a usage error, present or absent", () => {
    const records = world(rec(ids.a), rec(ids.b, { blocked_by: [ids.a] }), rec(ids.c));
    const b = target(records.get(ids.b)!.record);
    const conflict = { ok: false, refusal: { code: 2, message: expect.stringContaining(`conflict for ${ids.a}`) } };
    expect(applySet(b, records, { addBlockers: [ids.a], removeBlockers: [ids.a] })).toMatchObject(conflict);
    const absent = target(records.get(ids.c)!.record);
    expect(applySet(absent, records, { addBlockers: [ids.a], removeBlockers: [ids.a] })).toMatchObject(conflict);
    // The overlap wins over a removal that would also fail, and over a mixed-in valid edit.
    expect(applySet(absent, records, { addBlockers: [ids.a, ids.b], removeBlockers: [ids.a, ids.b] })).toMatchObject({ ok: false, refusal: { code: 2 } });
    expect(applySet(b, records, { title: "New", addBlockers: [ids.c, ids.a], removeBlockers: [ids.a] })).toMatchObject({ ok: false, refusal: { code: 2 } });
  });

  test("repeated additions and removals act once; adding a present blocker is a no-op", () => {
    const records = world(rec(ids.a), rec(ids.b, { blocked_by: [ids.a] }), rec(ids.c));
    const b = target(records.get(ids.b)!.record);
    expect(ok(applySet(b, records, { addBlockers: [ids.c, ids.c, ids.a] })).blocked_by).toEqual([ids.a, ids.c]);
    expect(ok(applySet(b, records, { removeBlockers: [ids.a, ids.a] })).blocked_by).toEqual([]);
    expect(refusal(applySet(b, records, { removeBlockers: [ids.c, ids.c] }))).toContain(`${ids.c} is not in blocked_by`);
    expect(applySet(b, records, { removeBlockers: [ids.c] })).toMatchObject({ ok: false, refusal: { code: 1 } });
  });

  test("disjoint add and remove lists give the sorted blocker list", () => {
    const records = world(rec(ids.a), rec(ids.b), rec(ids.c), rec(ids.d, { blocked_by: [ids.b, ids.a] }));
    const d = target(records.get(ids.d)!.record);
    expect(ok(applySet(d, records, { addBlockers: [ids.c], removeBlockers: [ids.a] })).blocked_by).toEqual([ids.b, ids.c]);
  });

  test("reopen clears resolution and verification; closed cannot go active", () => {
    const done = closed(ids.a, { verification: { command: "bun test" } });
    const records = world(done);
    const reopened = ok(applySet(target(done), records, { status: "open" }));
    expect(reopened).toMatchObject({ status: "open", resolution: null, verification: null });
    expect(refusal(applySet(target(done), records, { status: "active" }))).toContain("reopened");
  });

  test("clearing nullable fields", () => {
    const r = rec(ids.a, { parent: ids.b, user_blocker: "ask" });
    const next = ok(applySet(target(r), world(r, rec(ids.b)), { parent: null, userBlocker: null }));
    expect(next).toMatchObject({ parent: null, user_blocker: null });
  });

  test("close records resolution and verification, checks the commit", async () => {
    const records = world(rec(ids.a));
    const exists = async (sha: string) => sha === "abc1234";
    const done = ok(await applyClose(target(records.get(ids.a)!.record), records,
      { kind: "completed", reason: "merged", verification: { command: "bun test", result: "336 pass", commit: "abc1234", dirty: false } }, exists));
    expect(done).toMatchObject({ status: "closed", resolution: { kind: "completed", reason: "merged" }, verification: { commit: "abc1234", dirty: false } });
    expect(refusal(await applyClose(target(records.get(ids.a)!.record), records,
      { kind: "completed", reason: "x", verification: { commit: "deadbee" } }, exists))).toContain("does not exist");
  });

  test("close refuses unfinished children, empty reasons, bad kinds, and repeat closes", async () => {
    const parent = rec(ids.a);
    const records = world(parent, rec(ids.b, { parent: ids.a }), closed(ids.c));
    const none = async () => true;
    expect(refusal(await applyClose(target(parent), records, { kind: "completed", reason: "r" }, none))).toContain("unfinished children (aa010-bravo)");
    expect(refusal(await applyClose(target(records.get(ids.b)!.record), records, { kind: "completed", reason: "  " }, none))).toContain("reason");
    expect(refusal(await applyClose(target(records.get(ids.b)!.record), records, { kind: "duplicate", reason: "r" }, none))).toContain("duplicate_of");
    expect(refusal(await applyClose(target(records.get(ids.b)!.record), records, { kind: "completed", reason: "r", duplicateOf: ids.c }, none))).toContain("duplicate_of");
    expect(refusal(await applyClose(target(records.get(ids.c)!.record), records, { kind: "completed", reason: "r" }, none))).toContain("already closed");
  });
});
