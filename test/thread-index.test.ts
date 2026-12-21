import { describe, expect, test } from "bun:test";
import { byPriority, childrenOf, graphProblems, indexChildren, isReady, unfinishedBlockers, type Loaded, type Records } from "../src/thread-graph";
import { applyClose, applySet } from "../src/thread-ops";
import { healRefs } from "../src/thread-refs";
import { recordFromObject, type ThreadRecord } from "../src/thread-record";
import { showJson } from "../src/thread-view";

const id = (n: number) => `aa${String(n).padStart(3, "0")}-t${n}`;
function rec(i: string, over: Record<string, unknown> = {}): ThreadRecord {
  return recordFromObject({ schema: 1, id: i, title: `thread ${i}`, created_at: "2026-11-09T21:00:00Z", ...over });
}
const closed = (i: string, over: Record<string, unknown> = {}) =>
  rec(i, { status: "closed", resolution: { kind: "completed", reason: "done" }, ...over });
const world = (...list: ThreadRecord[]): Records =>
  new Map(list.map((record) => [record.id, { record, body: "", framing: "\n\n", hash: "h" }]));

// Counts every full traversal of the record set.
class CountingMap extends Map<string, Loaded> {
  walks = 0;
  override values() { this.walks++; return super.values(); }
  override entries() { this.walks++; return super.entries(); }
  override keys() { this.walks++; return super.keys(); }
  override [Symbol.iterator]() { this.walks++; return super.entries(); }
  override forEach(...a: Parameters<Map<string, Loaded>["forEach"]>) { this.walks++; super.forEach(...a); }
}
function counting(records: Records): CountingMap {
  const m = new CountingMap();
  for (const [k, v] of records) Map.prototype.set.call(m, k, v);
  m.walks = 0;
  return m;
}

// The scan the index replaced.
const scanChildren = (i: string, records: Records) => [...records.values()].filter((l) => l.record.parent === i).sort(byPriority);
const scanReady = (r: ThreadRecord, records: Records) =>
  r.status === "open" && r.user_blocker === null && unfinishedBlockers(r, records).length === 0 &&
  scanChildren(r.id, records).every((c) => c.record.status === "closed");

function chain(n: number): Records {
  return world(...Array.from({ length: n }, (_, k) => rec(id(k), { parent: k === 0 ? null : id(k - 1), priority: k % 3 + 1 })));
}
function wide(n: number): Records {
  return world(rec(id(0)), ...Array.from({ length: n }, (_, k) => rec(id(k + 1), {
    parent: id(0), priority: (k * 7) % 4 + 1, created_at: `2026-11-${String(1 + (k % 9)).padStart(2, "0")}T0${k % 8}:00:00Z`,
    status: k % 5 === 0 ? "closed" : "open", ...(k % 5 === 0 ? { resolution: { kind: "completed", reason: "done" } } : {}),
  })));
}

describe("child index against the scan oracle", () => {
  for (const [name, records] of [["chain", chain(60)], ["wide tree", wide(80)]] as const) {
    test(`${name}: order and readiness match`, () => {
      const index = indexChildren(records);
      for (const l of records.values()) {
        expect(childrenOf(l.record.id, records, index).map((c) => c.record.id)).toEqual(scanChildren(l.record.id, records).map((c) => c.record.id));
        expect(isReady(l.record, records, index)).toBe(scanReady(l.record, records));
        expect(isReady(l.record, records)).toBe(scanReady(l.record, records));
      }
    });
  }

  for (const [name, records] of [["chain", chain(40)], ["wide tree", wide(60)]] as const) {
    test(`${name}: no-index childrenOf equals indexed`, () => {
      const index = indexChildren(records);
      for (const l of records.values()) {
        expect(childrenOf(l.record.id, records).map((c) => c.record.id)).toEqual(childrenOf(l.record.id, records, index).map((c) => c.record.id));
      }
    });
  }

  test("no-index single lookup is one pass", () => {
    const records = counting(wide(50));
    childrenOf(id(0), records);
    expect(records.walks).toBe(1);
  });

  test("repeated lookups reuse one traversal", () => {
    const records = counting(wide(200));
    const index = indexChildren(records);
    expect(records.walks).toBe(1);
    for (const l of records.values()) isReady(l.record, records, index);
    expect(records.walks).toBe(2); // only this loop's own iteration
    for (let k = 0; k < 50; k++) childrenOf(id(0), records, index);
    expect(records.walks).toBe(2);
  });

  test("graphProblems walks the records a fixed number of times regardless of size", () => {
    const walks = (n: number) => {
      const r = counting(wide(n));
      expect(graphProblems(r)).toEqual([]);
      return r.walks;
    };
    expect(walks(300)).toBe(walks(10));
  });
});

