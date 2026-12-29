import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { attachCommand } from "../src/commands/attach";
import { doctorCommand } from "../src/commands/doctor";
import { git, vaultDir } from "../src/git";
import { templateVersion } from "../src/memory-files";
import { upsertLedgerEntry } from "../src/version-ledger";
import {
  addProjectWorktree,
  addUnattachedBranch,
  deleteWorktreeDir,
  installGhStub,
  installMarrowOnPath,
  makeFixture,
  makeProjectRepo,
  setTestIdentity,
  type Fixture,
} from "./fixtures";
import { captureLogs } from "./helpers";
import { seedThread } from "./thread-seed";

describe("doctor", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  test("passes for a properly adopted project (ignored parent, pushed)", async () => {
    const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
    const { code: adoptCode } = await captureLogs(() =>
      attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
    );
    expect(adoptCode).toBe(0);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(outLines.some((l) => l.startsWith("FAIL"))).toBe(false);
    expect(outLines).toContain("OK    marrow .agents note current for 1 project parent");
    expect(outLines).toContain("OK    CLAUDE.md redirect present for 1 project parent");
    expect(outLines).toContain("OK    current-state.md stamps well formed for 1 project worktree");
    expect(code).toBe(0);
  });

  test("prints only the summary line by default for a clean vault", async () => {
    const restoreGh = await installGhStub(fx);
    const restoreMarrow = await installMarrowOnPath(fx);
    try {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      const { code: adoptCode } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );
      expect(adoptCode).toBe(0);

      const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
      expect(outLines).toEqual(["doctor: OK"]);
      expect(code).toBe(0);
    } finally {
      restoreGh();
      restoreMarrow();
    }
  });

  test("warns when required current-state.md is missing", async () => {
    await addProjectWorktree(fx, "alpha");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));

    expect(code).toBe(0);
    const line = outLines.find((item) => item.includes("missing required .agents/current-state.md"));
    expect(line).toStartWith("WARN");
    expect(line).toContain("alpha: missing required .agents/current-state.md");
    expect(line).not.toContain(" at ");
    expect(line).toContain("marrow sync alpha");
  });

  test("warns when the current-state.md stamp is malformed", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await writeFile(path.join(agentsPath, "current-state.md"), "# Current state\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));

    expect(code).toBe(0);
    const line = outLines.find((item) => item.includes("malformed As of stamp"));
    expect(line).toStartWith("WARN");
    expect(line).toContain("alpha: malformed As of stamp in .agents/current-state.md");
    expect(line).toContain("marrow sync alpha");
  });

  test("warns when a project's AGENTS.md has no marrow .agents note", async () => {
    const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
    const { code: adoptCode } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(adoptCode).toBe(0);
    await writeFile(path.join(projectDir, "AGENTS.md"), "# alpha\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    const line = outLines.find((l) => l.includes("no marrow .agents note"));
    expect(line).toBeDefined();
    expect(line).toStartWith("WARN");
    expect(line).toContain("alpha");
    expect(line).not.toContain(" at ");
    expect(line).toContain("marrow refresh ");
  });

  test("warns when a project's AGENTS.md has no CLAUDE.md redirect", async () => {
    await addProjectWorktree(fx, "alpha");
    const projectDir = path.join(fx.projectsRoot, "alpha");
    await writeFile(path.join(projectDir, "AGENTS.md"), "# alpha\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    const line = outLines.find((l) => l.includes("no CLAUDE.md redirect"));
    expect(line).toBeDefined();
    expect(line).toStartWith("WARN");
    expect(line).toContain("alpha");
    expect(line).toContain("marrow refresh ");
  });

  test("does not warn about a CLAUDE.md redirect when AGENTS.md doesn't exist", async () => {
    await addProjectWorktree(fx, "alpha");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.includes("no CLAUDE.md redirect"))).toBe(false);
    expect(outLines).toContain("OK    CLAUDE.md redirect present for 1 project parent");
  });

  test("warns when a project's marrow .agents note is stale", async () => {
    const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
    const { code: adoptCode } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(adoptCode).toBe(0);

    // Staleness is content-based now, not tag-based: drift the note's wording so it no
    // longer matches the template, and separately backdate the ledger's own record of
    // which version was last written — simulating a project refreshed under an older
    // marrow release whose note has since been hand-edited out of sync with the ledger.
    const agentsMdPath = path.join(projectDir, "AGENTS.md");
    const drifted = (await readFile(agentsMdPath, "utf8")).replace("and keep it current as you go.", "and keep it up to date.");
    await writeFile(agentsMdPath, drifted);
    const readmePath = path.join(projectDir, ".agents", "README.md");
    await writeFile(readmePath, upsertLedgerEntry(await readFile(readmePath, "utf8"), "agents-note", "0"));

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    const line = outLines.find((l) => l.includes("stale marrow .agents note"));
    expect(line).toBeDefined();
    expect(line).toStartWith("WARN");
    expect(line).toContain(`v0 -> v${await templateVersion(fx.toolRoot, "agents-block.md")}`);
    expect(line).not.toContain(" at ");
    expect(line).toContain("marrow refresh ");
  });

  test("warns with 'not verbatim' when a project's note wording drifted at the current version", async () => {
    const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
    const { code: adoptCode } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(adoptCode).toBe(0);
    const agentsMdPath = path.join(projectDir, "AGENTS.md");
    const original = await readFile(agentsMdPath, "utf8");
    const drifted = original.replace("and keep it current as you go.", "and keep it up to date.");
    expect(drifted).not.toBe(original);
    await writeFile(agentsMdPath, drifted);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    const line = outLines.find((l) => l.includes("stale marrow .agents note"));
    expect(line).toBeDefined();
    // The ledger already records the current version (attach just wrote the note fresh),
    // so this is a same-version wording drift, not a version bump.
    const currentVersion = await templateVersion(fx.toolRoot, "agents-block.md");
    expect(line).toContain(`v${currentVersion}, not verbatim`);
    expect(line).not.toContain(`v${currentVersion} -> v${currentVersion}`);
  });

  test("reports a formatter-folded note as stale, not missing", async () => {
    const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    const agentsMdPath = path.join(projectDir, "AGENTS.md");
    const original = await readFile(agentsMdPath, "utf8");
    const folded = original.replace("[!NOTE]\n>\n> ", "[!NOTE] > ");
    expect(folded).not.toBe(original);
    await writeFile(agentsMdPath, `> [!NOTE]\n> Unrelated.\n\n${folded}`);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines.find((l) => l.includes("stale marrow .agents note"))).toStartWith("WARN");
    expect(outLines.join("\n")).not.toContain("no marrow .agents note");
  });

  test("warns once about a duplicate managed note, exits 0, and drops the project from the current-note count", async () => {
    const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    const agentsMdPath = path.join(projectDir, "AGENTS.md");
    const original = await readFile(agentsMdPath, "utf8");
    const folded = original.replace("[!NOTE]\n>\n> ", "[!NOTE] > ");
    await writeFile(agentsMdPath, `${original}\nMiddle.\n\n${folded}`);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.filter((l) => l.includes("has 2 marrow .agents notes"))).toHaveLength(1);
    expect(outLines.join("\n")).not.toContain("marrow .agents note current");
  });

  test("warns when a project's working-memory block is stale, and not for a current one", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    const beta = await makeProjectRepo(fx, "beta", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await captureLogs(() => attachCommand(beta, {}, fx.marrowHome, fx.toolRoot));
    const readmePath = path.join(alpha, ".agents", "README.md");
    await writeFile(readmePath, (await readFile(readmePath, "utf8")).replace("Convention: `marrow convention`.", "Convention: unrecognized."));

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    const line = outLines.find((l) => l.includes("stale marrow working-memory block"));
    expect(line).toBeDefined();
    expect(line).toStartWith("WARN");
    expect(line).toContain("alpha:");
    expect(line).toContain("marrow refresh ");
    expect(outLines.some((l) => l.includes("beta") && l.includes("working-memory block"))).toBe(false);
  });

  test("warns about a root-level plan file, naming the count and remediation", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await writeFile(path.join(agentsPath, "rogue-plan.md"), "# Rogue\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    const line = outLines.find((l) => l.includes("plan file"));
    expect(line).toBeDefined();
    expect(line).toStartWith("WARN");
    expect(line).toBe("WARN  alpha: 1 plan file at .agents root, not plans/; move them into plans/");
  });

  test("does not warn when plan files live under plans/, and aggregates an OK line", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await mkdir(path.join(agentsPath, "plans"), { recursive: true });
    await writeFile(path.join(agentsPath, "plans", "real-plan.md"), "# Real\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.startsWith("WARN") && l.includes("plan file"))).toBe(false);
    expect(outLines).toContain("OK    no misplaced plan files for 1 project worktree");
  });

  // A bare-named root file can't be told apart from a legitimate root file without
  // reading content, which marrow does not do (`src/layout.ts`'s `misplacedPlanFiles`
  // comment). Pins the under-detection as deliberate, not a bug for a later reader to fix.
  test("does not warn about a bare-named root file with no -plan.md suffix", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await writeFile(path.join(agentsPath, "strategic-backlog.md"), "# Strategic backlog\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.startsWith("WARN") && l.includes("plan file"))).toBe(false);
    expect(outLines).toContain("OK    no misplaced plan files for 1 project worktree");
  });

  test("warns about an unrecognized root file, naming the count and remediation", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await writeFile(path.join(agentsPath, "notes.md"), "# Notes\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    const line = outLines.find((l) => l.includes("unrecognized file"));
    expect(line).toBeDefined();
    expect(line).toStartWith("WARN");
    expect(line).toBe(
      "WARN  alpha: 1 unrecognized file at .agents root (notes.md); recast into plans/, research/, or analysis/, canonize it, or delete it",
    );
  });

  test("does not warn when only the four recognized root files are present", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await writeFile(path.join(agentsPath, "current-state.md"), "# Current state\n");
    await writeFile(path.join(agentsPath, "deferred-items.md"), "# Deferred items\n");
    await writeFile(path.join(agentsPath, "agent-notes.md"), "# Agent notes\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.startsWith("WARN") && l.includes("unrecognized file"))).toBe(false);
    expect(outLines).toContain("OK    no unrecognized root files for 1 project worktree");
  });

  // `.agents/.git` is a real file at every worktree root (the worktree's gitdir pointer,
  // not a symlink) — regression guard against the false positive `layout.ts` was written
  // to avoid.
  test("never flags .agents/.git as an unrecognized root file", async () => {
    await addProjectWorktree(fx, "alpha");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.includes("unrecognized file") && l.includes(".git"))).toBe(false);
    expect(outLines).toContain("OK    no unrecognized root files for 1 project worktree");
  });

  test("a root *-plan.md file triggers only the plan-file WARN, not also the unrecognized-file WARN", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await writeFile(path.join(agentsPath, "rogue-plan.md"), "# Rogue\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.includes("plan file"))).toBe(true);
    expect(outLines.some((l) => l.includes("unrecognized file"))).toBe(false);
    expect(outLines).toContain("OK    no unrecognized root files for 1 project worktree");
  });

  test("does not warn about .md files inside plans/, research/, or analysis/", async () => {
    const agentsPath = await addProjectWorktree(fx, "alpha");
    await mkdir(path.join(agentsPath, "plans"), { recursive: true });
    await mkdir(path.join(agentsPath, "research"), { recursive: true });
    await mkdir(path.join(agentsPath, "analysis"), { recursive: true });
    await writeFile(path.join(agentsPath, "plans", "some-work.md"), "# Some work\n");
    await writeFile(path.join(agentsPath, "research", "some-question.md"), "# Some question\n");
    await writeFile(path.join(agentsPath, "analysis", "some-judgment.md"), "# Some judgment\n");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.startsWith("WARN") && l.includes("unrecognized file"))).toBe(false);
    expect(outLines).toContain("OK    no unrecognized root files for 1 project worktree");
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
      const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));

      expect(code).toBe(0);
      expect(writes[0]).toBe("checking vault and project worktree health...");
      expect(writes).toContain(`\r${" ".repeat("checking vault and project worktree health...".length)}\r`);
      expect(outLines[0]).toStartWith("OK    ");
      expect(outLines).not.toContain("checking vault and project worktree health...");
      expect(outLines.at(-1)).toStartWith("doctor:");
    } finally {
      process.stdout.write = originalWrite;
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: originalIsTTY });
    }
  });

  test("summarizes healthy per-project checks", async () => {
    await addProjectWorktree(fx, "alpha");
    await addProjectWorktree(fx, "beta");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));

    expect(code).toBe(0);
    expect(outLines).toContain("OK    2 project worktrees named .agents");
    expect(outLines).toContain("OK    .agents ignored for 2 project parents");
    expect(outLines).toContain("OK    push state within threshold for 2 project branches");
    expect(outLines.some((l) => l.includes("branch 'alpha' worktree at"))).toBe(false);
  });

  test("fails when a worktree is not named .agents", async () => {
    const wrongPath = path.join(fx.projectsRoot, "wrongdir", "memory");
    await git(["worktree", "add", "--orphan", "-b", "misplaced", wrongPath], vaultDir(fx.marrowHome));
    await git(["commit", "--allow-empty", "-q", "-m", "seed"], wrongPath);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(1);
    expect(outLines.some((l) => l.startsWith("FAIL") && l.includes("not named .agents"))).toBe(true);
  });

  test("does not fail a project whose parent directory is not a git repo", async () => {
    const projectDir = path.join(fx.root, "elsewhere", "plaindir");
    const { code: addCode } = await captureLogs(() =>
      attachCommand(projectDir, { id: "local/plaindir" }, fx.marrowHome, fx.toolRoot),
    );
    expect(addCode).toBe(0);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(outLines.some((l) => l.startsWith("FAIL"))).toBe(false);
    expect(code).toBe(0);
  });

  test("does not fail a bare-container parent, which has no work tree", async () => {
    const projectDir = path.join(fx.projectsRoot, "container");
    await mkdir(projectDir, { recursive: true });
    await git(["init", "-q", "--bare", "-b", "main", ".bare"], projectDir);
    await writeFile(path.join(projectDir, ".git"), "gitdir: ./.bare\n");
    const { code: addCode } = await captureLogs(() =>
      attachCommand(projectDir, { id: "local/container" }, fx.marrowHome, fx.toolRoot),
    );
    expect(addCode).toBe(0);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(outLines.some((l) => l.startsWith("FAIL"))).toBe(false);
    expect(code).toBe(0);
  });

  test("fails when a project's parent repo does not ignore .agents", async () => {
    const projectDir = path.join(fx.projectsRoot, "leaky");
    await mkdir(projectDir, { recursive: true });
    await git(["init", "-q", "-b", "main"], projectDir);
    await setTestIdentity(projectDir);
    await Bun.write(path.join(projectDir, "package.json"), "{}\n");
    await git(["add", "package.json"], projectDir);
    await git(["commit", "-q", "-m", "init"], projectDir);

    const agentsPath = path.join(projectDir, ".agents");
    await git(["worktree", "add", "--orphan", "-b", "leaky", agentsPath], vaultDir(fx.marrowHome));
    await git(["commit", "--allow-empty", "-q", "-m", "seed"], agentsPath);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(1);
    expect(outLines.some((l) => l.startsWith("FAIL") && l.includes("does not ignore"))).toBe(true);
  });

  test("judges a parent's ignore rules under an inherited GIT_DIR", async () => {
    const projectDir = path.join(fx.projectsRoot, "leaky");
    await mkdir(projectDir, { recursive: true });
    await git(["init", "-q", "-b", "main"], projectDir);
    const agentsPath = path.join(projectDir, ".agents");
    await git(["worktree", "add", "--orphan", "-b", "leaky", agentsPath], vaultDir(fx.marrowHome));
    await setTestIdentity(agentsPath);
    await git(["commit", "--allow-empty", "-q", "-m", "seed"], agentsPath);

    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = vaultDir(fx.marrowHome);
    try {
      const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
      expect(outLines.some((l) => l.startsWith("FAIL") && l.includes("does not ignore"))).toBe(true);
      expect(code).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  test("passes origin reachability for a configured origin nothing has been pushed to yet", async () => {
    // fx's vault.git origin (fx.bareOrigin) is a real, reachable bare repo that
    // makeFixture never pushes to — exactly a freshly created GitHub repo before
    // the first `marrow publish`. `git ls-remote --exit-code` used to treat its
    // zero refs as "unreachable"; plain `ls-remote` correctly reports it as fine.
    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.startsWith("FAIL"))).toBe(false);
    expect(outLines).toContain("OK    origin is reachable");
  });

  test("warns once per prefix that two threads share, without failing", async () => {
    const agents = await addProjectWorktree(fx, "alpha");
    await seedThread(agents, "kt237-fleet-compaction");
    await seedThread(agents, "kt237-vault-layout");
    await seedThread(agents, "kt238-other");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    const shared = outLines.filter((l) => l.includes("share the prefix"));

    expect(code).toBe(0);
    expect(shared).toEqual([
      "WARN  alpha: threads kt237-fleet-compaction, kt237-vault-layout share the prefix kt237; refer to them by full id",
    ]);
  });

  test("warns when there is no origin remote", async () => {
    await addProjectWorktree(fx, "alpha");
    await git(["remote", "remove", "origin"], vaultDir(fx.marrowHome));

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.startsWith("WARN") && l.includes("no 'origin' remote"))).toBe(true);
  });

  test("aggregates missing origin refs with a remediation", async () => {
    const alphaAgents = await addProjectWorktree(fx, "alpha");
    const betaAgents = await addProjectWorktree(fx, "beta");
    await git(["push", "-q", "origin", "HEAD:refs/heads/landing"], alphaAgents);
    await git(["push", "-q", "origin", ":alpha"], alphaAgents);
    await git(["push", "-q", "origin", ":beta"], betaAgents);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    const warnings = outLines.filter((l) => l.startsWith("WARN") && l.includes("missing origin refs"));

    expect(code).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("2 branches missing origin refs");
    expect(warnings[0]).toContain("run `marrow sync`");
    expect(warnings[0]).toContain("alpha");
    expect(warnings[0]).toContain("beta");
    expect(outLines.some((l) => l.includes("no upstream"))).toBe(false);
  });

  test("aggregates stale backup tarballs into one warning line", async () => {
    const backupsDir = path.join(fx.marrowHome, "backups");
    await mkdir(backupsDir, { recursive: true });
    const old = (Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000;
    for (const name of ["old-project-2020-01-01.tar.gz", "another-project-2020-01-02.tar.gz"]) {
      const tarballPath = path.join(backupsDir, name);
      await Bun.write(tarballPath, "fake");
      await utimes(tarballPath, old, old);
    }
    const strayPath = path.join(backupsDir, ".DS_Store");
    await Bun.write(strayPath, "fake");
    await utimes(strayPath, old, old);
    // A recent one must not count toward the aggregate.
    await Bun.write(path.join(backupsDir, "fresh-project-today.tar.gz"), "fake");

    const { outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    const warnings = outLines.filter((l) => l.startsWith("WARN") && l.includes("older than 30 days"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("2 backups older than 30 days");
    expect(warnings[0]).toContain(backupsDir);
    expect(warnings[0]).toContain("delete: another-project-2020-01-02.tar.gz, old-project-2020-01-01.tar.gz");
    expect(warnings[0]).not.toContain("fresh-project-today.tar.gz");
  });

  test("reports unattached vault branches as OK, not as a warning", async () => {
    await addProjectWorktree(fx, "alpha");
    await addUnattachedBranch(fx, "beta");

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    const line = outLines.find((l) => l.includes("not attached on this machine"));
    expect(line).toBeDefined();
    // Attaching a subset is a deliberate choice, not drift: it is reported,
    // but must never produce a WARN/FAIL line or affect the exit code.
    expect(line).toStartWith("OK");
    expect(line).toContain("1 project branch");
    expect(line).toContain("beta");
    expect(outLines.some((l) => /^(WARN|FAIL)/.test(l) && l.includes("not attached"))).toBe(false);
    expect(code).toBe(0);
  });

  test("warns about a registered worktree whose directory is missing, without crashing on the rest", async () => {
    const alphaPath = await addProjectWorktree(fx, "alpha");
    await addProjectWorktree(fx, "beta");
    await deleteWorktreeDir(alphaPath);

    const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    expect(code).toBe(0);
    expect(outLines.some((l) => l.startsWith("FAIL"))).toBe(false);
    const line = outLines.find((l) => l.includes("registered worktree missing"));
    expect(line).toBeDefined();
    expect(line).toStartWith("WARN");
    expect(line).toContain("marrow detach alpha");
    expect(outLines).toContain("OK    .agents ignored for 1 project parent");
  });

  test("reports git worktree --orphan support before vault findings", async () => {
    await addProjectWorktree(fx, "alpha");

    const { outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
    const line = outLines.find((l) => l.includes("worktree add --orphan"));
    expect(line).toBeDefined();
    expect(line).toStartWith("OK");
    // It gates `attach` and `publish` entirely, so it must precede vault checks.
    expect(outLines.indexOf(line!)).toBe(0);
  });
});
