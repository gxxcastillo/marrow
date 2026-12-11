import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { syncCommand } from "../src/commands/sync";
import { git, vaultDir } from "../src/git";
import { addProjectWorktree, addUnattachedBranch, deleteWorktreeDir, makeFixture, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

// Documents what `sync` pushes: every branch attached on this machine, not only the
// named targets. Each case starts from the same state: alpha and beta attached, both
// seeded on origin, each with one committed-but-unpushed vault commit.

const fixtures: Fixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fx) => fx.cleanup()));
});

async function tips(repo: string): Promise<Record<string, string>> {
  const res = await git(["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"], repo);
  return Object.fromEntries(res.stdout.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
}

interface Setup { fx: Fixture; vault: string; alpha: string; beta: string; before: Record<string, string> }

async function setup(opts: { alphaUnpushed?: boolean } = {}): Promise<Setup> {
  const fx = await makeFixture();
  fixtures.push(fx);
  const alpha = await addProjectWorktree(fx, "alpha");
  const beta = await addProjectWorktree(fx, "beta");
  if (opts.alphaUnpushed !== false) await git(["commit", "--allow-empty", "-q", "-m", "alpha unpushed"], alpha);
  await git(["commit", "--allow-empty", "-q", "-m", "beta unpushed"], beta);
  const vault = vaultDir(fx.marrowHome);
  return { fx, vault, alpha, beta, before: await tips(fx.bareOrigin) };
}

const reached = (s: Setup, after: Record<string, string>, branch: string, local: Record<string, string>) =>
  after[branch] === local[branch] && after[branch] !== s.before[branch];

describe("sync push scope", () => {
  test("named sync, bare sync and a selected-only push: which unpushed branches reach origin", async () => {
    const named = await setup();
    const localNamed = await tips(named.vault);
    const namedRun = await captureLogs(() => syncCommand(["alpha"], {}, named.fx.marrowHome));
    const afterNamed = await tips(named.fx.bareOrigin);

    const bare = await setup();
    const localBare = await tips(bare.vault);
    const bareRun = await captureLogs(() => syncCommand([], {}, bare.fx.marrowHome));
    const afterBare = await tips(bare.fx.bareOrigin);

    const selected = await setup();
    const localSelected = await tips(selected.vault);
    await git(["push", "origin", "alpha"], selected.vault);
    const afterSelected = await tips(selected.fx.bareOrigin);

    expect(namedRun.code).toBe(0);
    expect(bareRun.code).toBe(0);
    expect(namedRun.outLines).toContain("push: ok");

    // Named sync pushes beta's unselected commit too; the selected-only baseline does not.
    expect(reached(named, afterNamed, "alpha", localNamed)).toBe(true);
    expect(reached(named, afterNamed, "beta", localNamed)).toBe(true);
    expect(reached(bare, afterBare, "alpha", localBare)).toBe(true);
    expect(reached(bare, afterBare, "beta", localBare)).toBe(true);
    expect(reached(selected, afterSelected, "alpha", localSelected)).toBe(true);
    expect(afterSelected.beta).toBe(selected.before.beta);
    expect(afterNamed.main).toBe(named.before.main);
  });

  test("named sync of one project pushes another project's earlier commit even when the named one is clean", async () => {
    const s = await setup({ alphaUnpushed: false });
    const local = await tips(s.vault);
    const { code } = await captureLogs(() => syncCommand(["alpha"], {}, s.fx.marrowHome));
    const after = await tips(s.fx.bareOrigin);
    expect(code).toBe(0);
    expect(after.alpha).toBe(s.before.alpha);
    expect(after.beta).toBe(local.beta);
    expect(after.beta).not.toBe(s.before.beta);
  });

  test("named sync of an unknown project still pushes every attached branch and exits 1", async () => {
    const s = await setup();
    const local = await tips(s.vault);
    const { code, errLines, outLines } = await captureLogs(() => syncCommand(["nope"], {}, s.fx.marrowHome));
    const after = await tips(s.fx.bareOrigin);
    expect(code).toBe(1);
    expect(errLines).toContain("unknown project: nope");
    expect(outLines).toContain("push: ok");
    expect(after.alpha).toBe(local.alpha);
    expect(after.beta).toBe(local.beta);
  });

  test("named sync of a project whose worktree is missing errors, yet pushes its branch and the others", async () => {
    const s = await setup();
    const local = await tips(s.vault);
    await deleteWorktreeDir(s.alpha);
    const { code, errLines, outLines } = await captureLogs(() => syncCommand(["alpha"], {}, s.fx.marrowHome));
    const after = await tips(s.fx.bareOrigin);
    expect(code).toBe(1);
    expect(errLines.join("\n")).toContain("alpha: ERROR worktree directory missing");
    expect(outLines).toContain("push: ok");
    expect(after.alpha).toBe(local.alpha);
    expect(after.beta).toBe(local.beta);
  });

  test("a branch mirrored in the vault but not attached here is not pushed by named or bare sync", async () => {
    const s = await setup();
    await addUnattachedBranch(s.fx, "gamma");
    const gammaOnOrigin = (await tips(s.fx.bareOrigin)).gamma;
    // Local-only commit on the unattached branch, committed through plumbing (no worktree).
    const tree = (await git(["rev-parse", "gamma^{tree}"], s.vault)).stdout;
    const commit = (await git(["commit-tree", tree, "-p", "gamma", "-m", "gamma unpushed"], s.vault)).stdout;
    await git(["update-ref", "refs/heads/gamma", commit], s.vault);

    for (const targets of [["alpha"], []]) {
      const { code, outLines } = await captureLogs(() => syncCommand(targets, {}, s.fx.marrowHome));
      expect(code).toBe(0);
      expect(outLines).toContain("push: ok");
      expect((await tips(s.fx.bareOrigin)).gamma).toBe(gammaOnOrigin);
    }
    expect((await tips(s.vault)).gamma).toBe(commit);
  });

  test("one rejected branch fails the push with exit 1 but the other attached branch still lands", async () => {
    const s = await setup();
    const local = await tips(s.vault);
    // Another machine advances origin/alpha, so local alpha (one commit ahead) diverges.
    const clone = path.join(s.fx.root, "other-machine");
    await git(["clone", "-q", "-b", "alpha", s.fx.bareOrigin, clone], s.fx.root);
    await setTestIdentity(clone);
    await git(["commit", "--allow-empty", "-q", "-m", "remote alpha"], clone);
    await git(["push", "-q", "origin", "alpha"], clone);
    const remoteAlpha = (await tips(s.fx.bareOrigin)).alpha;

    const { code, errLines, outLines } = await captureLogs(() => syncCommand(["beta"], {}, s.fx.marrowHome));
    const after = await tips(s.fx.bareOrigin);
    expect(code).toBe(1);
    expect(outLines).not.toContain("push: ok");
    expect(errLines.join("\n")).toContain("push: ERROR");
    expect(errLines.join("\n")).toContain("[rejected]");
    expect(after.alpha).toBe(remoteAlpha);
    expect(after.beta).toBe(local.beta);
  });
});
