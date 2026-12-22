import { describe, expect, test } from "bun:test";
import { dayOf, p95, median } from "./analysis";
import { classifyBreak } from "./findings";
import { diffIds, judgeDoctor, listedIds, parseStatus, prefixWarns, statusIssues } from "./judge";
import { Model } from "./model";
import { readySet } from "./ready";
import { ranges } from "./report-md";
import { Tracker } from "./tracker";

const ok = (stdout: string, code = 0, stderr = "") => ({ code, stdout, stderr });
const ENV = "WARN  gh not available; skipped origin visibility check\nWARN  bin/marrow is not on PATH\n";

describe("ready set", () => {
  const add = (m: Model, id: string, parent: string | null = null, blockers: string[] = []) => m.add("p", { id, title: id, parent, blockers, createdDay: 0 });
  test("open, blockers closed, children closed", () => {
    const m = new Model();
    const a = add(m, "a");
    const b = add(m, "b", a.key); // child of a
    const c = add(m, "c", null, [b.key]); // blocked by b
    const d = add(m, "d");
    expect(readySet(m, "p")).toEqual(["b", "d"]);
    m.get("p", b.key).status = "closed";
    expect(readySet(m, "p")).toEqual(["a", "c", "d"]);
    m.get("p", d.key).status = "closed";
    m.get("p", c.key).status = "closed";
    expect(readySet(m, "p")).toEqual(["a"]);
  });
  test("a closed child does not hold its parent", () => {
    const m = new Model();
    const a = add(m, "a");
    const b = add(m, "b", a.key);
    m.get("p", b.key).status = "closed";
    expect(readySet(m, "p")).toEqual(["a"]);
  });
});

describe("doctor judgment", () => {
  const shared = (project: string, ids: string) => `WARN  ${project}: threads ${ids} share the prefix abcde; refer to them by full id`;
  test("only the two environment warnings pass", () => {
    expect(judgeDoctor(ok(`${ENV}doctor: OK (2 warnings)\n`), [])).toEqual([]);
  });
  test("one warning per prefix that two or more ids share, ids sorted", () => {
    expect(prefixWarns("p", ["abcde2", "zzzzz1", "abcde1"])).toEqual([shared("p", "abcde1, abcde2")]);
    expect(prefixWarns("p", ["abcde1", "abcdf1"])).toEqual([]);
  });
  test("a printed expected warning passes, a missing or repeated one is a break", () => {
    const line = shared("p", "abcde1, abcde2");
    expect(judgeDoctor(ok(`${line}\n${ENV}doctor: OK (3 warnings)\n`), [line])).toEqual([]);
    expect(judgeDoctor(ok(`${ENV}doctor: OK (2 warnings)\n`), [line])).toEqual([`missing expected line: ${line}`]);
    expect(judgeDoctor(ok(`${line}\n${line}\n${ENV}doctor: OK (4 warnings)\n`), [line])).toEqual([line]);
  });
  test("any other warning or failure is a break, the bare container's and the stale block included", () => {
    const stale = "WARN  p: stale marrow working-memory block; run `marrow refresh x`";
    const bare = "FAIL  alpha: parent repo (<root>/dev/alpha) does not ignore .agents";
    expect(judgeDoctor(ok(`${stale}\n${ENV}doctor: OK (3 warnings)\n`), [])).toEqual([stale]);
    expect(judgeDoctor(ok(`${bare}\n${ENV}doctor: FAIL (1 failure, 2 warnings)\n`, 1), [])).toEqual([bare]);
  });
  test("a missing summary and stderr are breaks", () => {
    expect(judgeDoctor(ok(ENV, 0, "boom"), [])).toHaveLength(2);
  });
});

describe("status judgment", () => {
  const table = (summary: string, rows: string[]) => `${summary}\n\nPROJECT  KEY  STATUS  LAST COMMIT\n------  ---  ------  -----------\n${rows.join("\n")}\n`;
  test("a consistent report has no issue", () => {
    const v = parseStatus(table("2 projects: all clean, all synced", ["/a  alpha  clean, synced  x", "/b  bravo  clean, synced  y"]));
    expect(v?.rows.map((r) => r.status)).toEqual(["clean, synced", "clean, synced"]);
    expect(statusIssues(v!)).toEqual([]);
  });
  test("counts must match the rows", () => {
    const v = parseStatus(table("2 projects: 1 with uncommitted changes, 3 commits to pull", ["/a  alpha  1 uncommitted change, 1 commit to pull  x", "/b  bravo  clean, 1 commit to pull  y"]));
    expect(statusIssues(v!)).toEqual(["summary counts 3 commits to pull; rows sum to 2"]);
  });
  test("an unavailable project is an issue", () => {
    const v = parseStatus(table("2 projects: all clean, 1 unavailable (blockers not counted), all synced", ["/a  alpha  clean, synced  x", "/b  bravo  unavailable (no vault)  y"]));
    expect(statusIssues(v!).length).toBeGreaterThan(0);
  });
  test("unreadable output", () => expect(parseStatus("nothing")).toBeUndefined());
});

describe("listings", () => {
  test("ids sorted, failures named", () => {
    expect(listedIds(ok('[{"id":"b"},{"id":"a"}]'))).toEqual(["a", "b"]);
    expect(listedIds(ok("", 1, "no vault"))).toBe("exit 1: no vault");
    expect(listedIds(ok("x"))).toBe("not JSON");
    expect(diffIds(["a", "b"], ["b", "c"])).toEqual({ missing: ["a"], extra: ["c"] });
  });
});

describe("tracker", () => {
  test("a sync clears what changed; a refresh alone is its own cause", () => {
    const t = new Tracker();
    t.touch("A", "p", "thread");
    expect(t.hasUnsyncedThreads("A", "p")).toBe(true);
    t.markSynced("A", "p");
    expect(t.isClean("A", "p")).toBe(true);
    t.touch("A", "p", "refresh");
    expect(t.causesOf("A", "p")).toEqual(["refresh"]);
    expect(t.isClean("A", "p")).toBe(false);
    expect(t.isClean("B", "p")).toBe(false); // never synced
  });
  test("a scenario taints both machines", () => {
    const t = new Tracker();
    t.scenario("p");
    expect(t.hasUnsyncedThreads("B", "p")).toBe(true);
  });
});

describe("report numbers", () => {
  test("median and nearest-rank p95", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(p95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
    expect(p95([7])).toBe(7);
    expect(p95([])).toBe(0);
  });
  test("day index from the clock", () => {
    const o = { now: "2026-01-07T22:00:00Z" } as never;
    expect(dayOf(o, "2026-01-05T09:00:00Z")).toBe(2);
  });
  test("day ranges", () => expect(ranges([5, 0, 1, 2, 7, 8, 1])).toBe("0-2, 5, 7-8"));
  test("breaks are matched to the finding they show", () => {
    expect(classifyBreak({ invariant: "sync-conflict", day: 0, detail: "x", known: "k" })).toBe("manual-conflict");
    expect(classifyBreak({ invariant: "doctor", day: 0, detail: "FAIL  p: parent repo (/x) does not ignore .agents" })).toBe("bare-doctor");
    expect(classifyBreak({ invariant: "doctor", day: 0, detail: "missing expected line: WARN  p: threads a, b share the prefix abcde; refer to them by full id" })).toBe("prefix-collision");
    expect(classifyBreak({ invariant: "doctor", day: 0, detail: "WARN  p: stale marrow working-memory block; run" })).toBe("stale-block");
    expect(classifyBreak({ invariant: "ready", day: 0, detail: "x" })).toBeUndefined();
  });
});
