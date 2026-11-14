// Single-record thread writes. Protocol: spec/cli.md -> thread -> Write protocol.

import { link, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { git } from "./git";
import { graphProblems, loadThreads, sha256Hex, TEMP_PREFIX, THREADS_DIR, type Problem, type Records } from "./thread-graph";
import { applyCreate, type CreateInput, type OpResult } from "./thread-ops";
import { candidateIds } from "./thread-id";
import { localTimestamp, serializeThread, type ThreadRecord } from "./thread-record";

export type WriteResult =
  | { ok: true; id: string; warnings: string[] }
  | { ok: false; code: 1 | 2 | 3; messages: string[] };

// Test seams. A barrier hook runs at one exact point of the protocol so a test can
// act there deterministically; `unlink` replaces the temp-name cleanup.
export interface WriteHooks {
  newId?: () => string;
  beforeLink?: (final: string) => Promise<void>; // temp written, record not yet published
  afterLink?: () => Promise<void>;
  beforeRecheck?: () => Promise<void>; // temp written, hash not yet rechecked
  afterRecheck?: () => Promise<void>; // hash rechecked, rename not yet done: the documented race window
  unlink?: (file: string) => Promise<void>;
}
export interface StoreEnv { agentsPath: string; hooks?: WriteHooks }

const IGNORE_RULE = `/${THREADS_DIR}/${TEMP_PREFIX}*`;
const LOCK_NAME = "marrow-threads.lock";
export const failed = (code: 1 | 2 | 3, ...messages: string[]): WriteResult => ({ ok: false, code, messages });
export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

async function acquireLock(agentsPath: string): Promise<{ release: () => Promise<void> } | string> {
  const dir = await git(["rev-parse", "--absolute-git-dir"], agentsPath);
  if (dir.code !== 0) return `thread: ${agentsPath} is not a git worktree`;
  const lockPath = path.join(dir.stdout, LOCK_NAME);
  const token = crypto.randomUUID();
  const owner = { pid: process.pid, host: os.hostname(), started_at: localTimestamp(), command: process.argv.slice(1).join(" "), token };
  try {
    await writeFile(lockPath, JSON.stringify(owner), { flag: "wx" });
  } catch (err) {
    if (errCode(err) !== "EEXIST") return `thread: cannot create ${lockPath}: ${errText(err)}`;
    let who = "owner unknown";
    try {
      const held = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; host: string; started_at: string };
      who = `pid ${held.pid} on ${held.host} since ${held.started_at}`;
    } catch { /* unreadable owner file: keep the generic text */ }
    return `thread: writer lock held (${who}): ${lockPath}. If no writer remains, delete it by hand.`;
  }
  return {
    release: async () => {
      try {
        if ((JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token === token) await unlink(lockPath);
      } catch { /* already gone or replaced: not ours to remove */ }
    },
  };
}

// Installs the ignore rule for reserved temp names and verifies it works.
async function ensureIgnore(agentsPath: string): Promise<string | null> {
  const file = path.join(agentsPath, ".gitignore");
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (errCode(err) !== "ENOENT") return `thread: cannot read ${file}: ${errText(err)}`;
  }
  if (!text.split("\n").includes(IGNORE_RULE)) {
    await writeFile(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${IGNORE_RULE}\n`);
  }
  const probe = `${THREADS_DIR}/${TEMP_PREFIX}probe`;
  if ((await git(["check-ignore", "-q", "--", probe], agentsPath)).code !== 0) {
    return `thread: ${IGNORE_RULE} is not effective in ${agentsPath}; fix .gitignore by hand, then retry`;
  }
  const tracked = await git(["ls-files", "--", `${THREADS_DIR}/${TEMP_PREFIX}*`], agentsPath);
  if (tracked.stdout !== "") return `thread: reserved temp files are tracked (${tracked.stdout.split("\n").join(", ")}); untrack them by hand, then retry`;
  return null;
}

// `stale` lists references that name a thread by an old phrase; `records` already point at the current ids.
export async function withMutation(env: StoreEnv, fn: (records: Records, stale: Problem[]) => Promise<WriteResult>): Promise<WriteResult> {
  const lock = await acquireLock(env.agentsPath);
  if (typeof lock === "string") return failed(1, lock);
  try {
    const ignoreError = await ensureIgnore(env.agentsPath);
    if (ignoreError) return failed(1, ignoreError);
    const { records, problems, stale } = await loadThreads(env.agentsPath);
    const all = [...problems, ...graphProblems(records)];
    if (all.length > 0) {
      return failed(1, ...all.map((p) => `${p.file}: ${p.message}; no records changed. Repair the file by hand, then retry.`));
    }
    return await fn(records, stale);
  } finally {
    await lock.release();
  }
}

function postProblems(records: Records, record: ThreadRecord, body: string): string[] {
  const next = new Map(records).set(record.id, { record, body, hash: "" });
  return graphProblems(next).map((p) => `${p.file}: ${p.message}`);
}

export const tempPath = (agentsPath: string, id: string): string =>
  path.join(agentsPath, THREADS_DIR, `${TEMP_PREFIX}${id}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);

export function createThread(env: StoreEnv, input: CreateInput): Promise<WriteResult> {
  return withMutation(env, async (records) => {
    await mkdir(path.join(env.agentsPath, THREADS_DIR), { recursive: true });
    const unlinkTemp = env.hooks?.unlink ?? unlink;
    const candidates = env.hooks?.newId ? Array.from({ length: 10 }, env.hooks.newId) : candidateIds(input.title, records.keys(), new Date(), input.slug);
    for (const id of candidates) {
      if (records.has(id)) continue;
      const op = applyCreate(id, input);
      if (!op.ok) return failed(op.refusal.code, op.refusal.message);
      const problems = postProblems(records, op.record, op.body);
      if (problems.length > 0) return failed(1, ...problems);

      const tmp = tempPath(env.agentsPath, id);
      const final = path.join(env.agentsPath, THREADS_DIR, `${id}.md`);
      await writeFile(tmp, serializeThread(op.record, op.body), { flag: "wx" });
      try {
        await env.hooks?.beforeLink?.(final);
        await link(tmp, final); // publishes a complete record; refuses an existing path
      } catch (err) {
        await rm(tmp, { force: true });
        if (errCode(err) === "EEXIST") continue;
        return failed(1, `thread: cannot publish ${final}: ${errText(err)}`);
      }
      await env.hooks?.afterLink?.();
      const warnings: string[] = [];
      try {
        await unlinkTemp(tmp);
      } catch (err) {
        warnings.push(`thread: published ${id}; could not remove ${tmp}: ${errText(err)}`);
      }
      return { ok: true, id, warnings };
    }
    return failed(1, "thread: no unused id for today: every id with this phrase exists, or the title has no usable words");
  });
}

const staleFailure = (id: string): WriteResult =>
  failed(3, `thread: ${id} changed since it was read; run \`marrow thread show ${id}\`, review it, then retry if the change still applies`);

// Replaces one existing record file with a complete new version, unless the file no longer has
// the hash it was read with. Returns null on success.
export async function replaceRecord(env: StoreEnv, id: string, record: ThreadRecord, body: string, readHash: string): Promise<WriteResult | null> {
  const final = path.join(env.agentsPath, THREADS_DIR, `${id}.md`);
  const tmp = tempPath(env.agentsPath, id);
  await writeFile(tmp, serializeThread(record, body), { flag: "wx" });
  try {
    await env.hooks?.beforeRecheck?.();
    let current: string | null = null;
    try {
      current = sha256Hex(new Uint8Array(await readFile(final)));
    } catch { /* missing now: treated as changed */ }
    if (current !== readHash) {
      await rm(tmp, { force: true });
      return staleFailure(id);
    }
    await env.hooks?.afterRecheck?.();
    await rename(tmp, final);
  } catch (err) {
    await rm(tmp, { force: true });
    return failed(1, `thread: cannot write ${final}: ${errText(err)}`);
  }
  return null;
}

export function updateThread(
  env: StoreEnv,
  id: string,
  op: (target: { record: ThreadRecord; body: string; hash: string }, records: Records) => OpResult | Promise<OpResult>,
  opts: { expect?: string } = {},
): Promise<WriteResult> {
  return withMutation(env, async (records) => {
    const target = records.get(id);
    if (!target) return failed(1, `unknown thread: ${id}`);
    if (opts.expect !== undefined && opts.expect !== target.hash) return staleFailure(id);

    const result = await op(target, records);
    if (!result.ok) return failed(result.refusal.code, result.refusal.message);
    const problems = postProblems(records, result.record, result.body);
    if (problems.length > 0) return failed(1, ...problems);

    return (await replaceRecord(env, id, result.record, result.body, target.hash)) ?? { ok: true, id, warnings: [] };
  });
}
