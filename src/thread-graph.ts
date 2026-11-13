// Loading a project's thread records and validating the graph between them.
// Structural checks only: marrow never reads a thread body (spec/architecture.md).

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { ID_RE, parseThread, type ThreadRecord } from "./thread-record";

export interface Loaded { record: ThreadRecord; body: string; hash: string }
export interface Problem { file: string; message: string }
export type Records = Map<string, Loaded>;

export const THREADS_DIR = "threads";
export const TEMP_PREFIX = ".tmp-";

export function sha256Hex(bytes: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

const problem = (id: string, message: string): Problem => ({ file: `${THREADS_DIR}/${id}.md`, message });

// Parses every `threads/*.md`. Reserved temp files and non-.md entries are not records.
// Invalid files are reported and left out of `records`, never silently dropped.
export async function loadThreads(agentsPath: string): Promise<{ records: Records; problems: Problem[] }> {
  const dir = path.join(agentsPath, THREADS_DIR);
  const records: Records = new Map();
  const problems: Problem[] = [];
  let entries: string[];
  try {
    entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { records, problems };
    throw err;
  }
  for (const name of entries.filter((n) => n.endsWith(".md") && !n.startsWith(TEMP_PREFIX)).sort()) {
    const id = name.slice(0, -3);
    const file = `${THREADS_DIR}/${name}`;
    if (!ID_RE.test(id)) {
      problems.push({ file, message: "file name is not a thread id" });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(path.join(dir, name)));
    } catch (err) {
      problems.push({ file, message: `cannot read file (${(err as NodeJS.ErrnoException).code ?? "error"})` });
      continue;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      problems.push({ file, message: "file is not valid UTF-8" });
      continue;
    }
    const parsed = parseThread(id, text);
    if (parsed.ok) records.set(id, { record: parsed.record, body: parsed.body, hash: sha256Hex(bytes) });
    else problems.push({ file, message: parsed.error });
  }
  return { records, problems };
}

