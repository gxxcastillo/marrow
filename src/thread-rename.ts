// Renaming a thread's phrase and rewriting the references that name it. Contract:
// spec/cli.md -> thread -> rename and tidy. The prefix never changes, so a reference that misses
// the rewrite still resolves while its prefix is unique; `tidy` rewrites it later.

import { link, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "./thread-graph";
import { errText } from "./thread-errors";
import { phraseFor } from "./thread-id";
import { prefixOf, recordToObject, serializeThread, tryRecord } from "./thread-record";
import { discardTemp, tempPath } from "./thread-temp";
import { failed, noteLeftover, replaceRecord, staleFailure, threadPath, withMutation, writeTemp, type Failure, type StoreEnv, type WriteResult } from "./thread-store";

export type RenameResult = WriteResult & { from?: string; rewritten?: number };

// `ref` is a ref as typed, resolved under the writer lock. Without `phrase` it comes from the
// title; a title with no usable words is a usage refusal (code 2).
export function renameThread(env: StoreEnv, ref: string, phrase: string | undefined, opts: { expect?: string } = {}): Promise<RenameResult> {
  return withMutation(env, async (m) => {
    const { records } = m;
    const resolved = m.resolve({ target: [ref] });
    if (typeof resolved === "string") return failed(1, resolved);
    const id = resolved.target[0];
    const target = records.get(id)!;
    const word = phrase ?? phraseFor(target.record.title);
    if (word === null) return failed(2, "the title has no usable words for a phrase; pass one");
    if (opts.expect !== undefined && opts.expect !== target.hash) return staleFailure(id);
    const next = `${prefixOf(id)}-${word}`;
    if (next === id) return failed(1, `thread: ${id} already has that phrase`);
    if (records.has(next)) return failed(1, `thread: ${next} already exists`);
    const built = tryRecord({ ...recordToObject(target.record), id: next });
    if (!built.ok) return failed(1, built.error);

    const refusal = await m.prepare();
    if (refusal) return refusal;

    // Publish the new name, then remove the old one. A crash between the two leaves two files
    // with one prefix and one body, which nothing reports; delete the old file by hand.
    const tmp = tempPath(env.agentsPath, next);
    const oldFile = threadPath(env.agentsPath, id);
    const newFile = threadPath(env.agentsPath, next);
    let failure: Failure | null = null;
    let linked = false;
    try {
      try {
        await writeTemp(m, tmp, serializeThread(built.record, target.body, target.framing));
      } catch (err) {
        return noteLeftover(failed(1, `thread: cannot write ${tmp}: ${errText(err)}`), await discardTemp(env.hooks, tmp));
      }
      const current = sha256Hex(new Uint8Array(await readFile(oldFile).catch(() => new Uint8Array())));
      if (current !== target.hash) failure = staleFailure(id);
      else {
        await link(tmp, newFile);
        linked = true;
        await env.hooks?.afterRenameLink?.();
        // An old file that is already gone leaves the new name as the only copy: that is success.
        await rm(oldFile, { force: true });
      }
    } catch (err) {
      failure = failed(1, `thread: cannot rename ${id}: ${errText(err)}`);
      // The old file is still there, so withdraw the new name rather than leave two files for one thread.
      if (linked) {
        try {
          await rm(newFile, { force: true });
        } catch (e) {
          failure.messages.push(`thread: could not remove ${newFile}: ${errText(e)}; the thread is in two files, delete one by hand`);
        }
      }
    }
    const leftover = await discardTemp(env.hooks, tmp);
    if (failure) return noteLeftover(failure, leftover);

    const swap = (x: string | null | undefined): string | null | undefined => (x === id ? next : x);
    const warnings: string[] = leftover === null ? [] : [`thread: renamed ${id}; ${leftover}`];
    let rewritten = 0;
    for (const l of records.values()) {
      const r = l.record;
      if (r.id === id || (r.parent !== id && !r.blocked_by.includes(id) && r.resolution?.duplicate_of !== id)) continue;
      const obj = recordToObject(r);
      obj.parent = swap(r.parent) ?? null;
      obj.blocked_by = r.blocked_by.map((b) => swap(b) as string).sort();
      if (r.resolution?.duplicate_of === id) obj.resolution = { ...r.resolution, duplicate_of: next };
      const updated = tryRecord(obj);
      const failure = updated.ok ? await replaceRecord(m, r.id, { ...l, record: updated.record }, l.hash) : failed(1, updated.error);
      if (failure) warnings.push(rewriteWarning(r.id, failure));
      else rewritten++;
    }
    return { ok: true, id: next, warnings, from: id, rewritten };
  });
}

// One warning policy for every rewrite after the first: the failed record is unchanged, the
// rewrites before it stand, and the loop goes on with the next record.
const rewriteWarning = (id: string, failure: Failure): string =>
  `thread: could not update references in ${id} (${failure.messages.join("; ")}); they still resolve by prefix`;

// Rewrites every reference that names a thread by an old phrase. With none, nothing is prepared
// or written.
export function tidyThreads(env: StoreEnv): Promise<RenameResult> {
  return withMutation(env, async (m) => {
    const ids = [...new Set(m.stale.map((s) => path.basename(s.file, ".md")))];
    const warnings: string[] = [];
    let rewritten = 0;
    if (ids.length > 0) {
      const refusal = await m.prepare();
      if (refusal) return refusal;
    }
    for (const id of ids) {
      const l = m.records.get(id)!;
      const failure = await replaceRecord(m, id, l, l.hash);
      if (failure) warnings.push(rewriteWarning(id, failure));
      else rewritten++;
    }
    return { ok: true, id: "", warnings, rewritten };
  });
}
