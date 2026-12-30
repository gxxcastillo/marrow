// `sync`'s refusals for conflicted checkouts, before anything runs and again around
// `git add -A`. spec/cli.md -> sync -> Conflicted files.

import { conflictedFiles, conflictsAfterAdd, resolveUndoRecords } from "./conflicts";
import { shellQuote } from "./format";
import { aheadBehind, dirtyCount, git, gitIsolated } from "./git";

export interface SyncTarget {
  name: string;
  agentsPath: string;
  branch: string;
  rerun: string;
}

// Test seams: each runs at one point of the window between the first check and the commit.
export interface SyncHooks {
  beforeRecheck?: () => Promise<void>;
  beforeAdd?: () => Promise<void>;
}

const UNTOUCHED = "nothing was committed or pulled";
const UNCOMMITTED = "nothing was committed";
const STAGED = "nothing was committed; changes are left staged";

async function checked<T>(target: SyncTarget, outcome: string, check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (err) {
    throw new Error(
      `${target.name}: the conflict check failed, so ${outcome}: ${(err as Error).message}\n` +
        `Fix that cause, then re-run: ${target.rerun}`,
    );
  }
}

function refusal(target: SyncTarget, files: string[], outcome: string, hint: string[] = []): Error {
  return new Error([
    `${target.name} has unresolved conflicts, so ${outcome}. Conflicted files:`,
    ...files.map((file) => `  ${file}`),
    `In ${shellQuote(target.agentsPath)}, merge each file by hand, remove its conflict marker lines, then \`git add\` it ` +
      "(or `git rm` it). To keep a quoted marker example, indent its lines. Finish a merge in progress with " +
      "`git commit`. A conflicted `git stash pop` keeps the stash: check `git stash list`, and `git stash drop` " +
      "that entry once its changes are in place. Untracked files that the pop could not restore are only in the " +
      "stash, so check first: `git ls-tree -r --name-only 'stash@{0}^3'` lists them (an error means none), and " +
      "`git show 'stash@{0}^3:<path>'` prints one.",
    ...hint,
    `Then re-run: ${target.rerun}`,
  ].join("\n"));
}

const PATHS_PER_CALL = 500;

// Ignored files on disk that a merge of origin/<branch> would replace. Git protects untracked
// files from a merge but overwrites ignored ones, and `git stash -u` does not save them.
async function overwrittenByPull(agentsPath: string, branch: string): Promise<string[]> {
  const list = async (args: string[]): Promise<string[]> => {
    const res = await gitIsolated(["--no-optional-locks", "--literal-pathspecs", ...args], agentsPath);
    if (res.code !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr}`);
    return res.stdout.split("\0").filter(Boolean);
  };
  // Every path origin has and HEAD lacks, so branches with no common commit are covered too.
  const incoming = await list(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", "HEAD", `refs/remotes/origin/${branch}`]);
  const found: string[] = [];
  for (let i = 0; i < incoming.length; i += PATHS_PER_CALL) {
    const paths = incoming.slice(i, i + PATHS_PER_CALL);
    found.push(...(await list(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...paths])));
  }
  return found.sort();
}

export async function refuseOverwrite({ agentsPath, branch, rerun }: SyncTarget): Promise<void> {
  const files = await overwrittenByPull(agentsPath, branch);
  if (files.length === 0) return;
  throw new Error([
    `origin/${branch} tracks files that are ignored here, and pulling would overwrite the local copies, so nothing was committed or pulled:`,
    ...files.map((file) => `  ${file}`),
    `In ${shellQuote(agentsPath)}, move each one aside, or delete it if you do not need it. Then re-run: ${rerun}`,
  ].join("\n"));
}

// Markers committed here may be fixed on origin already. A step for the human, like the
// reconciliation steps: marrow does not run it for a conflicted checkout.
async function fastForwardHint({ agentsPath, branch }: SyncTarget): Promise<string[]> {
  const state = await aheadBehind(agentsPath, branch);
  if (!state?.behind || state.ahead > 0 || (await dirtyCount(agentsPath)) > 0) return [];
  if ((await overwrittenByPull(agentsPath, branch)).length > 0) return [];
  return [
    `This checkout is clean and only behind origin/${branch}, so the fix may already be there. To take it:`,
    `  cd ${shellQuote(agentsPath)}`,
    `  git merge --ff-only ${shellQuote(`origin/${branch}`)}`,
  ];
}

export async function refuseConflicted(target: SyncTarget): Promise<void> {
  const files = await checked(target, UNTOUCHED, () => conflictedFiles(target.agentsPath));
  // The hint is extra: failing to work it out must not replace the refusal.
  if (files.length > 0) throw refusal(target, files, UNTOUCHED, await fastForwardHint(target).catch(() => []));
}

// `git add -A`, refusing a conflict that appeared after `refuseConflicted` ran.
export async function stageUnconflicted(target: SyncTarget, hooks: SyncHooks): Promise<void> {
  await hooks.beforeRecheck?.();
  const resolved = await checked(target, UNCOMMITTED, () => resolveUndoRecords(target.agentsPath));
  const before = await checked(target, UNCOMMITTED, () => conflictedFiles(target.agentsPath));
  if (before.length > 0) throw refusal(target, before, UNCOMMITTED);
  await hooks.beforeAdd?.();
  const addRes = await git(["add", "-A"], target.agentsPath);
  if (addRes.code !== 0) throw new Error(addRes.stderr);
  const after = await checked(target, STAGED, () => conflictsAfterAdd(target.agentsPath, resolved));
  if (after.length > 0) throw refusal(target, after, STAGED);
}
