import { describe, expect, test } from "bun:test";
import { parseStrictJson } from "../src/thread-json";
import { CANONICAL_FRAMING, localTimestamp, parseThread, serializeThread } from "../src/thread-record";

const BASE = {
  schema: 1, id: "kt230-ship-it", title: "Ship it", status: "open", priority: 2, parent: null,
  blocked_by: [], user_blocker: null, resolution: null, verification: null,
  created_at: "2026-11-09T21:00:00Z",
};
const file = (meta: Record<string, unknown>, body = "Body.\n") => `\`\`\`json\n${JSON.stringify(meta, null, 2)}\n\`\`\`\n\n${body}`;
const parse = (meta: Record<string, unknown>, id = "kt230-ship-it") => parseThread(id, file(meta));
const errorOf = (meta: Record<string, unknown>) => {
  const r = parse(meta);
  return r.ok ? null : r.error;
};

describe("thread record", () => {
  test("round-trips byte for byte in canonical form", () => {
    const text = file(BASE, "## Context\n\nline\n");
    const r = parseThread("kt230-ship-it", text);
    expect(r.ok).toBe(true);
    if (r.ok) expect(serializeThread(r.record, r.body, r.framing)).toBe(text);
  });

  test("U+2028 and U+2029 around backticks in a string do not close the metadata block", () => {
    for (const sep of ["\u2028", "\u2029"]) {
      const title = `a${sep}\`\`\`${sep}b`;
      const r = parse({ ...BASE, title, note: title });
      if (!r.ok) throw new Error(r.error);
      expect([r.record.title, r.record.extra.note, r.body]).toEqual([title, title, "Body.\n"]);
    }
  });

  test("applies defaults for omitted optional keys", () => {
    const { schema, id, title, created_at } = BASE;
    const r = parse({ schema, id, title, created_at });
    expect(r.ok && r.record.status).toBe("open");
    expect(r.ok && r.record.priority).toBe(2);
    expect(r.ok && r.record.blocked_by).toEqual([]);
  });

  test("preserves unknown keys, sorted after the known keys", () => {
    const r = parse({ ...BASE, zeta: 1, alpha: { b: 2, a: 1 } });
    if (!r.ok) throw new Error(r.error);
    const out = serializeThread(r.record, r.body, r.framing);
    expect(out.indexOf('"alpha"')).toBeGreaterThan(out.indexOf('"created_at"'));
    expect(out.indexOf('"alpha"')).toBeLessThan(out.indexOf('"zeta"'));
    const again = parseThread("kt230-ship-it", out);
    expect(again.ok && again.record.extra).toEqual({ zeta: 1, alpha: { b: 2, a: 1 } });
  });

  test("sorts relationship arrays on rewrite", () => {
    const r = parse({ ...BASE, blocked_by: ["aa020-second", "aa010-first"] });
    if (!r.ok) throw new Error(r.error);
    expect(r.record.blocked_by).toEqual(["aa010-first", "aa020-second"]);
  });

  test("an aliases key from older records is unknown to marrow and preserved", () => {
    const r = parse({ ...BASE, aliases: ["gh-42"] });
    if (!r.ok) throw new Error(r.error);
    expect(r.record.extra).toEqual({ aliases: ["gh-42"] });
    expect(serializeThread(r.record, r.body, r.framing)).toContain('"aliases"');
  });

  test("rejects a future schema, a wrong id, and bad field types", () => {
    expect(errorOf({ ...BASE, schema: 2 })).toContain("unsupported schema");
    expect(parse(BASE, "aa000-alpha")).toMatchObject({ ok: false, error: expect.stringContaining("does not match the file name") });
    expect(errorOf({ ...BASE, id: "ILOU00" })).toContain("id must be");
    expect(errorOf({ ...BASE, title: "two\nlines" })).toContain("one line");
    expect(errorOf({ ...BASE, title: "" })).toContain("title");
    expect(errorOf({ ...BASE, priority: 5 })).toContain("priority");
    expect(errorOf({ ...BASE, status: "blocked" })).toContain("status");
    expect(errorOf({ ...BASE, created_at: "yesterday" })).toContain("created_at");
    expect(errorOf({ ...BASE, created_at: "2026-11-09T21:00:00" })).toContain("created_at");
    expect(errorOf({ ...BASE, created_at: "2026-11-09T21:00:00-0800" })).toContain("created_at");
    expect(errorOf({ ...BASE, blocked_by: ["aa010-first", "aa010-first"] })).toContain("duplicate");
  });

  test("enforces resolution and verification invariants", () => {
    const closed = { ...BASE, status: "closed", resolution: { kind: "completed", reason: "done" } };
    expect(errorOf(closed)).toBeNull();
    expect(errorOf({ ...closed, resolution: null })).toContain("resolution");
    expect(errorOf({ ...BASE, resolution: { kind: "completed", reason: "x" } })).toContain("resolution");
    expect(errorOf({ ...closed, resolution: { kind: "completed", reason: " " } })).toContain("reason");
    expect(errorOf({ ...closed, resolution: { kind: "duplicate", reason: "x" } })).toContain("duplicate_of");
    expect(errorOf({ ...closed, resolution: { kind: "completed", reason: "x", duplicate_of: "aa010-first" } })).toContain("duplicate_of");
    expect(errorOf({ ...closed, resolution: { kind: "bogus", reason: "x" } })).toContain("kind");
    expect(errorOf({ ...BASE, verification: { command: "bun test" } })).toContain("verification");
    expect(errorOf({ ...closed, verification: { commit: "XYZ" } })).toContain("commit");
    expect(errorOf({ ...closed, verification: { command: "bun test", result: "pass", commit: "abc1234", dirty: false } })).toBeNull();
  });

  test("rejects framing errors", () => {
    expect(parseThread("kt230-ship-it", "# no block\n")).toMatchObject({ ok: false });
    expect(parseThread("kt230-ship-it", " ```json\n{}\n```\n")).toMatchObject({ ok: false });
    expect(parseThread("kt230-ship-it", "```json\n{}\n")).toMatchObject({ ok: false, error: expect.stringContaining("closing") });
    expect(parseThread("kt230-ship-it", "```json\n{nope}\n```\n\nbody")).toMatchObject({ ok: false, error: expect.stringContaining("not valid JSON") });
  });

  test("rejects duplicate keys at any depth", () => {
    expect(parseStrictJson('{"a":1,"a":2}')).toMatchObject({ ok: false });
    expect(parseStrictJson('{"a":{"b":1,"b":2}}')).toMatchObject({ ok: false });
    expect(parseStrictJson('{"a":[{"b":1},{"b":2}],"c":"a\\"a"}')).toMatchObject({ ok: true });
    expect(parseStrictJson('{"a":"x,\\"a\\":1","b":1}')).toMatchObject({ ok: true });
  });

  test("keeps the body verbatim, including leading blank lines past the separator", () => {
    const r = parseThread("kt230-ship-it", file(BASE, "\n\nindented start\n"));
    expect(r.ok && r.body).toBe("\n\nindented start\n");
  });
});

