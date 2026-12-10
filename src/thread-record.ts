// A thread record: the fenced JSON metadata block plus a Markdown body.
// Format and field rules: CONVENTION.md -> Threads. Parsing is structural only.

import { parseStrictJson } from "./thread-json";

export const STATUSES = ["open", "active", "deferred", "closed"] as const;
export const KINDS = ["completed", "declined", "duplicate", "limitation", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];
export type Kind = (typeof KINDS)[number];

export interface Resolution { kind: Kind; reason: string; duplicate_of?: string }
export interface Verification { command?: string; result?: string; commit?: string; dirty?: boolean }

export interface ThreadRecord {
  schema: 1;
  id: string;
  title: string;
  status: Status;
  priority: number;
  parent: string | null;
  blocked_by: string[];
  user_blocker: string | null;
  resolution: Resolution | null;
  verification: Verification | null;
  created_at: string;
  extra: Record<string, unknown>; // unknown top-level keys, preserved on rewrite
}

// `<LL><N><RR>-<phrase>` (src/thread-id.ts), at most 48 characters. The full id is the
// thread's identity. Its five-character prefix is kept unique where possible but may be shared.
// The phrase can be renamed.
export const PREFIX_RE = /^[a-hjkmnp-tv-z]{2}[0-9]{3}$/;
export const ID_RE = /^(?=.{7,48}$)[a-hjkmnp-tv-z]{2}[0-9]{3}(?:-[a-z0-9]+)+$/;
export const prefixOf = (id: string): string => id.slice(0, 5);
// RFC 3339 to the second, with `Z` or a numeric offset. New records carry the
// writer's local offset so the date reads as the author's own day.
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;
const KNOWN_KEYS = [
  "schema", "id", "title", "status", "priority", "parent", "blocked_by",
  "user_blocker", "resolution", "verification", "created_at",
];

export function localTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

class RecordError extends Error {}
const fail = (message: string): never => {
  throw new RecordError(message);
};