describe("index scope", () => {
  test("proposed records are validated by their own edges, not the loaded ones", () => {
    const loaded = world(rec(id(1)), rec(id(2), { parent: id(1) }));
    const next = new Map(loaded).set(id(2), { record: closed(id(2), { parent: id(1) }), body: "", framing: "", hash: "" });
    const before = indexChildren(loaded);
    next.set(id(1), { record: closed(id(1)), body: "", framing: "", hash: "" });
    expect(graphProblems(next)).toEqual([]);
    expect(graphProblems(loaded)).toEqual([]);
    expect(childrenOf(id(1), loaded, before).map((c) => c.record.status)).toEqual(["open"]);
  });

  test("reparenting gives old and new parents the right children", () => {
    const records = world(rec(id(1)), rec(id(2)), rec(id(3), { parent: id(1) }));
    const op = applySet(records.get(id(3))!, records, { parent: id(2) });
    if (!op.ok) throw new Error(op.refusal.message);
    const next = new Map(records).set(id(3), { record: op.record, body: "", framing: "", hash: "" });
    expect(childrenOf(id(1), next).map((c) => c.record.id)).toEqual([]);
    expect(childrenOf(id(2), next).map((c) => c.record.id)).toEqual([id(3)]);
    expect(isReady(next.get(id(1))!.record, next, indexChildren(next))).toBe(true);
    expect(isReady(next.get(id(2))!.record, next, indexChildren(next))).toBe(false); // its new child is open
    // the source set still has the old shape
    expect(childrenOf(id(1), records).map((c) => c.record.id)).toEqual([id(3)]);
    expect(isReady(records.get(id(1))!.record, records)).toBe(false);
  });

  test("a renamed parent is found under its new id after refs heal", () => {
    const records = world(rec("aa000-new-phrase"), rec(id(2), { parent: "aa000-old-phrase" }));
    healRefs(records);
    expect(childrenOf("aa000-new-phrase", records).map((c) => c.record.id)).toEqual([id(2)]);
    expect(childrenOf("aa000-old-phrase", records)).toEqual([]);
    expect(showJson(records.get("aa000-new-phrase")!, records).children.map((c) => c.id)).toEqual([id(2)]);
  });
});

describe("cycles and close checks", () => {
  test("a wait cycle mixing a child edge and a blocker edge is reported", () => {
    const records = world(rec(id(1)), rec(id(2), { parent: id(1), blocked_by: [id(1)] }));
    const out = graphProblems(records).map((p) => p.message);
    expect(out).toContain(`wait cycle: ${id(1)} -> ${id(2)} -> ${id(1)}`);
  });

  test("closing with open children is refused and lists them in priority order", async () => {
    const records = world(rec(id(1)), rec(id(2), { parent: id(1), priority: 3 }), rec(id(3), { parent: id(1), priority: 1 }), closed(id(4), { parent: id(1) }));
    const op = await applyClose(records.get(id(1))!, records, { kind: "completed", reason: "x" }, async () => true);
    expect(op.ok ? "" : op.refusal.message).toBe(`${id(1)} has unfinished children (${id(3)}, ${id(2)}); resolve or reparent them first`);
  });

  test("a closed parent with an open child is a graph problem", () => {
    const records = world(closed(id(1)), rec(id(2), { parent: id(1) }));
    expect(graphProblems(records).map((p) => p.message)).toContain(`closed but child ${id(2)} is not closed`);
  });
});