// Everything after the closing fence is kept as written, so a rewrite of canonical metadata
// reproduces the whole file.
const FRAMING_CASES: Array<[string, string, string, string]> = [
  // name, framing, body, expected body as parsed
  ["EOF immediately after the fence", "", "", ""],
  ["one newline and no body", "\n", "", ""],
  ["one newline then a body", "\n", "Body.\n", "Body.\n"],
  ["two newlines and no body", "\n\n", "", ""],
  ["canonical two newlines", "\n\n", "Body.\n", "Body.\n"],
  ["extra blank lines", "\n\n", "\n\nBody.\n", "\n\nBody.\n"],
  ["a body without a final newline", "\n\n", "Body.", "Body."],
  ["several trailing newlines", "\n\n", "Body.\n\n\n", "Body.\n\n\n"],
  ["Unicode", "\n\n", "Caf\u00e9 \u2014 \u65e5\u672c\u8a9e \ud83e\uddb4\n", "Caf\u00e9 \u2014 \u65e5\u672c\u8a9e \ud83e\uddb4\n"],
  ["fences in the body", "\n\n", "```json\n{}\n```\n\n```\n", "```json\n{}\n```\n\n```\n"],
  ["CRLF after the fence", "", "\r\nBody.\r\n", "\r\nBody.\r\n"],
];

describe("framing after the closing fence", () => {
  const head = (meta: Record<string, unknown>) => `\`\`\`json\n${JSON.stringify(meta, null, 2)}\n\`\`\``;

  test.each(FRAMING_CASES)("round-trips byte for byte: %s", (_name, framing, body, parsedBody) => {
    const text = head(BASE) + framing + body;
    const r = parseThread("kt230-ship-it", text);
    if (!r.ok) throw new Error(r.error);
    expect(r.framing).toBe(framing);
    expect(r.body).toBe(parsedBody);
    expect(serializeThread(r.record, r.body, r.framing)).toBe(text);
  });

  test("a rewrite after a metadata change keeps the suffix and changes only the block", () => {
    for (const [, framing, body] of FRAMING_CASES) {
      const text = head(BASE) + framing + body;
      const r = parseThread("kt230-ship-it", text);
      if (!r.ok) throw new Error(r.error);
      const out = serializeThread({ ...r.record, priority: 0 }, r.body, r.framing);
      expect(out).toBe(head({ ...BASE, priority: 0 }) + framing + body);
    }
  });

  test("new records default to the canonical blank-line separator", () => {
    expect(CANONICAL_FRAMING).toBe("\n\n");
    const r = parseThread("kt230-ship-it", head(BASE) + "\n\nBody.\n");
    if (!r.ok) throw new Error(r.error);
    expect(serializeThread(r.record, "## Context\n", CANONICAL_FRAMING)).toBe(head(BASE) + "\n\n## Context\n");
  });

  test("non-canonical metadata is rewritten canonically and the suffix stays", () => {
    const text = `\`\`\`json\n${JSON.stringify(BASE)}\n\`\`\`\nBody.\n`;
    const r = parseThread("kt230-ship-it", text);
    if (!r.ok) throw new Error(r.error);
    expect(serializeThread(r.record, r.body, r.framing)).toBe(head(BASE) + "\nBody.\n");
  });
});

describe("timestamps", () => {
  test("accepts Z and numeric offsets", () => {
    expect(parse({ ...BASE, created_at: "2026-11-09T21:00:00-08:00" }).ok).toBe(true);
    expect(parse({ ...BASE, created_at: "2026-11-10T05:00:00Z" }).ok).toBe(true);
  });

  test("localTimestamp writes the local wall clock with its offset, at the same instant", () => {
    const now = new Date("2026-11-10T05:00:00Z");
    const stamp = localTimestamp(now);
    expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(Date.parse(stamp)).toBe(now.getTime());
  });
});
