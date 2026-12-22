// Loading a project's thread records and validating the graph between them.
// Structural checks only: marrow never interprets a thread body. Its one content scan is for
// conflict markers (spec/architecture.md).

import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { hasConflictMarkers } from "./conflicts";
import { ID_RE, parseThread, type ThreadRecord } from "./thread-record";
import { healRefs, sharedPrefixes } from "./thread-refs";

export { resolveRef, type Resolved } from "./thread-refs";

// `framing` is the file's text between the closing fence and `body`, kept for rewrites. It is
// not part of the record and is never shown.
export interface Loaded { record: ThreadRecord; body: string; framing: string; hash: string }
export interface Problem { file: string; message: string }
export type Records = Map<string, Loaded>;

export const THREADS_DIR = "threads";
export const TEMP_PREFIX = ".tmp-";

// The one opt-in rule for a thread record file: a file or symlink named `<id>.md`.
type Entry = Pick<Dirent, "name" | "isFile" | "isSymbolicLink">;
const isMdFile = (e: Entry): boolean => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".md");
export const isRecordFile = (e: Entry): boolean => isMdFile(e) && ID_RE.test(e.name.slice(0, -3));

// Ids of the record files by name alone, without reading them.
export async function threadIds(agentsPath: string): Promise<string[]> {
  try {
    const entries = await readdir(path.join(agentsPath, THREADS_DIR), { withFileTypes: true });
    return entries.filter(isRecordFile).map((e) => e.name.slice(0, -3));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

export const hasThreadFiles = async (agentsPath: string): Promise<boolean> => (await threadIds(agentsPath)).length > 0;

export function sha256Hex(bytes: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

const problem = (id: string, message: string): Problem => ({ file: `${THREADS_DIR}/${id}.md`, message });

// Parses every `threads/*.md`. Reserved temp files and non-.md entries are not records.
// Invalid files are reported and left out of `records`, never silently dropped. `stale` lists
// references to a thread's old name, already pointed at its current id.
// One directory listing serves the whole load. `temps` are reserved temp entries of any type,
// sorted. `candidates` counts the validly named files and symlinks, whether or not they parse.
// `marked` names the record files that hold conflict markers, parsed or not.
export interface LoadedThreads { records: Records; problems: Problem[]; stale: Problem[]; temps: string[]; candidates: number; marked: string[] }
export async function loadThreads(agentsPath: string): Promise<LoadedThreads> {
  const dir = path.join(agentsPath, THREADS_DIR);
  const records: Records = new Map();
  const problems: Problem[] = [];
  const marked: string[] = [];
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { records, problems, stale: [], temps: [], candidates: 0, marked };
    throw err;
  }
  const temps = dirents.map((e) => e.name).filter((n) => n.startsWith(TEMP_PREFIX)).sort();
  const mdEntries = dirents.filter((e) => isMdFile(e) && !e.name.startsWith(TEMP_PREFIX));
  let candidates = 0;
  for (const entry of mdEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const name = entry.name;
    const id = name.slice(0, -3);
    const file = `${THREADS_DIR}/${name}`;
    if (!isRecordFile(entry)) {
      problems.push({ file, message: "file name is not a thread id" });
      continue;
    }
    candidates++;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(path.join(dir, name)));
    } catch (err) {
      problems.push({ file, message: `cannot read file (${(err as NodeJS.ErrnoException).code ?? "error"})` });
      continue;
    }
    if (hasConflictMarkers(bytes)) marked.push(file);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      problems.push({ file, message: "file is not valid UTF-8" });
      continue;
    }
    const parsed = parseThread(id, text);
    if (parsed.ok) records.set(id, { record: parsed.record, body: parsed.body, framing: parsed.framing, hash: sha256Hex(bytes) });
    else problems.push({ file, message: parsed.error });
  }
  return { records, problems, stale: healRefs(records).map((s) => problem(s.id, s.message)), temps, candidates, marked };
}

// What `status` and `doctor` report: files with problems (parse or graph), leftover
// stale references, leftover reserved temp files, and user blockers on open or active threads (deferred work is
// set aside on purpose, so it does not ask for attention). A project with no threads/
// directory is healthy.
// `hasRecordFiles` is what `hasThreadFiles` answers, taken from the same listing.
export interface ThreadHealth { invalid: string[]; stale: string[]; temps: string[]; userBlockers: Array<{ id: string; text: string }>; hasRecordFiles: boolean; sharedPrefixes: ReturnType<typeof sharedPrefixes> }
export async function threadHealth(agentsPath: string): Promise<ThreadHealth> {
  const { records, problems, stale: staleRefs, temps, candidates } = await loadThreads(agentsPath);
  const invalid = [...new Set([...problems, ...graphProblems(records)].map((p) => p.file))].sort();
  const stale = [...new Set(staleRefs.map((p) => p.file))].sort();
  const userBlockers = [...records.values()]
    .filter((l) => l.record.user_blocker !== null && (l.record.status === "open" || l.record.status === "active"))
    .sort(byPriority)
    .map((l) => ({ id: l.record.id, text: l.record.user_blocker as string }));
  return { invalid, stale, temps, userBlockers, hasRecordFiles: candidates > 0, sharedPrefixes: sharedPrefixes(records.keys()) };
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

// Parent id -> children in byPriority order, built in one pass over one set of records. It is
// a plain value owned by the caller: never stored, so it cannot outlive an edit to `records`.
export type ChildIndex = ReadonlyMap<string, readonly Loaded[]>;

export function indexChildren(records: Records): ChildIndex {
  const index = new Map<string, Loaded[]>();
  for (const l of [...records.values()].sort(byPriority)) {
    const parent = l.record.parent;
    if (parent === null) continue;
    const list = index.get(parent);
    if (list) list.push(l);
    else index.set(parent, [l]);
  }
  return index;
}

// With an index, a lookup is a map read. Without one, a single lookup is one filter-then-sort
// pass, cheaper than building the whole index.
export const childrenOf = (id: string, records: Records, index?: ChildIndex): readonly Loaded[] =>
  index
    ? index.get(id) ?? []
    : [...records.values()].filter((l) => l.record.parent === id).sort(byPriority);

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
export const isReady = (r: ThreadRecord, records: Records, index?: ChildIndex): boolean =>
  r.status === "open" && !isBlocked(r, records) && childrenOf(r.id, records, index).every((c) => c.record.status === "closed");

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

// Cross-record rules. The caller has already counted parse failures separately.
export function graphProblems(records: Records): Problem[] {
  const out: Problem[] = [];
  const ids = [...records.keys()].sort();
  const children = indexChildren(records);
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
    if (r.status === "closed") {
      const open = childrenOf(id, records, children).filter((c) => c.record.status !== "closed");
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
      ...childrenOf(id, records, children).map((c) => c.record.id).filter(unclosed),
      ...unfinishedBlockers(records.get(id)!.record, records),
    ].filter((to) => to !== id)],
  ];
  for (const [label, next] of cycles) {
    const cycle = findCycle(ids, next);
    if (cycle) out.push(problem(cycle[0], `${label} cycle: ${cycle.join(" -> ")}`));
  }
  return out;
}
