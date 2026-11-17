// Resolving refs against the graph a mutation loaded under the writer lock.

import type { Records } from "./thread-graph";
import { resolveRef, type Resolved } from "./thread-refs";

// The stderr line for a ref that matched by prefix after its phrase changed, so the old spelling gets fixed.
export const renamedNotice = (r: Resolved): string | null => ("id" in r && r.renamedFrom ? `thread: ${r.renamedFrom} is now ${r.id}` : null);

// Resolves refs by field name, so callers never recover meaning from list positions. Each ref
// that matched by an old phrase adds a `thread: <old> is now <new>` notice. A supplied empty
// string is a ref like any other and fails as an unknown thread. A string result is an error message.
export function resolveNamed<K extends string>(
  refs: Record<K, string[]>,
  records: Records,
  names: string[],
  notices: string[],
): Record<K, string[]> | string {
  const out = {} as Record<K, string[]>;
  for (const key of Object.keys(refs) as K[]) {
    out[key] = [];
    for (const ref of refs[key]) {
      const r = resolveRef(ref, records, names);
      if ("error" in r) return `thread: ${r.error}`;
      const notice = renamedNotice(r);
      if (notice) notices.push(notice);
      out[key].push(r.id);
    }
  }
  return out;
}
