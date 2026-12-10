import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rename, utimes } from "node:fs/promises";
import path from "node:path";
import { statusCommand } from "../src/commands/status";
import { git } from "../src/git";
import { parentChanges } from "../src/parent-status";
import {
  addProjectWorktree,
  addUnattachedBranch,
  deleteWorktreeDir,
  makeFixture,
  setTestIdentity,
  type Fixture,
} from "./fixtures";
import { captureLogs } from "./helpers";

describe("status", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  test("reports no project worktrees for a fresh vault", async () => {
    const { code, outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(code).toBe(0);
    expect(outLines).toEqual(["No projects attached on this machine. Run `marrow attach <project-path>` to get started."]);
  });

  test("lists clean pushed projects and summarizes", async () => {
    await addProjectWorktree(fx, "alpha");
    const { code, outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(code).toBe(0);
    expect(outLines[0]).toBe("1 project: all clean, all synced");
    expect(outLines[1]).toBe("");
    expect(outLines[2]).toContain("PROJECT");
    expect(outLines[2]).toContain("STATUS");
    expect(outLines[4]).toContain("alpha");
    expect(outLines[4]).toContain("clean, synced");
  });

  test("surfaces stale, oversized, and blocked-on-you memory", async () => {
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await mkdir(projectDir, { recursive: true });
    await git(["init", "-q", "-b", "main"], projectDir);
    await setTestIdentity(projectDir);
    await Bun.write(path.join(projectDir, ".gitignore"), ".agents/\n");
    await git(["add", ".gitignore"], projectDir);
    await git(["commit", "-q", "-m", "initial parent"], projectDir);
    const stampedHead = (await git(["rev-parse", "--short", "HEAD"], projectDir)).stdout;

    const agentsPath = await addProjectWorktree(fx, "alpha");
    await mkdir(path.join(agentsPath, "plans"));
    const state = [
      `As of 2026-08-31 (alpha @${stampedHead})`,
      ...Array.from({ length: 300 }, (_, index) => `line ${index + 1}`),
    ].join("\n");
    await Bun.write(path.join(agentsPath, "current-state.md"), `${state}\n`);
    await Bun.write(
      path.join(agentsPath, "plans", "approval-plan.md"),
      "# Approval\n\nBlocked on you: approve the fixture (2026-08-31)\ncontinuation is not printed\n",
    );
    await git(["add", "current-state.md", "plans/approval-plan.md"], agentsPath);
    await git(["commit", "-q", "-m", "alpha: add memory signals"], agentsPath);
    await git(["push", "-q", "origin", "alpha"], agentsPath);

    await Bun.write(path.join(projectDir, "advance.txt"), "advance\n");
    await git(["add", "advance.txt"], projectDir);
    await git(["commit", "-q", "-m", "advance parent"], projectDir);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toBe(
      "1 project: all clean, all synced, 1 stale project, 1 oversized current-state.md, 1 blocked on you",
    );
    expect(outLines[4]).toContain("stale (parent 1 commit past stamp)");
    expect(outLines[4]).toContain("large current-state.md (301 lines)");
    expect(outLines).toContain("Blocked on you:");
    expect(outLines).toContain("  alpha: Blocked on you: approve the fixture (2026-08-31)");
    expect(outLines.join("\n")).not.toContain("continuation is not printed");
  });

  test("surfaces blocked-on-you from a bare-named plan file, without a -plan.md suffix", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await mkdir(path.join(agentsPath, "plans"));
    await Bun.write(
      path.join(agentsPath, "plans", "approval.md"),
      "# Approval\n\nBlocked on you: approve the fixture (2026-09-02)\n",
    );
    await git(["add", "plans/approval.md"], agentsPath);
    await git(["commit", "-q", "-m", "alpha: add bare-named plan"], agentsPath);
    await git(["push", "-q", "origin", "alpha"], agentsPath);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines).toContain("Blocked on you:");
    expect(outLines).toContain("  alpha: Blocked on you: approve the fixture (2026-09-02)");
  });

  test("flags a short file over the byte limit and reports an unreadable stamp", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    const state = "As of 2026-12-10 (`620ddf5` + Dial redesign)\n" + "—".repeat(11_000) + "\n";
    await Bun.write(path.join(agentsPath, "current-state.md"), state);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toContain("1 oversized current-state.md");
    expect(outLines[4]).toContain("freshness unknown (missing or malformed As of stamp)");
    expect(outLines[4]).toContain(`large current-state.md (${Buffer.byteLength(state)} bytes)`);
  });

  test("keeps clean output unchanged for a fresh stamp with no blocked lines", async () => {
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await mkdir(projectDir, { recursive: true });
    await git(["init", "-q", "-b", "main"], projectDir);
    await setTestIdentity(projectDir);
    await Bun.write(path.join(projectDir, ".gitignore"), ".agents/\n");
    await git(["add", ".gitignore"], projectDir);
    await git(["commit", "-q", "-m", "initial parent"], projectDir);
    const parentHead = (await git(["rev-parse", "--short", "HEAD"], projectDir)).stdout;

    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "current-state.md"), `As of 2026-08-31 (alpha @${parentHead})\n`);
    await git(["add", "current-state.md"], agentsPath);
    await git(["commit", "-q", "-m", "alpha: add current state"], agentsPath);
    await git(["push", "-q", "origin", "alpha"], agentsPath);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toBe("1 project: all clean, all synced");
    expect(outLines).toHaveLength(5);
    expect(outLines[4]).toContain("clean, synced");
  });

  test("flags a worktree over the weight threshold as heavy", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "big.bin"), Buffer.alloc(6 * 1024 * 1024));

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toContain("1 heavy worktree");
    expect(outLines[4]).toContain("heavy worktree (6.0M)");
  });

  test("does not flag a worktree under the weight threshold", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "small.bin"), Buffer.alloc(4 * 1024 * 1024));

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).not.toContain("heavy worktree");
    expect(outLines[4]).not.toContain("heavy worktree");
  });

  test("shows the branch key without rewriting it", async () => {
    await addProjectWorktree(fx, "alpha", "alpha");

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[2]).toContain("KEY");
    expect(outLines[4]).toContain(path.join("dev", "alpha"));
    expect(outLines[4]).toContain("alpha");
    expect(outLines[4]).not.toContain("projects/");
  });

  test("flags dirty projects and counts them in the summary", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "note.md"), "note\n");

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toBe("1 project: 1 with uncommitted changes, all synced");
    expect(outLines[4]).toContain("1 uncommitted change");
  });

  test("makes a project without an upstream explicit", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await git(["branch", "-D", "-r", "origin/alpha"], agentsPath);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toBe("1 project: all clean, 1 not pushed");
    expect(outLines[4]).toContain("not pushed");
  });

  test("summarizes commits waiting to push", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await git(["commit", "--allow-empty", "-m", "alpha: pending"], agentsPath);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toBe("1 project: all clean, 1 commit to push");
    expect(outLines[4]).toContain("1 commit to push");
    expect(outLines[4]).toContain("pending");
    expect(outLines[4]).not.toContain("alpha: pending");
  });

  test("keeps last commit subjects that do not start with the exact project key", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await git(["commit", "--allow-empty", "-m", "beta: pending"], agentsPath);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[4]).toContain("beta: pending");
  });

  test("shows transient progress without keeping it in final output", async () => {
    await addProjectWorktree(fx, "alpha");

    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    const originalIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    try {
      const { code, outLines } = await captureLogs(() => statusCommand(fx.marrowHome));

      expect(code).toBe(0);
      expect(writes[0]).toBe("checking project status...");
      expect(writes).toContain(`\r${" ".repeat("checking project status...".length)}\r`);
      expect(outLines[0]).toBe("1 project: all clean, all synced");
      expect(outLines).not.toContain("checking project status...");
    } finally {
      process.stdout.write = originalWrite;
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: originalIsTTY });
    }
  });

  test("keeps part of the commit subject visible even when other columns are wide", async () => {
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", { configurable: true, value: 100 });

    try {
      // A long key alone pushes the fixed columns (PROJECT + KEY + STATUS) past the
      // 100-column target, which used to starve LAST COMMIT down to its own header
      // length (11 chars) — not even room for a bare date.
      const longKey = "some-very-long-project-key-used-only-for-width-testing";
      const agentsPath = await addProjectWorktree(fx, longKey, longKey);
      const subject = "a distinctive long commit subject that must not be fully swallowed";
      await git(["commit", "--allow-empty", "-q", "-m", `${longKey}: ${subject}`], agentsPath);

      const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
      const row = outLines.find((l) => l.includes(longKey) && l.includes("commit to push"));
      expect(row).toBeDefined();
      expect(row).toContain(subject.slice(0, 10));
    } finally {
      Object.defineProperty(process.stdout, "columns", { configurable: true, value: originalColumns });
    }
  });

  test("lists multiple projects, one per line", async () => {
    await addProjectWorktree(fx, "alpha");
    await addProjectWorktree(fx, "beta");

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines).toHaveLength(6); // summary + blank + header + divider + 2 projects
    expect(outLines[0]).toBe("2 projects: all clean, all synced");
  });

  test("names vault branches with no worktree here after the summary", async () => {
    await addProjectWorktree(fx, "alpha");
    await addUnattachedBranch(fx, "beta");

    const { code, outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(code).toBe(0);
    expect(outLines[0]).toBe("1 project: all clean, all synced");
    expect(outLines.at(-3)).toBe("");
    expect(outLines.at(-2)).toBe(
      "1 project branch not attached on this machine (normal — each machine can attach a different subset):",
    );
    expect(outLines.at(-1)).toBe("  beta");
  });

  test("distinguishes an empty vault from one with nothing attached here", async () => {
    await addUnattachedBranch(fx, "beta");
    await addUnattachedBranch(fx, "gamma");

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toContain("No projects attached on this machine");
    expect(outLines[1]).toBe(
      "The vault has 2 project branches not attached on this machine (normal — each machine can attach a different subset):",
    );
    expect(outLines[2]).toBe("  beta");
    expect(outLines[3]).toBe("  gamma");
  });

  test("reports a deleted project directory as a missing row instead of crashing", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    await addProjectWorktree(fx, "beta");
    await deleteWorktreeDir(alphaPath);

    const { code, outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(code).toBe(0);
    const row = outLines.find((l) => l.includes("alpha"));
    expect(row).toContain("missing");
    expect(outLines.some((l) => l.includes("beta") && l.includes("clean"))).toBe(true);
    expect(outLines[0]).toBe("2 projects: 1 missing, all synced");
    expect(outLines.at(-2)).toBe("");
    expect(outLines.at(-1)).toBe(
      "1 project missing its worktree directory; run `marrow detach alpha` to clear the registration",
    );
  });

  test("uses a generic detach command plus a name list when multiple worktree directories are missing", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    const betaPath = await addProjectWorktree(fx, "beta");
    await deleteWorktreeDir(alphaPath);
    await deleteWorktreeDir(betaPath);

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines.at(-1)).toBe(
      "2 projects missing their worktree directories; run `marrow detach <project>` to clear the registration: alpha, beta",
    );
  });
});

