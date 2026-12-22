// Single-record thread writes. Protocol: spec/cli.md -> thread -> Write protocol.

import { link, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { graphProblems, loadThreads, sha256Hex, THREADS_DIR, type Loaded, type Problem, type Records } from "./thread-graph";
import { applyCreate, type CreateInput, type OpResult, type Refusal } from "./thread-ops";
import { candidateIds } from "./thread-id";
import { errCode, errText } from "./thread-errors";
import { acquireLock } from "./thread-lock";
import { prepareWrites } from "./thread-prepare";
import { updateFirstThreadReadme, type ReadmeTarget } from "./thread-readme";
import { CANONICAL_FRAMING, serializeThread, type ThreadRecord } from "./thread-record";
import { resolveNamed } from "./thread-resolve";
import { discardTemp, tempPath, writeText, type FsHooks } from "./thread-temp";

// `notices` are stderr lines about how refs resolved (`thread: <old> is now <new>`). They
// are reported on success and on failure.
export type WriteResult =
  | { ok: true; id: string; warnings: string[]; notices?: string[] }
  | { ok: false; code: 1 | 2 | 3; messages: string[]; notices?: string[] };

// Test seams. A barrier hook runs at one exact point of the protocol so a test can
// act there deterministically; `FsHooks` replace single filesystem calls to inject a failure.
export interface WriteHooks extends FsHooks {
  beforeLock?: () => Promise<void>; // refs handed over, writer lock not yet acquired
  beforePrepare?: () => Promise<void>; // validated, ignore rule and directory not yet prepared
  newId?: () => string;
  beforeLink?: (final: string) => Promise<void>; // temp written, record not yet published
  afterLink?: () => Promise<void>;
  beforeRecheck?: () => Promise<void>; // temp written, hash not yet rechecked
  afterRenameLink?: () => Promise<void>; // rename only: new name linked, old file not yet removed
  afterRecheck?: () => Promise<void>; // hash rechecked, rename not yet done: the documented race window
}
// `names` are the project names a `<project>#<ref>` ref may start with.
// With `readme`, the first thread also updates the README persistence block.
export interface StoreEnv { agentsPath: string; names?: string[]; readme?: ReadmeTarget; hooks?: WriteHooks }

// What an operation sees under the writer lock: the validated graph, ref resolution against
// it, and the one preparation step that must precede every reserved temp file.
export interface Mutation {
  env: StoreEnv;
  records: Records;
  stale: Problem[]; // references that name a thread by an old phrase; `records` already point at the current ids
  prepared: boolean;
  resolve<K extends string>(refs: Record<K, string[]>): Record<K, string[]> | string; // a string is an error message
  prepare(): Promise<WriteResult | null>; // idempotent; a result is a refusal
}

export type Failure = Extract<WriteResult, { ok: false }>;
export const failed = (code: 1 | 2 | 3, ...messages: string[]): Failure => ({ ok: false, code, messages });

// Protocol steps 1, 2 and 6: lock, load and validate, release. The operation then decides
// (step 3), prepares (step 4) and publishes (step 5). Refs are resolved here, under the
// lock, never from an earlier read.
export async function withMutation(env: StoreEnv, fn: (m: Mutation) => Promise<WriteResult>): Promise<WriteResult> {
  await env.hooks?.beforeLock?.();
  const lock = await acquireLock(env.agentsPath);
  if (typeof lock === "string") return failed(1, lock);
  try {
    const { records, problems, stale } = await loadThreads(env.agentsPath);
    const all = [...problems, ...graphProblems(records)];
    if (all.length > 0) {
      return failed(1, ...all.map((p) => `${p.file}: ${p.message}; no records changed. Repair the file by hand, then retry.`));
    }
    const notices: string[] = [];
    const m: Mutation = {
      env, records, stale, prepared: false,
      resolve: (refs) => resolveNamed(refs, records, env.names ?? [], notices),
      prepare: async () => {
        if (m.prepared) return null;
        await env.hooks?.beforePrepare?.();
        const error = await prepareWrites(env.agentsPath, env.hooks);
        if (error) return failed(1, error);
        m.prepared = true;
        return null;
      },
    };
    const result = await fn(m);
    return notices.length > 0 ? { ...result, notices } : result;
  } finally {
    await lock.release();
  }
}

function postProblems(records: Records, record: ThreadRecord, body: string): string[] {
  const next = new Map(records).set(record.id, { record, body, framing: "", hash: "" });
  return graphProblems(next).map((p) => `${p.file}: ${p.message}`);
}

export const threadPath = (agentsPath: string, id: string): string => path.join(agentsPath, THREADS_DIR, `${id}.md`);

// Every reserved temp file is created here, so none can exist before `prepare` has run.
// A failed write throws; the caller reports it with `tmp` and removes whatever was left.
export async function writeTemp(m: Mutation, tmp: string, text: string): Promise<void> {
  if (!m.prepared) throw new Error("thread: a temp file was requested before the write was prepared");
  await writeText(m.env.hooks, tmp, text, "wx");
}

// A failure that also reports a temp file that could not be removed. The file stays for the user.
export const noteLeftover = (f: Failure, leftover: string | null): Failure =>
  leftover === null ? f : { ...f, messages: [...f.messages, `thread: ${leftover}`] };

// `input.parent` and `input.blockedBy` are refs as typed. They resolve against the graph
// loaded under the writer lock.
export function createThread(env: StoreEnv, input: CreateInput): Promise<WriteResult> {
  return withMutation(env, async (m) => {
    const { records } = m;
    const refs = m.resolve({ parent: input.parent === undefined ? [] : [input.parent], blockedBy: input.blockedBy ?? [] });
    if (typeof refs === "string") return failed(1, refs);
    const resolved: CreateInput = { ...input, parent: refs.parent[0], blockedBy: refs.blockedBy };

    const candidates = env.hooks?.newId ? Array.from({ length: 10 }, env.hooks.newId) : candidateIds(input.title, records.keys(), new Date(), input.slug);
    for (const id of candidates) {
      if (records.has(id)) continue;
      const op = applyCreate(id, resolved);
      if (!op.ok) return failed(op.refusal.code, op.refusal.message);
      const problems = postProblems(records, op.record, op.body);
      if (problems.length > 0) return failed(1, ...problems);

      const refusal = await m.prepare();
      if (refusal) return refusal;
      const tmp = tempPath(env.agentsPath, id);
      const final = threadPath(env.agentsPath, id);
      try {
        await writeTemp(m, tmp, serializeThread(op.record, op.body, CANONICAL_FRAMING));
      } catch (err) {
        return noteLeftover(failed(1, `thread: cannot write ${tmp}: ${errText(err)}`), await discardTemp(env.hooks, tmp));
      }
      try {
        await env.hooks?.beforeLink?.(final);
        await link(tmp, final); // publishes a complete record; refuses an existing path
      } catch (err) {
        const leftover = await discardTemp(env.hooks, tmp);
        if (errCode(err) === "EEXIST" && leftover === null) continue;
        return noteLeftover(failed(1, `thread: cannot publish ${final}: ${errText(err)}`), leftover);
      }
      await env.hooks?.afterLink?.();
      const leftover = await discardTemp(env.hooks, tmp);
      const warnings = leftover === null ? [] : [`thread: published ${id}; ${leftover}`];
      // Still under the writer lock: `records` was empty when this writer loaded it.
      if (records.size === 0 && env.readme) warnings.push(...(await updateFirstThreadReadme(env.agentsPath, env.readme, env.hooks)));
      return { ok: true, id, warnings };
    }
    return failed(1, "thread: no unused id for today: every id with this phrase exists, or the title has no usable words");
  });
}

export const staleFailure = (id: string): Failure =>
  failed(3, `thread: ${id} changed since it was read; run \`marrow thread show ${id}\`, review it, then retry if the change still applies`);

// Replaces one existing record file with a complete new version, unless the file no longer has
// the hash it was read with. Returns null on success. The mutation must be prepared.
export async function replaceRecord(m: Mutation, id: string, next: Pick<Loaded, "record" | "body" | "framing">, readHash: string): Promise<Failure | null> {
  const { env } = m;
  const final = threadPath(env.agentsPath, id);
  const tmp = tempPath(env.agentsPath, id);
  try {
    await writeTemp(m, tmp, serializeThread(next.record, next.body, next.framing));
  } catch (err) {
    return noteLeftover(failed(1, `thread: cannot write ${tmp}: ${errText(err)}`), await discardTemp(env.hooks, tmp));
  }
  try {
    await env.hooks?.beforeRecheck?.();
    let current: string | null = null;
    try {
      current = sha256Hex(new Uint8Array(await readFile(final)));
    } catch { /* missing now: treated as changed */ }
    if (current !== readHash) {
      return noteLeftover(staleFailure(id), await discardTemp(env.hooks, tmp));
    }
    await env.hooks?.afterRecheck?.();
    await rename(tmp, final);
  } catch (err) {
    return noteLeftover(failed(1, `thread: cannot write ${final}: ${errText(err)}`), await discardTemp(env.hooks, tmp));
  }
  return null;
}

export interface UpdateOptions<K extends string> {
  expect?: string;
  refs?: Record<K, string[]>; // relationship refs as typed; resolved under the lock, in key order
  // A usage conflict among the resolved refs. It runs after resolution and before `expect`.
  check?: (refs: Record<K, string[]>) => Refusal | null;
}

// `ref` and `opts.refs` are refs as typed, resolved against the graph loaded under the writer
// lock. The result's `id` is the thread that was resolved and written. `K` is inferred from
// `opts.refs`, so a callback can read only the refs that were passed; with none, `refs` is empty.
export function updateThread<K extends string = never>(
  env: StoreEnv,
  ref: string,
  op: (target: Loaded, records: Records, refs: Record<K, string[]>) => OpResult | Promise<OpResult>,
  opts: UpdateOptions<K> = {},
): Promise<WriteResult> {
  return withMutation(env, async (m) => {
    const named = m.resolve({ target: [ref] });
    if (typeof named === "string") return failed(1, named);
    const id = named.target[0];
    const refs = m.resolve(opts.refs ?? ({} as Record<K, string[]>)); // no refs: the empty record, which `K = never` allows
    if (typeof refs === "string") return failed(1, refs);
    const conflict = opts.check?.(refs);
    if (conflict) return failed(conflict.code, conflict.message);

    const target = m.records.get(id)!;
    if (opts.expect !== undefined && opts.expect !== target.hash) return staleFailure(id);

    const result = await op(target, m.records, refs);
    if (!result.ok) return failed(result.refusal.code, result.refusal.message);
    const problems = postProblems(m.records, result.record, result.body);
    if (problems.length > 0) return failed(1, ...problems);

    const refusal = await m.prepare();
    if (refusal) return refusal;
    return (await replaceRecord(m, id, { record: result.record, body: result.body, framing: target.framing }, target.hash)) ?? { ok: true, id, warnings: [] };
  });
}
