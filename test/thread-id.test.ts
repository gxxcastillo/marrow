import { describe, expect, test } from "bun:test";
import { candidateIds, checkSlug, dayPrefix, titleWords } from "../src/thread-id";
import { ID_RE } from "../src/thread-record";

const day = (y: number, m: number, d: number) => dayPrefix(new Date(y, m - 1, d, 12));

describe("day prefix", () => {
  test("counts days within the century in LLNN", () => {
    expect(day(2001, 1, 1)).toBe("aa00");
    expect(day(2001, 4, 10)).toBe("aa99");
    expect(day(2001, 4, 11)).toBe("ab00");
    expect(day(2007, 1, 9)).toBe("az99");
    expect(day(2007, 1, 10)).toBe("ba00");
    expect(day(2026, 11, 13)).toBe("eg47");
  });

  test("the century ends at tq23 and restarts on 2101-01-01", () => {
    expect(day(2100, 12, 31)).toBe("tq23");
    expect(day(2101, 1, 1)).toBe("aa00");
  });

  test("prefixes sort in date order across the century", () => {
    const dates: Date[] = [];
    for (let d = new Date(2001, 0, 1, 12); d.getFullYear() <= 2100; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 12)) dates.push(d);
    const prefixes = dates.map(dayPrefix);
    expect(dates.length).toBe(36524);
    expect(new Set(prefixes).size).toBe(36524);
    expect([...prefixes].sort()).toEqual(prefixes);
  });
});

describe("title words", () => {
  test("drops filler words, accents, and possessive 's", () => {
    expect(titleWords("Add a doctor check for stale locks")).toEqual(["add", "doctor", "check", "stale", "locks"]);
    expect(titleWords("Compact sobremesa's current-state.md (1,839 lines)")).toEqual(["compact", "sobremesa", "current", "state", "md", "1", "839", "lines"]);
    expect(titleWords("Café résumé")).toEqual(["cafe", "resume"]);
    expect(titleWords("The a of")).toEqual([]);
  });
});

describe("candidate ids", () => {
  const date = new Date(2026, 10, 13, 12);

  test("uses up to four words and 32 characters, then tries longer phrases", () => {
    const ids = candidateIds("Generalize the Claude Code redirect stub to other agent tools", [], date);
    expect(ids[0]).toMatch(/^eg47\d-generalize-claude-code-redirect$/);
    expect(ids.some((id) => id.endsWith("-generalize-claude-code-redirect-stub"))).toBe(true);
    for (const id of ids) expect(ID_RE.test(id)).toBe(true);
  });

  test("a short title keeps its short phrase", () => {
    const ids = candidateIds("Cleanup", [], date);
    expect(new Set(ids.map((id) => id.slice(5)))).toEqual(new Set(["-cleanup"]));
    expect(ids.length).toBe(10);
  });

  test("a long first word is truncated to the character cap", () => {
    const first = candidateIds("x".repeat(60), [], date)[0];
    expect(first).toMatch(/^eg47\d-x{32}$/);
  });

  test("prefers digits no thread has used that day, then reuses them", () => {
    const taken = ["0", "1", "2", "3", "4", "5", "6", "7"].map((d) => `eg47${d}-other-work`);
    const first = candidateIds("Fleet compaction", taken, date).slice(0, 2).map((id) => id[4]).sort();
    expect(first).toEqual(["8", "9"]);
    const all = candidateIds("Fleet compaction", [...taken, "eg478-x", "eg479-y"], date).slice(0, 10).map((id) => id[4]).sort();
    expect(all).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  });

  test("other days' ids and legacy ids do not use up a digit", () => {
    const ids = candidateIds("Fleet compaction", ["eg461-x", "eg47zz", "abcdef"], date);
    expect(new Set(ids.slice(0, 10).map((id) => id[4])).size).toBe(10);
  });

  test("a slug is the phrase, whatever the title says", () => {
    const ids = candidateIds("Resolve open code-review findings from the thread build", [], date, "review-findings");
    expect(ids.length).toBe(10);
    for (const id of ids) expect(id).toMatch(/^eg47\d-review-findings$/);
    expect(candidateIds("The of a", [], date, "cleanup")[0]).toMatch(/^eg47\d-cleanup$/);
  });

  test("a title with no usable words falls back to six random characters", () => {
    for (const id of candidateIds("The of a", [], date)) expect(id).toMatch(/^[0-9a-hjkmnp-tv-z]{6}$/);
  });
});

describe("slug validation", () => {
  test("accepts one to four lowercase words within 32 characters", () => {
    for (const ok of ["review", "review-findings", "a-b-c-d", "x".repeat(32), "2026-plan"]) expect(checkSlug(ok)).toBeNull();
    for (const bad of ["", "Review", "review findings", "a-b-c-d-e", "x".repeat(33), "-a", "a-", "a--b", "a_b", "é"]) expect(checkSlug(bad)).not.toBeNull();
  });
});

describe("id validation", () => {
  test("accepts legacy and dated ids, rejects the rest", () => {
    for (const ok of ["k3v9qz", "eg473-fleet-compaction", "aa000-x", "tq239-" + "a".repeat(41)]) expect(ID_RE.test(ok)).toBe(true);
    for (const bad of ["eg473", "eg473-", "e1473-x", "ig473-x", "eg47-x", "EG473-x", "eg473-fleet_x", "eg473-" + "a".repeat(43), "k3v9q", "k3v9qzz"]) expect(ID_RE.test(bad)).toBe(false);
  });
});