// What `status` and `doctor` report: files with problems (parse or graph), leftover
// reserved temp files, and user blockers on open or active threads (deferred work is
// set aside on purpose, so it does not ask for attention). A project with no threads/
// directory is healthy.
export interface ThreadHealth { invalid: string[]; temps: string[]; userBlockers: Array<{ id: string; text: string }> }
export async function threadHealth(agentsPath: string): Promise<ThreadHealth> {
  const { records, problems } = await loadThreads(agentsPath);
  const invalid = [...new Set([...problems, ...graphProblems(records)].map((p) => p.file))].sort();
  let temps: string[] = [];
  try {
    temps = (await readdir(path.join(agentsPath, THREADS_DIR))).filter((n) => n.startsWith(TEMP_PREFIX)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const userBlockers = [...records.values()]
    .filter((l) => l.record.user_blocker !== null && (l.record.status === "open" || l.record.status === "active"))
    .sort(byPriority)
    .map((l) => ({ id: l.record.id, text: l.record.user_blocker as string }));
  return { invalid, temps, userBlockers };
}

// Returns one cycle (as a closed id path) reachable through `next`, or null.
function findCycle(ids: string[], next: (id: string) => string[]): string[] | null {
  const state = new Map<string, 1 | 2>(); // 1 = on the current path, 2 = finished
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    for (const to of next(id)) {
      if (state.get(to) === 1) return [...stack.slice(stack.indexOf(to)), to];
      if (!state.has(to)) {
        const found = visit(to);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of ids) {
    if (!state.has(id)) {
      const found = visit(id);
      if (found) return found;
    }
  }
  return null;
}

export const childrenOf = (id: string, records: Records): Loaded[] =>
  [...records.values()].filter((l) => l.record.parent === id).sort(byPriority);

// Priority, then oldest first (created_at compared as an instant, since offsets differ), then id.
export function byPriority(a: Loaded, b: Loaded): number {
  return a.record.priority - b.record.priority
    || Date.parse(a.record.created_at) - Date.parse(b.record.created_at)
    || (a.record.id < b.record.id ? -1 : 1);
}

export function unfinishedBlockers(r: ThreadRecord, records: Records): string[] {
  return r.blocked_by.filter((id) => {
    const blocker = records.get(id);
    return blocker !== undefined && blocker.record.status !== "closed";
  });
}

export const isBlocked = (r: ThreadRecord, records: Records): boolean =>
  r.user_blocker !== null || unfinishedBlockers(r, records).length > 0;

// A parent waits on each unfinished child (the same edge the wait-view cycle check uses),
// so it is not ready until every child is closed.
export const isReady = (r: ThreadRecord, records: Records): boolean =>
  r.status === "open" && !isBlocked(r, records) && childrenOf(r.id, records).every((c) => c.record.status === "closed");

// Root-first chain of ancestors. Stops at a missing parent or a repeat, so it
// terminates on a graph that graphProblems would reject.
export function ancestorsOf(id: string, records: Records): ThreadRecord[] {
  const chain: ThreadRecord[] = [];
  const seen = new Set([id]);
  for (let cur = records.get(id)?.record.parent; cur && !seen.has(cur); ) {
    const parent = records.get(cur);
    if (!parent) break;
    seen.add(cur);
    chain.unshift(parent.record);
    cur = parent.record.parent;
  }
  return chain;
}

const MIN_PREFIX = 3;

// Accepts `<id>`, `<alias>`, a unique id prefix, a unique prefix of an id's phrase, or any of
// those as `<project>#<ref>` where project is one of `projectNames`. Order: id, alias, prefixes.
export function resolveRef(ref: string, records: Records, projectNames: string[]): { id: string } | { error: string } {
  let name = ref;
  const hash = ref.lastIndexOf("#");
  if (hash >= 0) {
    if (!projectNames.includes(ref.slice(0, hash))) return { error: `ref ${ref} names a different project` };
    name = ref.slice(hash + 1);
  }
  if (records.has(name)) return { id: name };
  for (const l of records.values()) if (l.record.aliases.includes(name)) return { id: l.record.id };
  if (name.length >= MIN_PREFIX) {
    const ids = [...records.keys()].sort();
    const phraseOf = (id: string): string => id.slice(id.indexOf("-") + 1);
    for (const hits of [ids.filter((id) => id.startsWith(name)), ids.filter((id) => id.includes("-") && phraseOf(id).startsWith(name))]) {
      if (hits.length === 1) return { id: hits[0] };
      if (hits.length > 1) return { error: `ambiguous ref ${ref}: matches ${hits.join(", ")}` };
    }
  }
  return { error: `unknown thread: ${ref}` };
}

// Cross-record rules. The caller has already counted parse failures separately.
export function graphProblems(records: Records): Problem[] {
  const out: Problem[] = [];
  const ids = [...records.keys()].sort();
  const aliasOwner = new Map<string, string>();
  const checkRef = (from: string, field: string, to: string): boolean => {
    if (to === from) out.push(problem(from, `${field} refers to the thread itself`));
    else if (!records.has(to)) out.push(problem(from, `${field} ${to} does not exist`));
    else return true;
    return false;
  };

  for (const id of ids) {
    const r = records.get(id)!.record;
    if (r.parent) checkRef(id, "parent", r.parent);
    for (const b of r.blocked_by) checkRef(id, "blocked_by", b);
    if (r.resolution?.duplicate_of) checkRef(id, "resolution.duplicate_of", r.resolution.duplicate_of);
    for (const alias of r.aliases) {
      if (records.has(alias)) out.push(problem(id, `alias ${alias} equals a thread id`));
      const owner = aliasOwner.get(alias);
      if (owner) out.push(problem(id, `alias ${alias} is already used by ${owner}`));
      else aliasOwner.set(alias, id);
    }
    if (r.status === "closed") {
      const open = childrenOf(id, records).filter((c) => c.record.status !== "closed");
      if (open.length > 0) out.push(problem(id, `closed but child ${open.map((c) => c.record.id).join(", ")} is not closed`));
    }
  }

  const live = (to: string, from: string) => to !== from && records.has(to);
  const unclosed = (id: string) => records.get(id)!.record.status !== "closed";
  const cycles: Array<[string, (id: string) => string[]]> = [
    ["parent", (id) => [records.get(id)!.record.parent].filter((p): p is string => !!p && live(p, id))],
    ["blocked_by", (id) => records.get(id)!.record.blocked_by.filter((b) => live(b, id))],
    ["duplicate_of", (id) => [records.get(id)!.record.resolution?.duplicate_of].filter((d): d is string => !!d && live(d, id))],
    // Wait graph: an unfinished parent waits on its unfinished children, and an
    // unfinished thread waits on its unfinished blockers.
    ["wait", (id) => !unclosed(id) ? [] : [
      ...childrenOf(id, records).map((c) => c.record.id).filter(unclosed),
      ...unfinishedBlockers(records.get(id)!.record, records),
    ].filter((to) => to !== id)],
  ];
  for (const [label, next] of cycles) {
    const cycle = findCycle(ids, next);
    if (cycle) out.push(problem(cycle[0], `${label} cycle: ${cycle.join(" -> ")}`));
  }
  return out;
}
