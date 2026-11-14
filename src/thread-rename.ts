// Renaming a thread's phrase and rewriting the references that name it. Contract:
// spec/cli.md -> thread -> rename and tidy. The prefix never changes, so a reference that misses
// the rewrite still resolves while its prefix is unique; `tidy` rewrites it later.

import { link, readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex, THREADS_DIR } from "./thread-graph";
import { prefixOf, recordToObject, serializeThread, tryRecord } from "./thread-record";
import { errText, failed, replaceRecord, tempPath, withMutation, type StoreEnv, type WriteResult } from "./thread-store";

export type RenameResult = WriteResult & { from?: string; rewritten?: number };

const file = (env: StoreEnv, id: string): string => path.join(env.agentsPath, THREADS_DIR, `${id}.md`);

export function renameThread(env: StoreEnv, id: string, phrase: string, opts: { expect?: string } = {}): Promise<RenameResult> {
  return withMutation(env, async (records) => {
    const target = records.get(id);
    if (!target) return failed(1, `unknown thread: ${id}`);
    if (opts.expect !== undefined && opts.expect !== target.hash) {
      return failed(3, `thread: ${id} changed since it was read; run \`marrow thread show ${id}\`, review it, then retry if the change still applies`);
    }
    const next = `${prefixOf(id)}-${phrase}`;
    if (next === id) return failed(1, `thread: ${id} already has that phrase`);
    if (records.has(next)) return failed(1, `thread: ${next} already exists`);
    const built = tryRecord({ ...recordToObject(target.record), id: next });
    if (!built.ok) return failed(1, built.error);

    // Publish the new name, then remove the old one. A crash between the two leaves two files
    // with one prefix and one body, which nothing reports; delete the old file by hand.
    const tmp = tempPath(env.agentsPath, next);
    let linked = false;
    try {
      await writeFile(tmp, serializeThread(built.record, target.body), { flag: "wx" });
      const current = sha256Hex(new Uint8Array(await readFile(file(env, id)).catch(() => new Uint8Array())));
      if (current !== target.hash) return failed(3, `thread: ${id} changed since it was read; run \`marrow thread show ${id}\`, review it, then retry`);
      await link(tmp, file(env, next));
      linked = true;
      await rm(file(env, id));
    } catch (err) {
      // The old file is still there, so withdraw the new name rather than leave two files for one thread.
      if (linked) await rm(file(env, next), { force: true }).catch(() => {});
      return failed(1, `thread: cannot rename ${id}: ${errText(err)}`);
    } finally {
      await unlink(tmp).catch(() => {});
    }

    const swap = (x: string | null | undefined): string | null | undefined => (x === id ? next : x);
    const warnings: string[] = [];
    let rewritten = 0;
    for (const l of records.values()) {
      const r = l.record;
      if (r.id === id || (r.parent !== id && !r.blocked_by.includes(id) && r.resolution?.duplicate_of !== id)) continue;
      const obj = recordToObject(r);
      obj.parent = swap(r.parent) ?? null;
      obj.blocked_by = r.blocked_by.map((b) => swap(b) as string).sort();
      if (r.resolution?.duplicate_of === id) obj.resolution = { ...r.resolution, duplicate_of: next };
      const updated = tryRecord(obj);
      const failure = updated.ok ? await replaceRecord(env, r.id, updated.record, l.body, l.hash) : failed(1, updated.error);
      if (failure && !failure.ok) warnings.push(`thread: could not update references in ${r.id} (${failure.messages[0]}); they still resolve by prefix`);
      else rewritten++;
    }
    return { ok: true, id: next, warnings, from: id, rewritten };
  });
}

// Rewrites every reference that names a thread by an old phrase.
export function tidyThreads(env: StoreEnv): Promise<RenameResult> {
  return withMutation(env, async (records, stale) => {
    const warnings: string[] = [];
    let rewritten = 0;
    for (const id of new Set(stale.map((s) => path.basename(s.file, ".md")))) {
      const l = records.get(id)!;
      const failure = await replaceRecord(env, id, l.record, l.body, l.hash);
      if (failure && !failure.ok) warnings.push(`thread: could not update ${id} (${failure.messages[0]})`);
      else rewritten++;
    }
    return { ok: true, id: "", warnings, rewritten };
  });
}
