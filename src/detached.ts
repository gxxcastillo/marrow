// Vault worktrees with no branch checked out, usually a stopped rebase. `listProjectWorktrees`
// cannot return them, because they name no branch. The commands that list or act on projects
// report them instead, so that a checkout never drops out of sight.
// spec/architecture.md -> Design model.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { shellQuote } from "./format";
import { git } from "./git";

export interface DetachedWorktree {
  path: string;
  name: string; // the project directory's name, as in `matchWorktrees`
  branch: string | null; // the branch a stopped rebase returns to, when there is one
  missing: boolean;
}

// Git keeps the branch being rebased in the worktree's own git directory.
async function rebasedBranch(worktreePath: string): Promise<string | null> {
  const dir = await git(["rev-parse", "--absolute-git-dir"], worktreePath);
  if (dir.code !== 0) return null;
  for (const state of ["rebase-merge", "rebase-apply"]) {
    try {
      const head = readFileSync(path.join(dir.stdout, state, "head-name"), "utf8").trim();
      if (head.startsWith("refs/heads/")) return head.slice("refs/heads/".length);
    } catch {
      // No such rebase in progress.
    }
  }
  return null;
}

export async function detachedWorktrees(vaultPath: string): Promise<DetachedWorktree[]> {
  const res = await git(["worktree", "list", "--porcelain"], vaultPath);
  if (res.code !== 0) throw new Error(`git worktree list failed: ${res.stderr}`);
  const paths = res.stdout.split("\n\n").flatMap((block) => {
    const wtPath = block.match(/^worktree (.+)$/m)?.[1];
    return wtPath && /^detached$/m.test(block) ? [wtPath] : [];
  });
  return Promise.all(paths.map(async (wtPath) => {
    const missing = !existsSync(wtPath);
    return { path: wtPath, name: path.basename(path.dirname(wtPath)), branch: missing ? null : await rebasedBranch(wtPath), missing };
  }));
}

export const matchDetached = (all: DetachedWorktree[], target: string): DetachedWorktree[] =>
  all.filter((wt) => wt.branch === target || wt.name === target);

// Those whose branch is known. They are checked out here, so they are not "unattached".
export const withBranch = (all: DetachedWorktree[]): { branch: string }[] =>
  all.flatMap(({ branch }) => (branch === null ? [] : [{ branch }]));

// What is wrong and what to do, without a project name or severity.
export function detachedMessage(wt: DetachedWorktree): string {
  if (wt.missing) {
    return `worktree directory missing at ${wt.path}, and no branch was checked out there; run \`git worktree prune\` in the vault to clear the registration`;
  }
  const at = `git -C ${shellQuote(wt.path)}`;
  return wt.branch === null
    ? `no branch is checked out at ${wt.path} (detached HEAD), so marrow skips it; keep any commits made there, then check out the project's branch: ${at} switch <branch>`
    : `a rebase of ${wt.branch} is stopped at ${wt.path}, so marrow skips it; finish it (${at} rebase --continue) or undo it (${at} rebase --abort)`;
}
