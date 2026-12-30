// Project selection for `marrow thread`, `history` and `links`: --project or the worktree containing the cwd.
// Never falls back to another project (spec/cli.md -> thread -> Project selection).

import { realpathSync } from "node:fs";
import path from "node:path";
import { detachedWorktrees } from "./detached";
import { listProjectWorktrees, matchWorktrees, vaultDir, type ProjectWorktree } from "./git";
import { unattachedBranches } from "./vault";

export interface ThreadProject {
  key: string; // stable identity; displayed as <key>#<id>
  agentsPath: string;
  parentDir: string;
  names: string[]; // accepted as the `<project>#` prefix of a ref
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const within = (dir: string, root: string): boolean => dir === root || dir.startsWith(root + path.sep);

function toProject(wt: ProjectWorktree, command: string): ThreadProject | string {
  if (wt.missing) return `${command}: worktree directory missing at ${wt.path}; run \`marrow detach ${wt.branch}\` to clear the registration`;
  const parentDir = path.dirname(wt.path);
  return { key: wt.branch, agentsPath: wt.path, parentDir, names: [wt.branch, path.basename(parentDir)] };
}

// A string result is an error message, prefixed with `command`.
export async function resolveThreadProject(marrowHome: string, projectArg: string | undefined, cwd: string, command = "thread"): Promise<ThreadProject | string> {
  const all = await listProjectWorktrees(vaultDir(marrowHome));
  if (projectArg !== undefined) {
    const found = matchWorktrees(all, projectArg);
    if (found.length === 0) return `${command}: unknown project: ${projectArg}`;
    if (found.length > 1) return `${command}: ambiguous project ${projectArg} matches: ${found.map((w) => w.path).join(", ")}`;
    return toProject(found[0], command);
  }

  const here = real(cwd);
  // Each worktree is matched by its deepest containing root: the worktree itself or its parent project directory.
  const scored = all.flatMap((wt) => {
    const roots = [real(wt.path), real(path.dirname(wt.path))].filter((root) => within(here, root));
    return roots.length > 0 ? [{ wt, depth: Math.max(...roots.map((r) => r.length)) }] : [];
  });
  const best = Math.max(0, ...scored.map((s) => s.depth));
  const winners = scored.filter((s) => s.depth === best && best > 0);
  if (winners.length === 0) return `${command}: no attached project contains ${cwd}; run inside a project or pass --project`;
  if (winners.length > 1) return `${command}: ${cwd} is inside several projects (${winners.map((w) => w.wt.branch).join(", ")}); pass --project`;
  return toProject(winners[0].wt, command);
}

// The same selection for the read-only lookups, naming a branch that is not attached here as such.
// A detached worktree may be the one meant, so then the error reports it and advises no attach.
export async function resolveReadProject(marrowHome: string, projectArg: string | undefined, cwd: string, command: string): Promise<ThreadProject | string> {
  const project = await resolveThreadProject(marrowHome, projectArg, cwd, command);
  if (typeof project !== "string" || projectArg === undefined) return project;
  const vault = vaultDir(marrowHome);
  const all = await listProjectWorktrees(vault);
  if (matchWorktrees(all, projectArg).length > 0) return project;
  const detached = await detachedWorktrees(vault);
  if (detached.length > 0) return `${project}; detached HEAD (no branch checked out) at: ${detached.map((wt) => wt.path).join(", ")}`;
  return (await unattachedBranches(vault, all)).includes(projectArg)
    ? `${command}: ${projectArg} is a vault branch not attached on this machine (attach with \`marrow attach <project-path>\`)`
    : project;
}
