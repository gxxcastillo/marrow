// The README change that comes with a project's first thread. It runs under the writer lock, after
// the record is published. Protocol: spec/cli.md -> thread -> Write protocol, step 6.

import { existsSync } from "node:fs";
import { chmod, readFile, realpath, rename, stat } from "node:fs/promises";
import path from "node:path";
import { firstThreadReadme } from "./memory-files";
import { errText } from "./thread-errors";
import { discardTemp, tempPath, writeText, type FsHooks } from "./thread-temp";

export interface ReadmeTarget { toolRoot: string; project: string; branch: string }

// Returns warnings and never throws: the thread is already published. The temp file sits in
// `threads/`, where the ignore rule the create just ensured keeps `sync` from committing it.
export async function updateFirstThreadReadme(agentsPath: string, target: ReadmeTarget, hooks?: FsHooks): Promise<string[]> {
  const readme = path.join(agentsPath, "README.md");
  let tmp: string | null = null;
  try {
    if (!existsSync(readme)) return [];
    const before = await readFile(readme);
    const existing = before.toString("utf8");
    const next = await firstThreadReadme(target.toolRoot, agentsPath, existing, target.project, target.branch);
    if (next === null || next === existing) return [];
    const destination = await realpath(readme); // a symlinked README stays a link
    tmp = tempPath(agentsPath, "README");
    await writeText(hooks, tmp, next, "wx");
    await chmod(tmp, (await stat(destination)).mode & 0o7777);
    // The writer lock does not cover editors: a save since the first read must not be replaced.
    if (!before.equals(await readFile(readme))) throw new Error("the file changed during the update");
    await rename(tmp, destination);
    return [];
  } catch (err) {
    const leftover = tmp === null ? null : await discardTemp(hooks, tmp);
    const also = leftover === null ? "" : `; ${leftover}`;
    return [`thread: WARN could not update the working-memory block in ${readme}: ${errText(err)}${also}; run \`marrow refresh ${target.branch}\``];
  }
}
