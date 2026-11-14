import { describe, expect, test } from "bun:test";
import { candidateIds, checkSlug, dayPrefix, phraseFor, titleWords } from "../src/thread-id";
import { ID_RE } from "../src/thread-record";

const day = (y: number, m: number, d: number) => dayPrefix(new Date(y, m - 1, d, 12));

describe("day prefix", () => {
  test("counts days within a ten-year cycle in LLN", () => {
    expect(day(2021, 1, 1)).toBe("aa0");
    expect(day(2021, 1, 10)).toBe("aa9");
    expect(day(2021, 1, 11)).toBe("ab0");
    expect(day(2026, 11, 13)).toBe("kt2");
  });

  test("carries from the digit to the second letter and from the second letter to the first", () => {
    expect(day(2021, 1, 10)).toBe("aa9");
    expect(day(2021, 1, 11)).toBe("ab0");
    expect(day(2021, 8, 8)).toBe("az9"); // day 219: the last code of the first letter
    expect(day(2021, 8, 9)).toBe("ba0"); // day 220
  });

  test("a cycle ends at tq1 and the next starts at aa0", () => {
    expect(day(2010, 12, 31)).toBe("tq1");
    expect(day(2011, 1, 1)).toBe("aa0");
    expect(day(2030, 12, 31)).toBe("tq1");
    expect(day(2031, 1, 1)).toBe("aa0");
    expect(day(2001, 1, 1)).toBe("aa0");
  });

  test("the non-leap century year 2100 keeps consecutive days consecutive", () => {
    expect(day(2100, 2, 28)).toBe("se5");
    expect(day(2100, 3, 1)).toBe("se6");
    expect(day(2100, 12, 31)).toBe("tq1"); // 2091-2100 has 3,652 days
  });

  test("every day of a ten-year cycle has a unique day code, in lexical order", () => {
    expect(22 * 22 * 10).toBe(4840); // codes available; a cycle uses at most 3,653
    for (const first of [2001, 2011, 2021, 2091]) {
      const dates: Date[] = [];
      for (let d = new Date(first, 0, 1, 12); d.getFullYear() < first + 10; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 12)) dates.push(d);
      const prefixes = dates.map(dayPrefix);
      expect(dates.length).toBeLessThanOrEqual(3653);
      expect(new Set(prefixes).size).toBe(dates.length);
      expect([...prefixes].sort()).toEqual(prefixes);
      expect(prefixes[0]).toBe("aa0");
    }
  });

  test("uses the local calendar day", () => {
    expect(dayPrefix(new Date(2026, 10, 13, 0, 0, 1))).toBe("kt2");
    expect(dayPrefix(new Date(2026, 10, 13, 23, 59, 59))).toBe("kt2");
    expect(dayPrefix(new Date(2026, 10, 14, 0, 0, 0))).toBe("kt3");
  });

  test("keeps local days across a DST change", () => {
    for (const [y, m, d] of [[2026, 3, 8], [2026, 11, 1], [2026, 3, 29], [2026, 10, 25]]) {
      expect(dayPrefix(new Date(y, m - 1, d + 1, 0, 30))).not.toBe(dayPrefix(new Date(y, m - 1, d, 23, 30)));
    }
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

  test("uses up to four words and 32 characters", () => {
    const ids = candidateIds("Generalize the Claude Code redirect stub to other agent tools", [], date);
    expect(ids[0]).toMatch(/^kt2\d\d-generalize-claude-code-redirect$/);
    for (const id of ids) expect(ID_RE.test(id)).toBe(true);
  });

  test("offers each of the day's 100 codes once, in a random order", () => {
    const ids = candidateIds("Cleanup", [], date);
    expect(ids.length).toBe(100);
    expect(new Set(ids.map((id) => id.slice(0, 5))).size).toBe(100);
    expect(new Set(ids.map((id) => id.slice(5)))).toEqual(new Set(["-cleanup"]));
    expect(ids.map((id) => id.slice(0, 5))).not.toEqual([...ids.map((id) => id.slice(0, 5))].sort());
  });

  test("a long first word is truncated to the character cap", () => {
    const first = candidateIds("x".repeat(60), [], date)[0];
    expect(first).toMatch(/^kt2\d\d-x{32}$/);
  });

  test("tries codes no thread has used that day first, whatever its phrase", () => {
    const taken = Array.from({ length: 98 }, (_, n) => `kt2${String(n).padStart(2, "0")}-other-work`);
    const ids = candidateIds("Fleet compaction", taken, date);
    expect(ids.slice(0, 2).map((id) => id.slice(0, 5)).sort()).toEqual(["kt298", "kt299"]);
    expect(ids.length).toBe(100);
  });

  test("a full day reuses prefixes, still unused codes first", () => {
    const taken = Array.from({ length: 100 }, (_, n) => `kt2${String(n).padStart(2, "0")}-w`);
    const ids = candidateIds("Fleet compaction", taken, date);
    expect(ids.length).toBe(100);
    expect(new Set(ids).size).toBe(100);
    const partial = candidateIds("Fleet compaction", taken.slice(2), date);
    expect(partial.slice(0, 2).map((id) => id.slice(0, 5)).sort()).toEqual(["kt200", "kt201"]);
  });

  test("other days' ids do not use up a code", () => {
    const ids = candidateIds("Fleet compaction", ["kt110-x", "kt310-y", "aa000-z"], date);
    expect(ids.length).toBe(100);
  });

  test("a slug is the phrase, whatever the title says", () => {
    const ids = candidateIds("Resolve open code-review findings from the thread build", [], date, "review-findings");
    expect(ids.length).toBe(100);
    for (const id of ids) expect(id).toMatch(/^kt2\d\d-review-findings$/);
    expect(candidateIds("The of a", [], date, "cleanup")[0]).toMatch(/^kt2\d\d-cleanup$/);
  });

  test("a title with no usable words and no slug has no candidates", () => {
    expect(candidateIds("The of a", [], date)).toEqual([]);
  });
});

describe("phrase for a title", () => {
  test("is the first four usable words, or null", () => {
    expect(phraseFor("Generalize the Claude Code redirect stub")).toBe("generalize-claude-code-redirect");
    expect(phraseFor("The of a")).toBeNull();
  });
});

describe("slug validation", () => {
  test("accepts one to four lowercase words within 32 characters", () => {
    for (const ok of ["review", "review-findings", "a-b-c-d", "x".repeat(32), "2026-plan"]) expect(checkSlug(ok)).toBeNull();
    for (const bad of ["", "Review", "review findings", "a-b-c-d-e", "x".repeat(33), "-a", "a-", "a--b", "a_b", "é"]) expect(checkSlug(bad)).not.toBeNull();
  });
});

describe("id validation", () => {
  test("accepts five-character prefixes with a phrase", () => {
    for (const ok of ["kt237-ship-it", "kt237-fleet-compaction", "aa000-x", "tq199-" + "a".repeat(42), "eg473-ship-it"]) expect(ID_RE.test(ok)).toBe(true);
    for (const bad of ["kt237", "kt237-", "k1237-x", "ik237-x", "kt23-x", "KT237-x", "kt237-fleet_x", "tq199-" + "a".repeat(43), "kt2377-x", "k3v9qz", "k3v9qzz"]) expect(ID_RE.test(bad)).toBe(false);
  });
});
