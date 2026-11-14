import { describe, expect, test } from "bun:test";
import { ancestorsOf, byPriority, graphProblems, isReady, resolveRef, type Records } from "../src/thread-graph";
import { applyClose, applyCreate, applySet, type OpResult } from "../src/thread-ops";
import { recordFromObject, type ThreadRecord } from "../src/thread-record";

const ids = { a: "aa000-alpha", b: "aa001-bravo", c: "aa002-charlie", d: "aa003-delta" };

function rec(id: string, over: Record<string, unknown> = {}): ThreadRecord {
  return recordFromObject({ schema: 1, id, title: `thread ${id}`, created_at: "2026-11-09T21:00:00Z", ...over });
}
function world(...list: ThreadRecord[]): Records {
  return new Map(list.map((record) => [record.id, { record, body: "", hash: "h" }]));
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
    expect(out).toContain("threads/aa000-alpha.md: blocked_by aa001-bravo does not exist");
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
      expect.objectContaining({ message: expect.stringContaining("closed but child aa001-bravo is not closed") }),
    ]);
    expect(graphProblems(world(closed(ids.a), closed(ids.b, { parent: ids.a, blocked_by: [ids.a] })))).toEqual([]);
  });

  test("rejects alias conflicts and aliases equal to an id", () => {
    const out = messages(world(rec(ids.a, { aliases: ["shared"] }), rec(ids.b, { aliases: ["shared", ids.c] }), rec(ids.c)));
    expect(out.join("\n")).toContain("alias shared is already used by aa000-alpha");
    expect(out.join("\n")).toContain("alias aa002-charlie equals a thread id");
  });

  test("a closed parent with an unfinished child is invalid", () => {
    expect(messages(world(closed(ids.a), rec(ids.b, { parent: ids.a }))).join("\n")).toContain("closed but child aa001-bravo");
  });
});

describe("derived views", () => {
  test("ready means open, no unfinished blocker, no user blocker, no unfinished child", () => {
    const records = world(
      rec(ids.a),
      rec(ids.b, { blocked_by: [ids.a] }),
      rec(ids.c, { user_blocker: "approve the plan" }),
      rec(ids.d, { status: "deferred" }),
      closed("aa004-echo"),
      rec("aa005-foxtrot", { blocked_by: ["aa004-echo"] }),
      rec("aa006-golf", { status: "active" }),
      rec("aa007-hotel"),
      rec("aa008-juliet", { parent: "aa007-hotel", status: "deferred" }),
      rec("aa009-kilo"),
      closed("aa010-mike", { parent: "aa009-kilo" }),
    );
    const ready = [...records.values()].filter((l) => isReady(l.record, records)).map((l) => l.record.id);
    expect(ready).toEqual([ids.a, "aa005-foxtrot", "aa009-kilo"]);
  });

  test("ancestors run root first and terminate on bad graphs", () => {
    const records = world(rec(ids.a), rec(ids.b, { parent: ids.a }), rec(ids.c, { parent: ids.b }));
    expect(ancestorsOf(ids.c, records).map((r) => r.id)).toEqual([ids.a, ids.b]);
    expect(ancestorsOf(ids.a, world(rec(ids.a, { parent: ids.b }), rec(ids.b, { parent: ids.a }))).length).toBe(1);
  });

  test("refs resolve ids, aliases, and project-qualified forms", () => {
    const records = world(rec(ids.a, { aliases: ["pho-eq3b"] }));
    expect(resolveRef(ids.a, records, ["proj"])).toEqual({ id: ids.a });
    expect(resolveRef("pho-eq3b", records, ["proj"])).toEqual({ id: ids.a });
    expect(resolveRef(`proj#${ids.a}`, records, ["proj"])).toEqual({ id: ids.a });
    expect(resolveRef(`other#${ids.a}`, records, ["proj"])).toHaveProperty("error");
    expect(resolveRef("nope00", records, ["proj"])).toHaveProperty("error");
  });
});

describe("ordering", () => {
  test("priority first, then oldest created_at as an instant, then id", () => {
    const records = world(
      rec("aa000-alpha", { priority: 3 }),
      rec("aa001-bravo", { created_at: "2026-11-09T23:00:00-08:00" }), // 07:00Z on the 10th, later than the 9th below
      rec("aa002-charlie", { created_at: "2026-11-09T22:00:00Z" }),
      rec("aa003-delta", { created_at: "2026-11-09T22:00:00Z" }),
      rec("aa004-echo", { priority: 0, created_at: "2026-11-11T00:00:00Z" }),
    );
    expect([...records.values()].sort(byPriority).map((l) => l.record.id)).toEqual(["aa004-echo", "aa002-charlie", "aa003-delta", "aa001-bravo", "aa000-alpha"]);
  });
});

describe("prefix refs", () => {
  const names = ["proj"];
  const records = world(rec("eg473-fleet-compaction", { aliases: ["fleet"] }), rec("eg474-fleet-audit"), rec("ab120-sync-auto"), rec("km310-ship-it"));

  test("resolve a unique id prefix, a unique phrase prefix, or the qualified form", () => {
    expect(resolveRef("eg473", records, names)).toEqual({ id: "eg473-fleet-compaction" });
    expect(resolveRef("proj#ab1", records, names)).toEqual({ id: "ab120-sync-auto" });
    expect(resolveRef("sync", records, names)).toEqual({ id: "ab120-sync-auto" });
    expect(resolveRef("km3", records, names)).toEqual({ id: "km310-ship-it" });
  });

  test("exact ids and aliases win over prefixes", () => {
    expect(resolveRef("fleet", records, names)).toEqual({ id: "eg473-fleet-compaction" });
    expect(resolveRef("km310-ship-it", records, names)).toEqual({ id: "km310-ship-it" });
  });

  test("an ambiguous prefix lists the matches; short or unmatched refs are unknown", () => {
    expect(resolveRef("eg4", records, names)).toEqual({ error: "ambiguous ref eg4: matches eg473-fleet-compaction, eg474-fleet-audit" });
    expect(resolveRef("fle", records, names)).toEqual({ error: "ambiguous ref fle: matches eg473-fleet-compaction, eg474-fleet-audit" });
    expect(resolveRef("eg", records, names)).toEqual({ error: "unknown thread: eg" });
    expect(resolveRef("zzz", records, names)).toEqual({ error: "unknown thread: zzz" });
  });
});

describe("lifecycle operations", () => {
  const target = (r: ThreadRecord) => ({ record: r, body: "body\n", hash: "h" });

  test("create defaults and validates", () => {
    const r = ok(applyCreate(ids.a, { title: "New", aliases: ["new"] }));
    expect(r).toMatchObject({ status: "open", priority: 2, parent: null, aliases: ["new"] });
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
    expect(refusal(await applyClose(target(parent), records, { kind: "completed", reason: "r" }, none))).toContain("unfinished children (aa001-bravo)");
    expect(refusal(await applyClose(target(records.get(ids.b)!.record), records, { kind: "completed", reason: "  " }, none))).toContain("reason");
    expect(refusal(await applyClose(target(records.get(ids.b)!.record), records, { kind: "duplicate", reason: "r" }, none))).toContain("duplicate_of");
    expect(refusal(await applyClose(target(records.get(ids.b)!.record), records, { kind: "completed", reason: "r", duplicateOf: ids.c }, none))).toContain("duplicate_of");
    expect(refusal(await applyClose(target(records.get(ids.c)!.record), records, { kind: "completed", reason: "r" }, none))).toContain("already closed");
  });
});
