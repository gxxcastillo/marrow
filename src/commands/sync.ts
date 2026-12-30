import path from "node:path";
import { currentStateOverages, parentFreshness, readCurrentState, type CurrentStateStamp } from "../current-state";
import { detachedWorktrees } from "../detached";
import { shellQuote } from "../format";
import { aheadBehind, containedInOrigin, dirtyCount, git, hasOrigin, listProjectWorktrees, matchWorktrees, pushesToFetchUrl, vaultDir, type ProjectWorktree } from "../git";
import { refuseConflicted, refuseOverwrite, stageUnconflicted, type SyncHooks } from "../sync-conflicts";
import { report, reportDetached, reportMissingWorktree, resolveTargets } from "../target-resolution";
import { threadIds } from "../thread-graph";
import { sharedPrefixes } from "../thread-refs";

export interface SyncOptions {
  message?: string;
}

function isoLocal(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Printed for a manual-reconciliation refusal, in the same style as
// `project.ts`'s `trackedMessage`: marrow itself never merges, rebases, or
// stashes (`architecture.md` → Non-goals) — this is guidance for the human,
// not a command marrow runs. `dirty` and `diverged` are independent: a
// worktree can hold uncommitted changes *and* have local commits diverged
// from origin at the same time, and the steps must cover both or the human
// following them loses the uncommitted changes.
function reconciliationMessage(name: string, agentsPath: string, branch: string, dirty: boolean, diverged: boolean, rerun: string): string {
  const reason = diverged
    ? `has diverged from origin/${branch} — both sides have commits the other lacks`
    : `has local changes and origin/${branch} has moved`;
  const steps = [
    `  cd ${shellQuote(agentsPath)}`,
    ...(dirty ? ["  git stash push --include-untracked"] : []),
    diverged ? `  git pull --no-rebase origin ${shellQuote(branch)}` : `  git merge --ff-only ${shellQuote(`origin/${branch}`)}`,
    ...(dirty ? ["  git stash pop"] : []),
  ];
  // A failed or conflicted `stash pop` keeps the stash, and a later sync would succeed without it.
  const recovery = [
    ...(diverged ? ["If the pull conflicts, resolve and commit the merge, then run `git stash pop` before re-running sync."] : []),
    `If ${diverged ? "any other" : "a"} step fails, stop and do not re-run sync: stashed changes are still in the stash ` +
      "(`git stash list`; read an untracked file with `git show 'stash@{0}^3:<path>'`). Merge by hand, then `git stash drop`.",
  ];
  const lines = [`${name} ${reason}; reconcile manually:`, ...steps, ...(dirty ? recovery : []), `Then re-run: ${rerun}`];
  return lines.join("\n");
}

// The command a warning tells the user to run. The line's directory-name label can be
// shared by two checkouts, so the target is whichever name resolves to this worktree alone.
function rerunCommand(all: ProjectWorktree[], wt: ProjectWorktree): string {
  const names = [wt.branch, path.basename(path.dirname(wt.path))];
  const target = names.find((candidate) => matchWorktrees(all, candidate).length === 1);
  return target ? `marrow sync ${shellQuote(target)}` : "marrow sync";
}

// Advisory only: a listing failure reads as "nothing to report", never as a sync error.
const sharedThreadPrefixes = async (agentsPath: string) => sharedPrefixes(await threadIds(agentsPath).catch(() => []));

// Check stamp format on write and compare with the parent when a valid stamp was left alone.
async function stampWarning(name: string, agentsPath: string, stamp: CurrentStateStamp | null, rerun: string): Promise<string | null> {
  const committed = await git(["show", "--diff-merges=first-parent", "--name-only", "--format=", "HEAD"], agentsPath);
  if (committed.code !== 0) return null;
  if (committed.stdout.split("\n").includes("current-state.md")) {
    if (stamp) return null;
    return `${name}: WARN current-state.md has a missing or malformed As of stamp. ` +
      "Reconcile it with the parent repo, then use As of YYYY-MM-DD (@<short-sha> + <parent commit subject>) or @no-HEAD, " +
      `then re-run: ${rerun}`;
  }
  if (!stamp) return null;
  const freshness = await parentFreshness(path.dirname(agentsPath), stamp);
  if (freshness.kind !== "stale") return null;
  // Not a descendant case: a rebased, unpulled, or other-branch parent. Not evidence that
  // work landed unrecorded, so a quieter note rather than a WARN.
  if (freshness.commitsPast === null) {
    return `${name}: note: current-state.md not in this sync; its stamp @${stamp.revision} is not in the parent's ` +
      `history (rebased, unpulled, or another branch) — check it when convenient`;
  }
  const count = `${freshness.commitsPast} commit${freshness.commitsPast === 1 ? "" : "s"}`;
  return `${name}: WARN current-state.md not in this sync; parent HEAD is ${count} past its stamp @${stamp.revision}. ` +
    `Re-read current-state.md against those commits and reconcile it, then update the stamp ` +
    `(refreshing the stamp alone certifies state nobody checked), then re-run: ${rerun}`;
}

export async function syncCommand(targets: string[], opts: SyncOptions, marrowHome: string, hooks: SyncHooks = {}): Promise<number> {
  const vault = vaultDir(marrowHome);
  const all = await listProjectWorktrees(vault);
  const detached = await detachedWorktrees(vault);

  let hadError = false;
  let worktrees = all;

  if (targets.length > 0) {
    const resolution = resolveTargets(all, targets, detached);
    hadError = resolution.hadError;
    worktrees = resolution.worktrees;
  } else if (detached.length > 0) {
    hadError = true;
    reportDetached(detached);
  }
  if (targets.length === 0 && opts.message) {
    const dirtyFlags = await Promise.all(all.filter((wt) => !wt.missing).map((wt) => dirtyCount(wt.path)));
    const dirtyProjects = dirtyFlags.filter((count) => count > 0).length;
    if (dirtyProjects > 1) {
      report(`note: -m applies the same message to all ${dirtyProjects} dirty projects`, true);
    }
  }

  let fetchFailed = false;
  if (await hasOrigin(vault)) {
    const fetchRes = await git(["fetch", "--prune", "origin"], vault);
    if (fetchRes.code !== 0) {
      hadError = true;
      fetchFailed = true;
      report(`fetch: WARN ${fetchRes.stderr}`, true);
    }
  }

  for (const wt of worktrees) {
    const name = path.basename(path.dirname(wt.path));
    if (wt.missing) {
      // The branch and its ref are still fine — only the worktree directory is
      // gone — so this never blocks the push below. Unnamed (all-projects) sync
      // treats it as a warning; naming this project explicitly is an error, the
      // same as naming an unknown one.
      const explicit = targets.length > 0;
      reportMissingWorktree(name, wt, explicit);
      if (explicit) hadError = true;
      continue;
    }
    try {
      // First: a conflicted checkout is not told to stash, fast-forwarded, or staged.
      const target = { name, agentsPath: wt.path, branch: wt.branch, rerun: rerunCommand(all, wt) };
      await refuseConflicted(target);
      const syncState = await aheadBehind(wt.path, wt.branch);
      if (syncState?.behind) {
        // Before the manual steps too: they would overwrite the same files.
        await refuseOverwrite(target);
        const dirtyBeforePull = await dirtyCount(wt.path);
        if (dirtyBeforePull > 0 || syncState.ahead > 0) {
          throw new Error(reconciliationMessage(name, wt.path, wt.branch, dirtyBeforePull > 0, syncState.ahead > 0, rerunCommand(all, wt)));
        }
        const sharedBefore = new Set((await sharedThreadPrefixes(wt.path)).map((s) => s.prefix));
        const fastForward = await git(["merge", "--ff-only", "--no-overwrite-ignore", `origin/${wt.branch}`], wt.path);
        if (fastForward.code !== 0) throw new Error(`fast-forward failed: ${fastForward.stderr}`);
        report(`${name}: fast-forwarded`);
        for (const shared of await sharedThreadPrefixes(wt.path)) {
          if (sharedBefore.has(shared.prefix)) continue;
          report(`${name}: note: pulled threads ${shared.ids.join(", ")} share the prefix ${shared.prefix}; refer to them by full id`, true);
        }
      }
      const dirty = await dirtyCount(wt.path);
      if (dirty === 0) continue;

      await stageUnconflicted(target, hooks);

      const message = opts.message ? `${name}: ${opts.message}` : `${name}: sync ${isoLocal()}`;
      const commitRes = await git(["commit", "-m", message], wt.path);
      if (commitRes.code !== 0) throw new Error(commitRes.stderr);

      report(`${name}: committed (${dirty} change(s))`);
      // Advisory only: a failure here must not mark a project whose commit already
      // landed as errored (exit code) or skip nothing else — the warning is best-effort.
      const state = await readCurrentState(wt.path).catch(() => null);
      if (state) {
        const rerun = rerunCommand(all, wt);
        const stamp = await stampWarning(name, wt.path, state.stamp, rerun).catch(() => null);
        if (stamp) report(stamp, true);
        const overages = currentStateOverages(state);
        if (overages.length > 0) {
          const size = overages.map(({ size, limit }) => `${size} (over ${limit})`).join(", ");
          report(`${name}: WARN current-state.md is ${size}. ` +
            `Collapse landed work to current facts and links, then re-run: ${rerun}`, true);
        }
      }
    } catch (err) {
      hadError = true;
      report(`${wt.branch}: ERROR ${(err as Error).message}`, true);
    }
  }

  if (await hasOrigin(vault)) {
    // Scoped to this machine's attached worktree branches, not `--all`: a
    // bare-cloned vault (`init --from`) mirrors every branch as a local head,
    // including ones never attached here. Pushing those stale heads fails
    // non-fast-forward the moment another machine advances them.
    const attached = all.map((wt) => wt.branch);
    // A branch that is only behind origin has nothing to send, but naming it in the push gets
    // it rejected as non-fast-forward. The tracking refs are not trusted after a failed fetch, or
    // when a push goes anywhere other than the single URL they were fetched from.
    const trustRefs = !fetchFailed && (await pushesToFetchUrl(vault));
    const contained = !trustRefs ? attached.map(() => false) : await Promise.all(attached.map((branch) => containedInOrigin(vault, branch)));
    const pushBranches = attached.filter((_, i) => !contained[i]);
    if (attached.length === 0) {
      report("push: skipped (no project worktrees)");
    } else {
      // Never run with no refspec: `git push origin` would choose branches by config.
      const pushRes = pushBranches.length > 0 ? await git(["push", "origin", ...pushBranches], vault) : null;
      if (pushRes && pushRes.code !== 0) {
        hadError = true;
        report(`push: ERROR ${pushRes.stderr}`, true);
      } else {
        report("push: ok");
      }
    }
  } else {
    report("push: skipped (no origin)", true);
  }

  return hadError ? 1 : 0;
}