function oneLine(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${field} must be a non-empty string`);
  const text = value as string;
  if (/[\r\n]/.test(text)) fail(`${field} must be one line`);
  if (text.length > max) fail(`${field} is longer than ${max} characters`);
  return text;
}

function stringList(value: unknown, field: string, valid: (s: string) => boolean, what: string): string[] {
  if (!Array.isArray(value)) return fail(`${field} must be an array`);
  const list = value.map((item) => (typeof item === "string" && valid(item) ? item : fail(`${field} has an invalid ${what}`)));
  if (new Set(list).size !== list.length) fail(`${field} has duplicate entries`);
  return [...list].sort();
}

function optionalId(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !ID_RE.test(value)) return fail(`${field} must be a thread id or null`);
  return value;
}

function onlyKeys(obj: Record<string, unknown>, allowed: string[], field: string): void {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail(`${field} has unknown key "${key}"`);
}

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function parseResolution(value: unknown): Resolution {
  const obj = asObject(value, "resolution");
  onlyKeys(obj, ["kind", "reason", "duplicate_of"], "resolution");
  if (!KINDS.includes(obj.kind as Kind)) fail(`resolution.kind must be one of ${KINDS.join(", ")}`);
  const kind = obj.kind as Kind;
  const res: Resolution = { kind, reason: oneLineOrLong(obj.reason, "resolution.reason") };
  if (kind === "duplicate") {
    if (typeof obj.duplicate_of !== "string" || !ID_RE.test(obj.duplicate_of)) fail("resolution.duplicate_of must be a thread id for kind duplicate");
    res.duplicate_of = obj.duplicate_of as string;
  } else if (obj.duplicate_of !== undefined) {
    fail("resolution.duplicate_of is only allowed for kind duplicate");
  }
  return res;
}

// A resolution reason may span lines, so only emptiness is checked.
function oneLineOrLong(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") return fail(`${field} must be a non-empty string`);
  return value;
}

function parseVerification(value: unknown): Verification {
  const obj = asObject(value, "verification");
  onlyKeys(obj, ["command", "result", "commit", "dirty"], "verification");
  const out: Verification = {};
  for (const key of ["command", "result"] as const) {
    if (obj[key] === undefined) continue;
    if (typeof obj[key] !== "string") fail(`verification.${key} must be a string`);
    out[key] = obj[key] as string;
  }
  if (obj.commit !== undefined) {
    if (typeof obj.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(obj.commit)) fail("verification.commit must be a lowercase hex SHA of 7 to 40 characters");
    out.commit = obj.commit as string;
  }
  if (obj.dirty !== undefined) {
    if (typeof obj.dirty !== "boolean") fail("verification.dirty must be a boolean");
    out.dirty = obj.dirty as boolean;
  }
  return out;
}

// Validates one record's own fields. Cross-record rules live in thread-graph.ts.
export function recordFromObject(obj: Record<string, unknown>): ThreadRecord {
  if (obj.schema !== 1) fail(`unsupported schema ${JSON.stringify(obj.schema)}; this marrow reads schema 1`);
  if (typeof obj.id !== "string" || !ID_RE.test(obj.id)) fail("id must be a thread id (CONVENTION.md -> Threads)");
  const status = obj.status ?? "open";
  if (!STATUSES.includes(status as Status)) fail(`status must be one of ${STATUSES.join(", ")}`);
  const priority = obj.priority ?? 2;
  if (!Number.isInteger(priority) || (priority as number) < 0 || (priority as number) > 4) fail("priority must be an integer from 0 to 4");
  if (typeof obj.created_at !== "string" || !TIMESTAMP_RE.test(obj.created_at) || Number.isNaN(Date.parse(obj.created_at))) {
    fail("created_at must be a YYYY-MM-DDTHH:MM:SS timestamp ending in Z or a ±HH:MM offset");
  }
  const userBlocker = obj.user_blocker ?? null;
  const record: ThreadRecord = {
    schema: 1,
    id: obj.id as string,
    title: oneLine(obj.title, "title", 200),
    status: status as Status,
    priority: priority as number,
    parent: optionalId(obj.parent ?? null, "parent"),
    blocked_by: stringList(obj.blocked_by ?? [], "blocked_by", (s) => ID_RE.test(s), "thread id"),
    user_blocker: userBlocker === null ? null : oneLine(userBlocker, "user_blocker", 500),
    resolution: obj.resolution == null ? null : parseResolution(obj.resolution),
    verification: obj.verification == null ? null : parseVerification(obj.verification),
    created_at: obj.created_at as string,
    extra: {},
  };
  for (const key of Object.keys(obj)) if (!KNOWN_KEYS.includes(key)) record.extra[key] = obj[key];
  if ((record.status === "closed") !== (record.resolution !== null)) fail("resolution must be set exactly when status is closed");
  if (record.verification !== null && record.status !== "closed") fail("verification is only allowed when status is closed");
  return record;
}

// `framing` is the text between the closing fence and the body: the fence's newline and up to one
// blank line, as the file has it. It is kept so a rewrite leaves it as it was. `body` is the
// rest and is what `show` prints.
export const CANONICAL_FRAMING = "\n\n";
export type ParseResult = { ok: true; record: ThreadRecord; body: string; framing: string } | { ok: false; error: string };

export function parseThread(fileId: string, text: string): ParseResult {
  if (!text.startsWith("```json\n")) return { ok: false, error: "metadata block must start at byte 0 with a ```json fence" };
  const rest = text.slice("```json\n".length);
  // Only \n and \r start the closing fence's line. The `m` flag's `^` would also match after U+2028
  // and U+2029, which JSON leaves unescaped inside strings.
  const close = /(?<![^\n\r])```$/m.exec(rest);
  if (!close) return { ok: false, error: "metadata block has no closing ``` fence" };
  const json = parseStrictJson(rest.slice(0, close.index));
  if (!json.ok) return json;
  try {
    const record = recordFromObject(asObject(json.value, "metadata block"));
    if (record.id !== fileId) fail(`id ${record.id} does not match the file name`);
    const after = rest.slice(close.index + 3);
    const framing = /^\n?\n?/.exec(after)![0];
    return { ok: true, record, body: after.slice(framing.length), framing };
  } catch (err) {
    if (err instanceof RecordError) return { ok: false, error: err.message };
    throw err;
  }
}

// The metadata block's object form: known keys in fixed order, then unknown keys sorted.
export function recordToObject(record: ThreadRecord): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const key of KNOWN_KEYS) meta[key] = record[key as keyof ThreadRecord];
  for (const key of Object.keys(record.extra).sort()) meta[key] = record.extra[key];
  return meta;
}

// Field validation for a record built in code (create, set, close).
export function tryRecord(obj: Record<string, unknown>): { ok: true; record: ThreadRecord } | { ok: false; error: string } {
  try {
    return { ok: true, record: recordFromObject(obj) };
  } catch (err) {
    if (err instanceof RecordError) return { ok: false, error: err.message };
    throw err;
  }
}

// `framing` is required: a loaded record passes the framing it had, and only record creation
// passes CANONICAL_FRAMING.
export function serializeThread(record: ThreadRecord, body: string, framing: string): string {
  return `\`\`\`json\n${JSON.stringify(recordToObject(record), null, 2)}\n\`\`\`${framing}${body}`;
}
