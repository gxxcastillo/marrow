// Reserved temp files for thread writes. Protocol: spec/cli.md -> thread -> Write protocol, steps 4 to 6.

import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { TEMP_PREFIX, THREADS_DIR } from "./thread-graph";
import { errCode, errText } from "./thread-errors";

// Test seams for the filesystem calls a write makes. Each replaces one call; production passes none.
export interface FsHooks {
  mkdir?: (dir: string) => Promise<void>; // creating threads/
  writeFile?: (file: string, text: string, flag: "w" | "wx") => Promise<void>; // .gitignore ("w") and temp files ("wx")
  unlink?: (file: string) => Promise<void>; // removing a temp name
}

export const writeText = (hooks: FsHooks | undefined, file: string, text: string, flag: "w" | "wx"): Promise<void> =>
  hooks?.writeFile ? hooks.writeFile(file, text, flag) : writeFile(file, text, { flag });

export const makeDir = (hooks: FsHooks | undefined, dir: string): Promise<unknown> =>
  hooks?.mkdir ? hooks.mkdir(dir) : mkdir(dir, { recursive: true });

export const tempPath = (agentsPath: string, id: string): string =>
  path.join(agentsPath, THREADS_DIR, `${TEMP_PREFIX}${id}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);

// Removes a temp name. Never throws: a temp that cannot be removed stays where it is, ignored by git
// and excluded from reads, and the caller reports it. Returns that report, or null.
export async function discardTemp(hooks: FsHooks | undefined, tmp: string): Promise<string | null> {
  try {
    await (hooks?.unlink ?? unlink)(tmp);
  } catch (err) {
    if (errCode(err) !== "ENOENT") return `could not remove ${tmp}: ${errText(err)}`;
  }
  return null;
}
