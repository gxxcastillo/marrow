import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { syncCommand } from "../src/commands/sync";
import { parentChanges, parentKind } from "../src/parent-status";
import { dirtyCount, git, lastCommit, vaultDir } from "../src/git";
import { addProjectWorktree, deleteWorktreeDir, makeFixture, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

// Advances origin/<branch> without touching the local worktree, simulating a
// push from another machine (or an earlier sync of this same one).
async function advanceOrigin(fx: Fixture, branch: string, file = "remote-change.md"): Promise<void> {
  const tmp = path.join(fx.root, `advance-${branch}`);
  await git(["clone", "-q", "-b", branch, fx.bareOrigin, tmp], fx.root);
  await setTestIdentity(tmp);
  await Bun.write(path.join(tmp, file), "remote change\n");
  await git(["add", "-A"], tmp);
  await git(["commit", "-q", "-m", "remote change"], tmp);
  const pushed = await git(["push", "-q", "origin", branch], tmp);
  if (pushed.code !== 0) throw new Error(`advanceOrigin push failed: ${pushed.stderr}`);
}

// Runs the indented lines of a refusal, the commands, exactly as printed.
function runPrintedSteps(message: string, cwd: string) {
  const script = message.split("\n").filter((l) => l.startsWith("  ")).join("\n");
  return Bun.spawnSync(["sh", "-e", "-c", script], { cwd });
}

describe("sync", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  test("commits dirty projects with a default timestamped message and pushes", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "note.md"), "note\n");

    const { code } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(0);
    expect(await dirtyCount(agentsPath)).toBe(0);

    const commit = await lastCommit(agentsPath);
    expect(commit?.subject).toMatch(/^alpha: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);

    const rev = await git(["rev-parse", "HEAD"], agentsPath);
    const remoteRev = await git(["rev-parse", "origin/alpha"], agentsPath);
    expect(remoteRev.stdout).toBe(rev.stdout);
  });

  test("uses a custom message prefixed with the project name", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "note.md"), "note\n");

    await captureLogs(() => syncCommand([], { message: "did a thing" }, fx.marrowHome));
    const commit = await lastCommit(agentsPath);
    expect(commit?.subject).toBe("alpha: did a thing");
  });

  test("skips clean projects", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    const before = await lastCommit(agentsPath);

    await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    const after = await lastCommit(agentsPath);
    expect(after?.subject).toBe(before?.subject);
  });

  test("only syncs the named project when targets are given", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    const betaPath = await addProjectWorktree(fx, "beta");
    await Bun.write(path.join(alphaPath, "note.md"), "note\n");
    await Bun.write(path.join(betaPath, "note.md"), "note\n");

    const { code } = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));
    expect(code).toBe(0);
    expect(await dirtyCount(alphaPath)).toBe(0);
    expect(await dirtyCount(betaPath)).toBe(1);
  });

  test("returns exit 1 and names an unknown project target", async () => {
    const { code, errLines } = await captureLogs(() => syncCommand(["nonexistent"], {}, fx.marrowHome));
    expect(code).toBe(1);
    expect(errLines).toContain("unknown project: nonexistent");
  });

  test("an ambiguous target name syncs neither match and names both paths", async () => {
    const vault = vaultDir(fx.marrowHome);
    const agentsA = path.join(fx.projectsRoot, "team-a", "shared", ".agents");
    const agentsB = path.join(fx.projectsRoot, "team-b", "shared", ".agents");
    for (const [agentsPath, branch] of [[agentsA, "shared-a"], [agentsB, "shared-b"]] as const) {
      const wt = await git(["worktree", "add", "--orphan", "-b", branch, agentsPath], vault);
      expect(wt.code).toBe(0);
      await setTestIdentity(agentsPath);
      await git(["commit", "--allow-empty", "-q", "-m", "seed"], agentsPath);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");
    }

    const { code, errLines } = await captureLogs(() => syncCommand(["shared"], {}, fx.marrowHome));
    expect(code).toBe(1);
    expect(errLines[0]).toContain("ambiguous name shared matches:");
    expect(errLines[0]).toContain(agentsA);
    expect(errLines[0]).toContain(agentsB);
    expect(await dirtyCount(agentsA)).toBe(1);
    expect(await dirtyCount(agentsB)).toBe(1);
  });

  test("surfaces a push failure as a non-zero exit", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "note.md"), "note\n");
    await git(["remote", "set-url", "origin", path.join(fx.root, "does-not-exist.git")], vaultDir(fx.marrowHome));

    const { code } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(1);
  });

  test("skips push with a warning (not an error) when there is no origin", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await git(["remote", "remove", "origin"], vaultDir(fx.marrowHome));
    await Bun.write(path.join(agentsPath, "note.md"), "note\n");

    const { code } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(0);
    expect(await dirtyCount(agentsPath)).toBe(0);
  });

  test("warns and skips a deleted project directory when no targets are named", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    await addProjectWorktree(fx, "beta");
    await deleteWorktreeDir(alphaPath);

    const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(0);
    expect(errLines.join("\n")).toContain("alpha: WARN worktree directory missing");
    expect(errLines.join("\n")).toContain("marrow detach alpha");
  });

  test("errors on a deleted project directory named explicitly", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    await deleteWorktreeDir(alphaPath);

    const { code, errLines } = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));
    expect(code).toBe(1);
    expect(errLines.join("\n")).toContain("alpha: ERROR worktree directory missing");
  });

  test("still pushes a missing worktree's branch, since only the directory is gone", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    await git(["commit", "--allow-empty", "-q", "-m", "local only"], alphaPath);
    await deleteWorktreeDir(alphaPath);

    const { code } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(0);
    const remoteRev = await git(["rev-parse", "origin/alpha"], vaultDir(fx.marrowHome));
    const localRev = await git(["rev-parse", "refs/heads/alpha"], vaultDir(fx.marrowHome));
    expect(remoteRev.stdout).toBe(localRev.stdout);
  });

  test("names the stash/merge/stash-pop steps for a dirty worktree behind its upstream", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await advanceOrigin(fx, "alpha");
    await Bun.write(path.join(agentsPath, "local-change.md"), "local\n");

    const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(1);
    const message = errLines.find((l) => l.includes("reconcile manually"));
    expect(message).toBeDefined();
    expect(message).toContain("git stash push --include-untracked\n");
    expect(message).toContain(`git merge --ff-only origin/alpha`);
    expect(message).toContain("git stash pop");
    expect(message).not.toContain("git pull");
    expect(await dirtyCount(agentsPath)).toBe(1); // untouched: nothing was stashed or merged
  });

  test("the printed steps carry a new untracked thread file across an origin move", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await advanceOrigin(fx, "alpha");
    const thread = path.join("threads", "abcde-new-thread.md");
    await Bun.write(path.join(agentsPath, thread), "new thread\n");

    const refused = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(refused.code).toBe(1);
    const message = refused.errLines.find((l) => l.includes("reconcile manually"))!;
    const steps = runPrintedSteps(message, fx.root);
    expect(steps.stderr.toString()).not.toContain("error");
    expect(steps.exitCode).toBe(0);

    const { code } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(0);
    expect(await Bun.file(path.join(agentsPath, thread)).text()).toBe("new thread\n");
    const pushed = await git(["show", `refs/heads/alpha:${thread}`], fx.bareOrigin);
    expect(pushed.code).toBe(0);
    expect(pushed.stdout).toContain("new thread");
  });

  test("the printed steps survive spaces and shell characters in the path and branch", async () => {
    const agentsPath = await addProjectWorktree(fx, "bob's notes", "a&b");
    await advanceOrigin(fx, "a&b");
    await Bun.write(path.join(agentsPath, "local-change.md"), "local\n");

    const { errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    const message = errLines.find((l) => l.includes("reconcile manually"))!;
    expect(runPrintedSteps(message, fx.root).exitCode).toBe(0);
    expect(await Bun.file(path.join(agentsPath, "remote-change.md")).exists()).toBe(true);
    expect(await Bun.file(path.join(agentsPath, "local-change.md")).text()).toBe("local\n");
  });

  test("warns not to re-run sync when origin added the same path as an untracked file", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await advanceOrigin(fx, "alpha", "clash.md");
    await Bun.write(path.join(agentsPath, "clash.md"), "local\n");

    const { errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    const message = errLines.find((l) => l.includes("reconcile manually"))!;
    expect(message).toContain("If a step fails, stop and do not re-run sync");
    expect(message).toContain("git show 'stash@{0}^3:<path>'");

    const steps = runPrintedSteps(message, fx.root);
    expect(steps.exitCode).not.toBe(0);
    expect(steps.stderr.toString()).toContain("already exists, no checkout");
    expect((await git(["show", "stash@{0}^3:clash.md"], agentsPath)).stdout).toContain("local");
  });

  test("tells a refused project to re-run with a target that resolves to it alone", async () => {
    // Another project's branch is named like this checkout's directory.
    const agentsPath = await addProjectWorktree(fx, "alpha", "alpha-key");
    await addProjectWorktree(fx, "beta", "alpha");
    await advanceOrigin(fx, "alpha-key");
    await Bun.write(path.join(agentsPath, "local-change.md"), "local\n");

    const { errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    const message = errLines.find((l) => l.includes("reconcile manually"));
    expect(message).toEndWith("Then re-run: marrow sync alpha-key");
  });

  test("names the pull-with-merge step for a diverged worktree", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await advanceOrigin(fx, "alpha");
    await git(["commit", "--allow-empty", "-q", "-m", "local only"], agentsPath);

    const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(1);
    const message = errLines.find((l) => l.includes("has diverged from origin/alpha"));
    expect(message).toBeDefined();
    expect(message).toContain("git pull --no-rebase origin alpha");
    expect(message).not.toContain("git stash");
  });

  test("names both the stash and the pull steps for a worktree that is dirty and diverged at once", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await advanceOrigin(fx, "alpha");
    await git(["commit", "--allow-empty", "-q", "-m", "local only"], agentsPath);
    await Bun.write(path.join(agentsPath, "local-change.md"), "local\n");

    const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
    expect(code).toBe(1);
    const message = errLines.find((l) => l.includes("has diverged from origin/alpha"));
    expect(message).toBeDefined();
    // Order matters: stash before the pull, pop after, so the uncommitted
    // changes aren't dropped by the reconciliation itself.
    const stashIndex = message!.indexOf("git stash push --include-untracked\n");
    const pullIndex = message!.indexOf("git pull --no-rebase origin alpha");
    const popIndex = message!.indexOf("git stash pop");
    expect(stashIndex).toBeGreaterThan(-1);
    expect(pullIndex).toBeGreaterThan(stashIndex);
    expect(popIndex).toBeGreaterThan(pullIndex);
    expect(message).toContain("resolve and commit the merge, then run `git stash pop` before re-running sync");
    expect(await dirtyCount(agentsPath)).toBe(1); // untouched: nothing was stashed or merged
  });

  test("notes when -m fans out to more than one dirty project", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    const betaPath = await addProjectWorktree(fx, "beta");
    await Bun.write(path.join(alphaPath, "note.md"), "note\n");
    await Bun.write(path.join(betaPath, "note.md"), "note\n");

    const { errLines } = await captureLogs(() => syncCommand([], { message: "weekly review" }, fx.marrowHome));
    expect(errLines.join("\n")).toContain("note: -m applies the same message to all 2 dirty projects");
    expect((await lastCommit(alphaPath))?.subject).toBe("alpha: weekly review");
    expect((await lastCommit(betaPath))?.subject).toBe("beta: weekly review");
  });

  test("stays silent about fan-out with only one dirty project", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "note.md"), "note\n");

    const { errLines } = await captureLogs(() => syncCommand([], { message: "just alpha" }, fx.marrowHome));
    expect(errLines.join("\n")).not.toContain("fans out");
    expect(errLines.join("\n")).not.toContain("dirty projects");
  });

  describe("large current-state warning", () => {
    async function syncWithLines(count: number) {
      const agentsPath = await addProjectWorktree(fx, "alpha");
      await Bun.write(path.join(agentsPath, "current-state.md"), "line\n".repeat(count));
      const result = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      return { ...result, agentsPath };
    }

    test("warns, but still commits, past 300 lines", async () => {
      const { code, errLines, agentsPath } = await syncWithLines(301);
      expect(code).toBe(0);
      expect(await dirtyCount(agentsPath)).toBe(0);
      expect(errLines.join("\n")).toContain("alpha: WARN current-state.md is 301 lines (over 300)");
    });

    test("warns when a saved state file crosses the byte limit with a malformed stamp", async () => {
      const agentsPath = await addProjectWorktree(fx, "alpha");
      const stamp = "As of 2026-12-10 (`620ddf5` + Dial redesign)\n";
      const statePath = path.join(agentsPath, "current-state.md");
      const atLimit = stamp + "x".repeat(32_768 - stamp.length - 1) + "\n";
      await Bun.write(statePath, atLimit);
      const exact = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));
      expect(exact.errLines.join("\n")).not.toContain("bytes (over");

      await Bun.write(statePath, atLimit + "x\n");
      const { code, errLines } = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));
      expect(errLines.join("\n")).toContain("alpha: WARN current-state.md has a missing or malformed As of stamp");
      expect(errLines.join("\n")).toContain("alpha: WARN current-state.md is 32770 bytes (over 32768)");
      expect(code).toBe(0);
      expect(await dirtyCount(agentsPath)).toBe(0);
      expect((await git(["rev-parse", "origin/alpha"], agentsPath)).stdout).toBe(
        (await git(["rev-parse", "HEAD"], agentsPath)).stdout,
      );
    });

    test("checks the stamp when the commit concludes a merge, labelled by directory name", async () => {
      const agentsPath = await addProjectWorktree(fx, "alpha", "alpha-key");
      await git(["checkout", "-q", "-b", "side"], agentsPath);
      await Bun.write(path.join(agentsPath, "current-state.md"), "no stamp\n".repeat(301));
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "side"], agentsPath);
      await git(["checkout", "-q", "alpha-key"], agentsPath);
      expect((await git(["merge", "--no-ff", "--no-commit", "side"], agentsPath)).code).toBe(0);

      const { code, errLines } = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));
      expect(code).toBe(0);
      expect((await git(["rev-parse", "--verify", "HEAD^2"], agentsPath)).code).toBe(0);
      expect(errLines).toHaveLength(2);
      for (const line of errLines) {
        expect(line).toStartWith("alpha: WARN current-state.md");
        expect(line).toEndWith("re-run: marrow sync alpha-key");
      }
    });

    test("stays quiet at 300 lines", async () => {
      const { errLines } = await syncWithLines(300);
      expect(errLines.join("\n")).not.toContain("lines (over 300)");
    });

    test("warns when the commit leaves the large file alone, and not on a clean project", async () => {
      const { agentsPath } = await syncWithLines(301);
      const clean = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(clean.errLines.join("\n")).not.toContain("lines (over 300)");

      await Bun.write(path.join(agentsPath, "note.md"), "note\n");
      const { errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(errLines.join("\n")).toContain("alpha: WARN current-state.md is 301 lines");
    });
  });

  describe("stale stamp warning", () => {
    // Parent repo with one commit; .agents/ stamped at that commit.
    async function stampedProject(): Promise<{ parent: string; agentsPath: string }> {
      const agentsPath = await addProjectWorktree(fx, "alpha");
      const parent = path.dirname(agentsPath);
      await git(["init", "-q", "-b", "main"], parent);
      await setTestIdentity(parent);
      await Bun.write(path.join(parent, "one.txt"), "one\n");
      await git(["add", "one.txt"], parent);
      await git(["commit", "-q", "-m", "one"], parent);
      const sha = (await git(["rev-parse", "--short", "HEAD"], parent)).stdout;
      await Bun.write(path.join(agentsPath, "current-state.md"), `# Current state\n\nAs of 2026-09-08 (@${sha} + one)\n`);
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "alpha: stamp"], agentsPath);
      return { parent, agentsPath };
    }

    async function advanceParent(parent: string): Promise<void> {
      await Bun.write(path.join(parent, "two.txt"), "two\n");
      await git(["add", "two.txt"], parent);
      await git(["commit", "-q", "-m", "two"], parent);
    }

    test("warns, but still commits, when the parent moved and current-state.md is not in the changeset", async () => {
      const { parent, agentsPath } = await stampedProject();
      await advanceParent(parent);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");

      const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(code).toBe(0);
      expect(await dirtyCount(agentsPath)).toBe(0);
      expect(errLines.join("\n")).toContain("alpha: WARN current-state.md not in this sync");
      expect(errLines.join("\n")).toContain("parent HEAD is 1 commit past its stamp");
    });

    // The stamp stays valid-but-stale (the original sha, parent one commit ahead), so only the
    // changeset check keeps this quiet: without it, the same state warns (see the test above).
    test("stays quiet when current-state.md is part of the changeset", async () => {
      const { parent, agentsPath } = await stampedProject();
      await advanceParent(parent);
      const statePath = path.join(agentsPath, "current-state.md");
      await Bun.write(statePath, `${await Bun.file(statePath).text()}Edited without moving the stamp.\n`);

      const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(code).toBe(0);
      expect(errLines.join("\n")).not.toContain("current-state.md not in this sync");
    });

    test("stays quiet when the stamp still matches the parent HEAD", async () => {
      const { agentsPath } = await stampedProject();
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");

      const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(code).toBe(0);
      expect(errLines.join("\n")).not.toContain("current-state.md not in this sync");
    });

    test("only notes, not warns, about a stamp that is not in the parent's history", async () => {
      const { agentsPath } = await stampedProject();
      await Bun.write(path.join(agentsPath, "current-state.md"), "As of 2026-09-08 (@deadbee + gone)\n");
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "alpha: bad stamp"], agentsPath);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");

      const { errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(errLines.join("\n")).toContain("alpha: note: current-state.md not in this sync");
      expect(errLines.join("\n")).not.toContain("WARN");
    });

    test("stays quiet when current-state.md has no stamp, even though the parent moved", async () => {
      const { parent, agentsPath } = await stampedProject();
      await Bun.write(path.join(agentsPath, "current-state.md"), "# Current state\n\nno stamp here\n");
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "alpha: unstamp"], agentsPath);
      await advanceParent(parent);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");

      const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(code).toBe(0);
      expect(errLines.join("\n")).not.toContain("current-state.md not in this sync");
    });

    test("stays quiet when the parent is not a git repo", async () => {
      const agentsPath = await addProjectWorktree(fx, "alpha");
      await Bun.write(path.join(agentsPath, "current-state.md"), "# Current state\n\nAs of 2026-09-08 (@abc1234 + x)\n");
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "alpha: stamp"], agentsPath);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");

      const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(code).toBe(0);
      expect(errLines.join("\n")).not.toContain("current-state.md not in this sync");
    });

    // Stale-looking stamp (parent has no matching commit) plus a changeset without current-state.md.
    async function syncWithOddParent(prepare: (parent: string) => Promise<void>): Promise<string> {
      const agentsPath = await addProjectWorktree(fx, "alpha");
      const parent = path.dirname(agentsPath);
      await prepare(parent);
      await Bun.write(path.join(agentsPath, "current-state.md"), "# Current state\n\nAs of 2026-09-08 (@abc1234 + x)\n");
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "alpha: stamp"], agentsPath);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");
      const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(code).toBe(0);
      return errLines.join("\n");
    }

    test("stays quiet when the parent is a bare repository", async () => {
      const err = await syncWithOddParent(async (parent) => {
        await git(["init", "-q", "--bare", "-b", "main"], parent);
      });
      expect(err).not.toContain("current-state.md not in this sync");
    });

    test("stays quiet when an enclosing repository ignores the parent", async () => {
      const err = await syncWithOddParent(async (parent) => {
        const outer = path.dirname(parent);
        await git(["init", "-q", "-b", "main"], outer);
        await Bun.write(path.join(outer, ".gitignore"), `${path.basename(parent)}/\n`);
      });
      expect(err).not.toContain("current-state.md not in this sync");
    });

    async function ignoredParentWithTrackedFile(modify: boolean): Promise<string> {
      let parentPath = "";
      const err = await syncWithOddParent(async (parent) => {
        parentPath = parent;
        const outer = path.dirname(parent);
        await git(["init", "-q", "-b", "main"], outer);
        await Bun.write(path.join(outer, ".gitignore"), `${path.basename(parent)}/\n`);
        await Bun.write(path.join(parent, "tracked.txt"), "one\n");
        await git(["add", "-f", `${path.basename(parent)}/tracked.txt`], outer);
        await git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "track"], outer);
        if (modify) await Bun.write(path.join(parent, "tracked.txt"), "two\n");
      });
      const changes = await parentChanges(parentPath);
      const kind = await parentKind(parentPath);
      expect(kind).toBe(changes.kind === "measured" ? "work-tree" : changes.kind);
      return `${kind}\n${err}`;
    }

    // Git's check-ignore does not match a directory that holds tracked files, so both paths
    // measure it; what matters is that they give the same answer.
    test("an ignored parent with tracked, unmodified files classifies the same for status and sync", async () => {
      const out = await ignoredParentWithTrackedFile(false);
      expect(out.split("\n")[0]).toBe("work-tree");
    });

    test("an ignored parent with tracked, modified files classifies the same for status and sync", async () => {
      const out = await ignoredParentWithTrackedFile(true);
      expect(out.startsWith("work-tree\n")).toBe(true);
    });

    test("stays quiet when the parent cannot be measured", async () => {
      const err = await syncWithOddParent(async (parent) => {
        await Bun.write(path.join(parent, ".git"), `gitdir: ${path.join(fx.root, "nowhere")}\n`);
      });
      expect(err).not.toContain("current-state.md not in this sync");
    });

    test("a failure while checking the stamp does not fail the sync", async () => {
      const { parent, agentsPath } = await stampedProject();
      await advanceParent(parent);
      // A directory named current-state.md makes reading it throw (EISDIR).
      await git(["rm", "-q", "current-state.md"], agentsPath);
      await Bun.write(path.join(agentsPath, "current-state.md", "inner.md"), "inner\n");
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "alpha: state as directory"], agentsPath);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");

      const { code, errLines } = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(code).toBe(0);
      expect(errLines.join("\n")).not.toContain("ERROR");
      expect(await dirtyCount(agentsPath)).toBe(0);
    });
  });
});
