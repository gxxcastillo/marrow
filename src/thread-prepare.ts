// Preparing a project for temp files and publication. Protocol: spec/cli.md -> thread ->
// Write protocol, step 4. Runs once per mutation, after validation and before the first
// reserved temp file. This is the only place that changes `.gitignore` or creates `threads/`.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { git } from "./git";
import { TEMP_PREFIX, THREADS_DIR } from "./thread-graph";
import { errCode, errText } from "./thread-errors";
import { makeDir, writeText, type FsHooks } from "./thread-temp";

const IGNORE_RULE = `/${THREADS_DIR}/${TEMP_PREFIX}*`;

// Installs the ignore rule for reserved temp names, verifies it works and that no reserved
// path is tracked, then creates `threads/`. A string result is an error message. The
// directory comes last so a refusal here does not create it. A write that fails names its path
// and leaves anything already installed in place, so a retry picks up from there.
export async function prepareWrites(agentsPath: string, hooks?: FsHooks): Promise<string | null> {
  const file = path.join(agentsPath, ".gitignore");
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (errCode(err) !== "ENOENT") return `thread: cannot read ${file}: ${errText(err)}`;
  }
  if (!text.split("\n").includes(IGNORE_RULE)) {
    try {
      await writeText(hooks, file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${IGNORE_RULE}\n`, "w");
    } catch (err) {
      return `thread: cannot write ${file}: ${errText(err)}`;
    }
  }
  const probe = `${THREADS_DIR}/${TEMP_PREFIX}probe`;
  if ((await git(["check-ignore", "-q", "--", probe], agentsPath)).code !== 0) {
    return `thread: ${IGNORE_RULE} is not effective in ${agentsPath}; fix .gitignore by hand, then retry`;
  }
  const tracked = await git(["ls-files", "--", `${THREADS_DIR}/${TEMP_PREFIX}*`], agentsPath);
  if (tracked.stdout !== "") return `thread: reserved temp files are tracked (${tracked.stdout.split("\n").join(", ")}); untrack them by hand, then retry`;
  const dir = path.join(agentsPath, THREADS_DIR);
  try {
    await makeDir(hooks, dir);
  } catch (err) {
    return `thread: cannot create ${dir}: ${errText(err)}`;
  }
  return null;
}
