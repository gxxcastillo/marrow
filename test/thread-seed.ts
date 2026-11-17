// Hand-built thread records and footprint snapshots for the write-ordering tests. Seeding writes
// files directly, so a project can hold records while `.gitignore` has no ignore rule yet.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CANONICAL_FRAMING, serializeThread, tryRecord } from "../src/thread-record";

export interface Seed {
  parent?: string | null;
  blockedBy?: string[];
  status?: "open" | "active" | "deferred" | "closed";
  userBlocker?: string | null;
  priority?: number;
}

export async function seedThread(agents: string, id: string, title = id, seed: Seed = {}): Promise<string> {
  const closed = seed.status === "closed";
  const built = tryRecord({
    schema: 1, id, title, status: seed.status ?? "open", priority: seed.priority ?? 2,
    parent: seed.parent ?? null, blocked_by: seed.blockedBy ?? [], user_blocker: seed.userBlocker ?? null,
    resolution: closed ? { kind: "completed", reason: "done" } : null, verification: null, created_at: "2026-11-13T09:00:00Z",
  });
  if (!built.ok) throw new Error(built.error);
  const file = path.join(agents, "threads", `${id}.md`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, serializeThread(built.record, "## Context\n", CANONICAL_FRAMING));
  return file;
}

// Writes a copy of a record under another id, as a hand rename or a merge from another machine would.
export async function cloneThread(agents: string, from: string, to: string): Promise<void> {
  const text = await readFile(path.join(agents, "threads", `${from}.md`), "utf8");
  await writeFile(path.join(agents, "threads", `${to}.md`), text.replace(`"id": "${from}"`, `"id": "${to}"`));
}

// Everything a rejected operation must leave alone: the `.gitignore` bytes (null when absent) and
// whether `threads/` exists, with each entry's bytes when it does.
export interface Footprint { gitignore: string | null; threads: Record<string, string> | null }

export async function footprint(agents: string): Promise<Footprint> {
  const read = (file: string) => readFile(file, "utf8").catch(() => null);
  let threads: Record<string, string> | null = null;
  try {
    threads = {};
    for (const name of (await readdir(path.join(agents, "threads"))).sort()) threads[name] = (await read(path.join(agents, "threads", name))) ?? "";
  } catch {
    threads = null;
  }
  return { gitignore: await read(path.join(agents, ".gitignore")), threads };
}
