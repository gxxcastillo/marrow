// Lifecycle mutations as pure functions over one record. Each returns the new
// record or a refusal; thread-store.ts then validates the whole graph and writes.

import { isBlocked, unfinishedBlockers, childrenOf, type Loaded, type Records } from "./thread-graph";
import { recordToObject, tryRecord, localTimestamp, type Kind, type Status, type ThreadRecord, type Verification } from "./thread-record";

// code 1 = failed validation; 2 = usage error the CLI reports with its usage line.
export interface Refusal { code: 1 | 2; message: string }
export type OpResult = { ok: true; record: ThreadRecord; body: string } | { ok: false; refusal: Refusal };

const refuse = (message: string, code: 1 | 2 = 1): OpResult => ({ ok: false, refusal: { code, message } });

function build(obj: Record<string, unknown>, body: string): OpResult {
  const result = tryRecord(obj);
  return result.ok ? { ok: true, record: result.record, body } : refuse(result.error);
}

export interface CreateInput { title: string; slug?: string; priority?: number; parent?: string; blockedBy?: string[]; aliases?: string[] }

export function applyCreate(id: string, input: CreateInput): OpResult {
  return build({
    schema: 1, id, title: input.title, status: "open", priority: input.priority ?? 2,
    parent: input.parent ?? null, blocked_by: input.blockedBy ?? [], user_blocker: null,
    aliases: input.aliases ?? [], resolution: null, verification: null, created_at: localTimestamp(),
  }, "## Context\n");
}

export interface SetChange {
  title?: string;
  status?: Status;
  priority?: number;
  parent?: string | null; // null clears
  addBlockers?: string[];
  removeBlockers?: string[];
  userBlocker?: string | null; // null clears
  addAliases?: string[];
  removeAliases?: string[];
}

function editList(current: string[], add: string[] = [], remove: string[] = [], what: string): string[] | string {
  const set = new Set(current);
  for (const item of remove) {
    if (!set.has(item)) return `${item} is not in ${what}`;
    set.delete(item);
  }
  for (const item of add) set.add(item);
  return [...set];
}

export function applySet(target: Loaded, records: Records, change: SetChange): OpResult {
  const r = target.record;
  const obj = recordToObject(r);
  if (change.title !== undefined) obj.title = change.title;
  if (change.priority !== undefined) obj.priority = change.priority;
  if (change.parent !== undefined) obj.parent = change.parent;
  if (change.userBlocker !== undefined) obj.user_blocker = change.userBlocker;

  const blockers = editList(r.blocked_by, change.addBlockers, change.removeBlockers, "blocked_by");
  if (typeof blockers === "string") return refuse(blockers);
  obj.blocked_by = blockers;
  const aliases = editList(r.aliases, change.addAliases, change.removeAliases, "aliases");
  if (typeof aliases === "string") return refuse(aliases);
  obj.aliases = aliases;

  if (change.status === "closed") return refuse("use `marrow thread close` to close a thread", 2);
  if (change.status !== undefined && change.status !== r.status) {
    if (r.status === "closed") {
      if (change.status !== "open") return refuse("a closed thread can only be reopened with --status open");
      obj.resolution = null;
      obj.verification = null;
    }
    obj.status = change.status;
  }

  const built = build(obj, target.body);
  if (!built.ok) return built;
  if (built.record.status === "active" && r.status !== "active" && isBlocked(built.record, records)) {
    const why = built.record.user_blocker !== null ? "a user blocker" : `unfinished blocker ${unfinishedBlockers(built.record, records).join(", ")}`;
    return refuse(`cannot make ${r.id} active: it has ${why}`);
  }
  return built;
}

export interface CloseInput {
  kind: Kind;
  reason: string;
  duplicateOf?: string;
  verification?: Verification;
}

export async function applyClose(
  target: Loaded,
  records: Records,
  input: CloseInput,
  commitExists: (sha: string) => Promise<boolean>,
): Promise<OpResult> {
  const r = target.record;
  if (r.status === "closed") return refuse(`${r.id} is already closed`);
  const open = childrenOf(r.id, records).filter((c) => c.record.status !== "closed");
  if (open.length > 0) {
    return refuse(`${r.id} has unfinished children (${open.map((c) => c.record.id).join(", ")}); resolve or reparent them first`);
  }
  const v = input.verification;
  if (v?.commit !== undefined && !/^[0-9a-f]{7,40}$/.test(v.commit)) {
    return refuse("verification commit must be a lowercase hex SHA of 7 to 40 characters");
  }
  if (v?.commit !== undefined && !(await commitExists(v.commit))) {
    return refuse(`verification commit ${v.commit} does not exist in the parent repository`);
  }
  const resolution: Record<string, unknown> = { kind: input.kind, reason: input.reason };
  if (input.duplicateOf !== undefined) resolution.duplicate_of = input.duplicateOf;
  const verification: Record<string, unknown> = {};
  for (const key of ["command", "result", "commit", "dirty"] as const) if (v?.[key] !== undefined) verification[key] = v[key];
  return build(
    { ...recordToObject(r), status: "closed", resolution, verification: Object.keys(verification).length > 0 ? verification : null },
    target.body,
  );
}
