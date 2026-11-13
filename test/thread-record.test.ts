import { describe, expect, test } from "bun:test";
import { parseStrictJson } from "../src/thread-json";
import { localTimestamp, newId, parseThread, serializeThread } from "../src/thread-record";

const BASE = {
  schema: 1, id: "k3v9qz", title: "Ship it", status: "open", priority: 2, parent: null,
  blocked_by: [], user_blocker: null, aliases: [], resolution: null, verification: null,
  created_at: "2026-11-09T21:00:00Z",
};
const file = (meta: Record<string, unknown>, body = "Body.\n") => `\`\`\`json\n${JSON.stringify(meta, null, 2)}\n\`\`\`\n\n${body}`;
const parse = (meta: Record<string, unknown>, id = "k3v9qz") => parseThread(id, file(meta));
const errorOf = (meta: Record<string, unknown>) => {
  const r = parse(meta);
  return r.ok ? null : r.error;
};

describe("thread record", () => {
  test("round-trips byte for byte in canonical form", () => {
    const text = file(BASE, "## Context\n\nline\n");
    const r = parseThread("k3v9qz", text);
    expect(r.ok).toBe(true);
    if (r.ok) expect(serializeThread(r.record, r.body)).toBe(text);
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
    const out = serializeThread(r.record, r.body);
    expect(out.indexOf('"alpha"')).toBeGreaterThan(out.indexOf('"created_at"'));
    expect(out.indexOf('"alpha"')).toBeLessThan(out.indexOf('"zeta"'));
    const again = parseThread("k3v9qz", out);
    expect(again.ok && again.record.extra).toEqual({ zeta: 1, alpha: { b: 2, a: 1 } });
  });

  test("sorts relationship and alias arrays on rewrite", () => {
    const r = parse({ ...BASE, blocked_by: ["m0m0m0", "a1a1a1"], aliases: ["zz", "aa"] });
    if (!r.ok) throw new Error(r.error);
    expect(r.record.blocked_by).toEqual(["a1a1a1", "m0m0m0"]);
    expect(r.record.aliases).toEqual(["aa", "zz"]);
  });

  test("rejects a future schema, a wrong id, and bad field types", () => {
    expect(errorOf({ ...BASE, schema: 2 })).toContain("unsupported schema");
    expect(parse(BASE, "aaaaaa")).toMatchObject({ ok: false, error: expect.stringContaining("does not match the file name") });
    expect(errorOf({ ...BASE, id: "ILOU00" })).toContain("id must be");
    expect(errorOf({ ...BASE, title: "two\nlines" })).toContain("one line");
    expect(errorOf({ ...BASE, title: "" })).toContain("title");
    expect(errorOf({ ...BASE, priority: 5 })).toContain("priority");
    expect(errorOf({ ...BASE, status: "blocked" })).toContain("status");
    expect(errorOf({ ...BASE, created_at: "yesterday" })).toContain("created_at");
    expect(errorOf({ ...BASE, created_at: "2026-11-09T21:00:00" })).toContain("created_at");
    expect(errorOf({ ...BASE, created_at: "2026-11-09T21:00:00-0800" })).toContain("created_at");
    expect(errorOf({ ...BASE, aliases: ["Bad Alias"] })).toContain("alias");
    expect(errorOf({ ...BASE, blocked_by: ["a1a1a1", "a1a1a1"] })).toContain("duplicate");
  });

  test("enforces resolution and verification invariants", () => {
    const closed = { ...BASE, status: "closed", resolution: { kind: "completed", reason: "done" } };
    expect(errorOf(closed)).toBeNull();
    expect(errorOf({ ...closed, resolution: null })).toContain("resolution");
    expect(errorOf({ ...BASE, resolution: { kind: "completed", reason: "x" } })).toContain("resolution");
    expect(errorOf({ ...closed, resolution: { kind: "completed", reason: " " } })).toContain("reason");
    expect(errorOf({ ...closed, resolution: { kind: "duplicate", reason: "x" } })).toContain("duplicate_of");
    expect(errorOf({ ...closed, resolution: { kind: "completed", reason: "x", duplicate_of: "a1a1a1" } })).toContain("duplicate_of");
    expect(errorOf({ ...closed, resolution: { kind: "bogus", reason: "x" } })).toContain("kind");
    expect(errorOf({ ...BASE, verification: { command: "bun test" } })).toContain("verification");
    expect(errorOf({ ...closed, verification: { commit: "XYZ" } })).toContain("commit");
    expect(errorOf({ ...closed, verification: { command: "bun test", result: "pass", commit: "abc1234", dirty: false } })).toBeNull();
  });

  test("rejects framing errors", () => {
    expect(parseThread("k3v9qz", "# no block\n")).toMatchObject({ ok: false });
    expect(parseThread("k3v9qz", " ```json\n{}\n```\n")).toMatchObject({ ok: false });
    expect(parseThread("k3v9qz", "```json\n{}\n")).toMatchObject({ ok: false, error: expect.stringContaining("closing") });
    expect(parseThread("k3v9qz", "```json\n{nope}\n```\n\nbody")).toMatchObject({ ok: false, error: expect.stringContaining("not valid JSON") });
  });

  test("rejects duplicate keys at any depth", () => {
    expect(parseStrictJson('{"a":1,"a":2}')).toMatchObject({ ok: false });
    expect(parseStrictJson('{"a":{"b":1,"b":2}}')).toMatchObject({ ok: false });
    expect(parseStrictJson('{"a":[{"b":1},{"b":2}],"c":"a\\"a"}')).toMatchObject({ ok: true });
    expect(parseStrictJson('{"a":"x,\\"a\\":1","b":1}')).toMatchObject({ ok: true });
  });

  test("keeps the body verbatim, including leading blank lines past the separator", () => {
    const r = parseThread("k3v9qz", file(BASE, "\n\nindented start\n"));
    expect(r.ok && r.body).toBe("\n\nindented start\n");
  });

  test("ids are six Crockford base32 characters", () => {
    for (let i = 0; i < 200; i++) expect(newId()).toMatch(/^[0-9a-hjkmnp-tv-z]{6}$/);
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
