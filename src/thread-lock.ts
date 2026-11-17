// The writer lock for thread mutations. Protocol: spec/cli.md -> thread -> Write protocol, step 1.

import { readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { git } from "./git";
import { localTimestamp } from "./thread-record";
import { errCode, errText } from "./thread-errors";

const LOCK_NAME = "marrow-threads.lock";

// A string result is an error message.
export async function acquireLock(agentsPath: string): Promise<{ release: () => Promise<void> } | string> {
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
