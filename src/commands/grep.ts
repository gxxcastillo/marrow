import { detachedWorktrees, withBranch } from "../detached";
import { commandOnPath, listProjectWorktrees, splitByMissing, vaultDir } from "../git";
import { countLabel } from "../format";
import { unattachedBranches } from "../vault";

// Unattached branches go to stderr, never stdout: stdout belongs to rg's match
// stream, which callers pipe. A partial search reported as a complete one is
// the failure mode grep exists to prevent, one level up.
function reportPartial(searched: number, unattached: string[]): void {
  if (unattached.length === 0) return;
  const scope = searched === 0
    ? "no project branches are attached here"
    : `searched ${searched} of ${searched + unattached.length} project branches`;
  console.error(
    `marrow grep: ${scope}; ${countLabel(unattached.length, "branch", "branches")} in the vault not attached on this machine ` +
      `(attach with \`marrow attach <project-path>\`): ${unattached.join(", ")}`,
  );
}

export async function grepCommand(pattern: string, extraArgs: string[], marrowHome: string): Promise<number> {
  const vault = vaultDir(marrowHome);
  const worktrees = await listProjectWorktrees(vault);
  // The files are still there when no branch is checked out, so they are searched.
  const detached = (await detachedWorktrees(vault)).filter((wt) => !wt.missing);
  const unattached = await unattachedBranches(vault, [...worktrees, ...withBranch(detached)]);

  if (worktrees.length + detached.length === 0) {
    console.log("No project worktrees.");
    reportPartial(0, unattached);
    return 0;
  }

  // A registered worktree whose directory is gone can't be searched; report
  // it rather than pass a nonexistent path to rg/grep.
  const { present, missing } = splitByMissing(worktrees);
  if (missing.length > 0) {
    console.error(
      `marrow grep: skipping ${countLabel(missing.length, "branch", "branches")} with a missing worktree directory ` +
        `(run \`marrow detach <project>\` to clear the registration): ${missing.map((w) => w.branch).join(", ")}`,
    );
  }
  if (present.length + detached.length === 0) {
    console.log("No project worktrees.");
    reportPartial(0, unattached);
    return 0;
  }
  if (!commandOnPath("rg")) {
    console.error("rg is required for marrow grep");
    return 1;
  }
  const paths = [...present, ...detached].map((w) => w.path);
  reportPartial(paths.length, unattached);

  const proc = Bun.spawn(["rg", "--hidden", "--no-ignore", "-g", "!.git", pattern, ...extraArgs, ...paths], {
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exited;
}