describe("status parent worktrees", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  async function initRepo(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await git(["init", "-q", "-b", "main"], dir);
    await setTestIdentity(dir);
  }

  async function commitAll(dir: string): Promise<void> {
    await git(["add", "-A"], dir);
    await git(["commit", "-q", "-m", "parent"], dir);
  }

  async function parentSection(): Promise<string[]> {
    const { code, outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(code).toBe(0);
    const start = outLines.indexOf("Parent worktrees:");
    if (start === -1) return [];
    const end = outLines.findIndex((line, i) => i > start && !line.startsWith("  "));
    return outLines.slice(start + 1, end === -1 ? undefined : end);
  }

  test("counts tracked and untracked entries apart, without writing either index", async () => {
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await initRepo(projectDir);
    await Bun.write(path.join(projectDir, ".gitignore"), ".agents/\n");
    for (const name of ["old.txt", "both.txt", "same.txt"]) await Bun.write(path.join(projectDir, name), `${name}\n`);
    await commitAll(projectDir);
    const head = (await git(["rev-parse", "--short", "HEAD"], projectDir)).stdout;
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "current-state.md"), `As of 2026-08-31 (alpha @${head})\n`);
    await commitAll(agentsPath);
    await git(["push", "-q", "origin", "alpha"], agentsPath);

    await git(["mv", "old.txt", "new.txt"], projectDir);
    await Bun.write(path.join(projectDir, "both.txt"), "staged\n");
    await git(["add", "both.txt"], projectDir);
    await Bun.write(path.join(projectDir, "both.txt"), "unstaged\n");
    await mkdir(path.join(projectDir, "scratch"));
    await Bun.write(path.join(projectDir, "scratch", "one"), "1\n");
    await Bun.write(path.join(projectDir, "scratch", "two"), "2\n");
    // Stale stat data is what makes an ordinary `git status` rewrite an index.
    const past = new Date("2020-01-01T00:00:00Z");
    await utimes(path.join(projectDir, "same.txt"), past, past);
    await utimes(path.join(agentsPath, "README.md"), past, past);
    const indexes = [
      path.join(projectDir, ".git", "index"),
      path.resolve(agentsPath, (await git(["rev-parse", "--git-path", "index"], agentsPath)).stdout),
    ];
    const snapshot = () => Promise.all(indexes.map((index) => readFile(index)));
    const before = await snapshot();

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    expect(outLines[0]).toBe("1 project: all clean, all synced");
    expect(outLines[4]).toContain("clean, synced");
    expect(outLines.slice(5)).toEqual(["", "Parent worktrees:", "  alpha: 2 tracked entries, 1 untracked entry"]);
    expect(await snapshot()).toEqual(before);
  });

  test("ignores memory edits and leaves a plain directory unmentioned", async () => {
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await initRepo(projectDir);
    // Not ignored: the memory directory is excluded by the query itself.
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(agentsPath, "note.md"), "memory only\n");
    await addProjectWorktree(fx, "plain");
    await Bun.write(path.join(fx.projectsRoot, "plain", "file"), "x\n");

    expect(await parentSection()).toEqual([]);
  });

  test("measures an unborn repo and names a plain directory beside it", async () => {
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await initRepo(projectDir);
    await Bun.write(path.join(projectDir, "staged"), "s\n");
    await git(["add", "staged"], projectDir);
    await Bun.write(path.join(projectDir, "loose"), "l\n");
    await addProjectWorktree(fx, "alpha");
    await addProjectWorktree(fx, "plain");

    expect(await parentSection()).toEqual([
      "  alpha: 1 tracked entry, 1 untracked entry",
      "  plain: not a Git repository",
    ]);
  });

  test("leaves an enclosing repo's siblings out of a standalone attachment", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    const projectDir = path.dirname(agentsPath);
    await initRepo(fx.projectsRoot);
    await Bun.write(path.join(fx.projectsRoot, "sibling"), "dirty\n");

    expect(await parentSection()).toEqual([]);

    await Bun.write(path.join(projectDir, "mine"), "m\n");
    expect(await parentSection()).toEqual(["  alpha: 1 untracked entry"]);

    await commitAll(projectDir);
    await Bun.write(path.join(fx.projectsRoot, "sibling"), "changed\n");
    expect(await parentSection()).toEqual([]);
  });

  test("reports a failed query and a missing parent as unknown", async () => {
    await addProjectWorktree(fx, "alpha");
    await addProjectWorktree(fx, "beta");
    await Bun.write(path.join(fx.projectsRoot, "alpha", ".git"), "gitdir: /nonexistent/marrow-test\n");
    await rename(path.join(fx.projectsRoot, "beta"), path.join(fx.projectsRoot, "moved"));

    const lines = await parentSection();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith("  alpha: unknown (git status failed: fatal: not a git repository");
    expect(lines[1]).toBe("  beta: unknown (parent directory missing)");
  });

  test("does not read an unreadable directory as clean", async () => {
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await initRepo(projectDir);
    await addProjectWorktree(fx, "alpha");
    const locked = path.join(projectDir, "locked");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      expect((await parentSection())[0]).toContain("alpha: unknown (git status failed: warning: could not open directory");
      // Listed entries do not make a partial result a measurement.
      await Bun.write(path.join(projectDir, "loose"), "l\n");
      expect((await parentSection())[0]).toContain("alpha: unknown (git status failed: warning: could not open directory");
    } finally {
      await chmod(locked, 0o755);
    }
  });

  test("ignores inherited repository and pathspec variables", async () => {
    const projectDir = path.join(fx.projectsRoot, "alpha");
    const otherDir = path.join(fx.projectsRoot, "other");
    await initRepo(projectDir);
    await initRepo(otherDir);
    await Bun.write(path.join(projectDir, "loose"), "l\n");
    const inherited = {
      GIT_DIR: path.join(otherDir, ".git"),
      GIT_WORK_TREE: otherDir,
      GIT_INDEX_FILE: path.join(otherDir, ".git", "index"),
      GIT_LITERAL_PATHSPECS: "1",
    };
    const saved = Object.keys(inherited).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, inherited);
    try {
      expect(await parentChanges(projectDir)).toEqual({ kind: "measured", tracked: 0, untracked: 1 });
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("does not read a directory ignored by an enclosing repo as clean", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await Bun.write(path.join(path.dirname(agentsPath), "mine"), "m\n");
    await initRepo(fx.projectsRoot);
    await Bun.write(path.join(fx.projectsRoot, ".gitignore"), "alpha/\n");

    expect(await parentChanges(path.dirname(agentsPath))).toEqual({ kind: "ignored" });
    expect(await parentSection()).toEqual([]);

    await addProjectWorktree(fx, "beta");
    await Bun.write(path.join(fx.projectsRoot, "beta", "loose"), "l\n");
    expect(await parentSection()).toEqual([
      "  alpha: not tracked by Git (ignored by an enclosing repository)",
      "  beta: 1 untracked entry",
    ]);
  });

  test("classifies a bare-repository container like a plain directory", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    const projectDir = path.dirname(agentsPath);
    await git(["init", "-q", "--bare", ".bare"], projectDir);
    await Bun.write(path.join(projectDir, ".git"), "gitdir: ./.bare\n");

    expect(await parentChanges(projectDir)).toEqual({ kind: "no-repo" });
  });

  test("separates the notes after the section with blank lines", async () => {
    await addProjectWorktree(fx, "alpha");
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await initRepo(projectDir);
    await Bun.write(path.join(projectDir, "loose"), "l\n");
    await deleteWorktreeDir(await addProjectWorktree(fx, "gone"));
    await addUnattachedBranch(fx, "elsewhere");

    const { outLines } = await captureLogs(() => statusCommand(fx.marrowHome));
    const after = outLines.slice(outLines.indexOf("Parent worktrees:"));
    const unattachedAt = after.findIndex((line) => line.includes("not attached on this machine"));
    const missingAt = after.findIndex((line) => line.includes("missing its worktree directory"));
    expect(after[unattachedAt - 1]).toBe("");
    expect(after[missingAt - 1]).toBe("");
  });
});
