// Text and JSON renderings of thread records for `marrow thread show` and `list`.

import { ancestorsOf, childrenOf, isBlocked, unfinishedBlockers, type Loaded, type Records } from "./thread-graph";
import { recordToObject, type ThreadRecord } from "./thread-record";

const brief = (r: ThreadRecord) => ({ id: r.id, title: r.title, status: r.status });

export function listLine(r: ThreadRecord, records: Records): string {
  const marks = [
    unfinishedBlockers(r, records).length > 0 ? "[blocked]" : "",
    r.user_blocker !== null ? "[user]" : "",
    r.aliases.length > 0 ? `(${r.aliases.join(", ")})` : "",
  ].filter(Boolean);
  return [`${r.id}  P${r.priority}  ${r.status}  ${r.title}`, ...marks].join("  ");
}

export const listJson = (l: Loaded, records: Records) => ({ ...recordToObject(l.record), blocked: isBlocked(l.record, records) });

export function showJson(l: Loaded, records: Records) {
  const r = l.record;
  return {
    record: recordToObject(r),
    body: l.body,
    ancestors: ancestorsOf(r.id, records).map(brief),
    children: childrenOf(r.id, records).map((c) => brief(c.record)),
    blockers: r.blocked_by.map((id) => (records.has(id) ? brief(records.get(id)!.record) : { id, title: null, status: null })),
    blocked: isBlocked(r, records),
    version: l.hash,
  };
}

export function showText(key: string, l: Loaded, records: Records): string {
  const r = l.record;
  const view = showJson(l, records);
  const row = (b: { id: string; title: string | null; status: string | null }) => `  ${b.id}  ${b.status ?? "missing"}  ${b.title ?? ""}`.trimEnd();
  const lines = [`${key}#${r.id}  ${r.title}`, `status: ${r.status}  priority: ${r.priority}${view.blocked ? "  (blocked)" : ""}`];
  if (r.aliases.length > 0) lines.push(`aliases: ${r.aliases.join(", ")}`);
  if (r.user_blocker !== null) lines.push(`user blocker: ${r.user_blocker}`);
  if (r.resolution) {
    lines.push(`resolution: ${r.resolution.kind}${r.resolution.duplicate_of ? ` of ${r.resolution.duplicate_of}` : ""} — ${r.resolution.reason}`);
  }
  if (r.verification) {
    const v = r.verification;
    lines.push(`verification: ${[v.command && `command=${v.command}`, v.result && `result=${v.result}`, v.commit && `commit=${v.commit}`, v.dirty !== undefined && `dirty=${v.dirty}`].filter(Boolean).join(" ")}`);
  }
  lines.push(`created: ${r.created_at}`, `version: ${l.hash}  (pass as --expect to set/close)`);
  if (view.ancestors.length > 0) lines.push("", "Ancestors (root first):", ...view.ancestors.map(row));
  if (view.children.length > 0) lines.push("", "Children:", ...view.children.map(row));
  if (view.blockers.length > 0) lines.push("", "Blocked by:", ...view.blockers.map(row));
  lines.push("", "---", l.body.trimEnd());
  return lines.join("\n");
}
