// Current on-disk bytes of an `.agents/` worktree, split by Git's ignore classification.

import { lstatSync, readdirSync, type Stats } from "node:fs";
import path from "node:path";
import { gitIsolated } from "./git";

// 5MiB, far above ordinary prose growth. Applied strictly, to each bucket on its own.
export const WEIGHT_THRESHOLD_BYTES = 5 * 1024 * 1024;

export interface MemoryWeight {
  // Tracked paths plus untracked paths that `git add -A` would stage.
  memory: number;
  ignored: number;
}

// `--no-optional-locks` keeps these queries from rewriting the index. A directory Git cannot
// open or an ignore file it cannot access is only a warning with exit 0, and the list is then
// short or misclassified, so it counts as a failure.
async function listPaths(agentsPath: string, selection: string[]): Promise<string[]> {
  const res = await gitIsolated(["--no-optional-locks", "ls-files", "-z", ...selection], agentsPath);
  if (res.code !== 0 || /could not open|unable to access/.test(res.stderr)) throw new Error(res.stderr);
  return res.stdout.split("\0").filter(Boolean);
}

// `null` for a path removed since it was listed. A name holding U+FFFD did not decode, so
// "not found" says nothing about that file.
function ifPresent<T>(fullPath: string, read: (target: string) => T): T | null {
  try {
    return read(fullPath);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if ((code === "ENOENT" || code === "ENOTDIR") && !fullPath.includes("�")) return null;
    throw error;
  }
}

const statPresent = (fullPath: string): Stats | null => ifPresent(fullPath, (target) => lstatSync(target));

function sumBytes(root: string, names: string[], walkDirectories: boolean): number {
  // `lstat` follows symlinks in leading components, so each parent is checked too.
  const realDirs = new Map<string, boolean>([[root, true]]);
  const isRealDir = (dir: string): boolean => {
    let real = realDirs.get(dir);
    if (real === undefined) {
      real = isRealDir(path.dirname(dir)) && (statPresent(dir)?.isDirectory() ?? false);
      realDirs.set(dir, real);
    }
    return real;
  };
  const sizeOf = (fullPath: string): number => {
    const stats = statPresent(fullPath);
    if (stats?.isFile()) return stats.size;
    if (!walkDirectories || !stats?.isDirectory()) return 0;
    return (ifPresent(fullPath, (target) => readdirSync(target)) ?? [])
      .filter((name) => name !== ".git")
      .reduce((total, name) => total + sizeOf(path.join(fullPath, name)), 0);
  };

  let total = 0;
  for (const name of new Set(names)) {
    const fullPath = path.join(root, name);
    if (isRealDir(path.dirname(fullPath))) total += sizeOf(fullPath);
  }
  return total;
}

// `null` when the size cannot be measured, which is never the same as small.
export async function memoryWeight(agentsPath: string): Promise<MemoryWeight | null> {
  try {
    const [memory, ignored] = await Promise.all([
      listPaths(agentsPath, ["--cached", "--others", "--exclude-standard"]),
      listPaths(agentsPath, ["--others", "--ignored", "--exclude-standard"]),
    ]);
    const root = path.resolve(agentsPath);
    // A directory entry is a nested repository. `git add` records only its commit, so it adds
    // no memory bytes; an ignored one is local disk use and is walked, without its `.git`.
    return { memory: sumBytes(root, memory, false), ignored: sumBytes(root, ignored, true) };
  } catch {
    return null;
  }
}
