// Thread references: resolving a ref typed by a person, and following a renamed thread.
// The full id is the identity. Its five-character prefix is a shortcut, and the way a reference
// to a renamed thread is found, as long as no other thread shares the prefix.

import type { Records } from "./thread-graph";
import { PREFIX_RE, prefixOf } from "./thread-record";

// prefix -> the one id that has it; prefixes shared by several ids are left out.
function idsByPrefix(records: Records): Map<string, string> {
  const out = new Map<string, string>();
  const shared = new Set<string>();
  for (const id of records.keys()) {
    const prefix = prefixOf(id);
    if (out.has(prefix)) shared.add(prefix);
    out.set(prefix, id);
  }
  for (const prefix of shared) out.delete(prefix);
  return out;
}

// A reference whose phrase is out of date (the thread was renamed) still names its thread by
// prefix when that prefix belongs to one thread; otherwise it stays unresolved and is reported. Points each such reference at the current id in memory, so nothing downstream sees
// a stale id, and reports one entry per reference. A write of that record saves the current id.
export function healRefs(records: Records): Array<{ id: string; message: string }> {
  const byPrefix = idsByPrefix(records);
  const stale: Array<{ id: string; message: string }> = [];
  for (const [id, l] of records) {
    const r = l.record;
    const current = (field: string, to: string): string => {
      const now = records.has(to) ? to : byPrefix.get(prefixOf(to)) ?? to;
      if (now !== to) stale.push({ id, message: `${field} ${to} is now ${now}` });
      return now;
    };
    if (r.parent) r.parent = current("parent", r.parent);
    r.blocked_by = [...new Set(r.blocked_by.map((b) => current("blocked_by", b)))].sort();
    if (r.resolution?.duplicate_of) r.resolution.duplicate_of = current("resolution.duplicate_of", r.resolution.duplicate_of);
  }
  return stale;
}

// The groups of ids that share a prefix, one per prefix, each sorted, in prefix order. Such a
// prefix names no single thread, so `doctor` and `sync` report it.
export function sharedPrefixes(ids: Iterable<string>): Array<{ prefix: string; ids: string[] }> {
  const groups = Map.groupBy([...ids].sort(), prefixOf);
  return [...groups].filter(([, members]) => members.length > 1).map(([prefix, members]) => ({ prefix, ids: members }));
}

const MIN_PREFIX = 3;

export type Resolved = { id: string; renamedFrom?: string } | { error: string };

// Accepts `<id>`, an id's prefix (`kt237`), any unique start of an id, a unique start of an id's
// phrase, or any of those as `<project>#<ref>` where project is one of `projectNames`. A ref
// that begins with a thread's prefix but has an out-of-date phrase still resolves when only one
// thread has that prefix; `renamedFrom` then holds the ref as given. Order: id, id start,
// phrase start, prefix.
export function resolveRef(ref: string, records: Records, projectNames: string[]): Resolved {
  let name = ref;
  const hash = ref.lastIndexOf("#");
  if (hash >= 0) {
    if (!projectNames.includes(ref.slice(0, hash))) return { error: `ref ${ref} names a different project` };
    name = ref.slice(hash + 1);
  }
  if (records.has(name)) return { id: name };
  if (name.length >= MIN_PREFIX) {
    const ids = [...records.keys()].sort();
    const phraseOf = (id: string): string => id.slice(id.indexOf("-") + 1);
    for (const hits of [ids.filter((id) => id.startsWith(name)), ids.filter((id) => id.includes("-") && phraseOf(id).startsWith(name))]) {
      if (hits.length === 1) return { id: hits[0] };
      if (hits.length > 1) return { error: `ambiguous ref ${ref}: matches ${hits.join(", ")}` };
    }
  }
  const prefix = name.slice(0, name.indexOf("-") < 0 ? undefined : name.indexOf("-"));
  const byPrefix = PREFIX_RE.test(prefix) ? [...records.keys()].filter((id) => prefixOf(id) === prefix) : [];
  if (byPrefix.length === 1) return { id: byPrefix[0], renamedFrom: name };
  if (byPrefix.length > 1) return { error: `ambiguous ref ${ref}: matches ${byPrefix.sort().join(", ")}` };
  return { error: `unknown thread: ${ref}` };
}
