import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { attachCommand } from "../src/commands/attach";
import { git, listProjectWorktrees, run, vaultDir } from "../src/git";
import { templateVersion } from "../src/memory-files";
import { agentsBlock } from "../src/project";
import { readLedgerEntry } from "../src/version-ledger";
import { addProjectWorktree, makeFixture, makeProjectRepo, type Fixture } from "./fixtures";
import { captureLogs, listFilesRecursive } from "./helpers";

const branch = (name: string) => name;

describe("attach", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  describe("adopting an existing .agents/", () => {
    test("happy path: adopts an ignored .agents dir, preserving content including dotfiles", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      const agentsPath = path.join(projectDir, ".agents");
      const resolvedProjectDir = await realpath(projectDir);
      const resolvedAgentsPath = path.join(resolvedProjectDir, ".agents");
      const before = await listFilesRecursive(agentsPath);
      expect(before).toContain(".hidden");

      const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect(outLines).toContain("attached alpha to marrow");
      expect(outLines).toContain(`  project:  ${resolvedProjectDir}`);
      expect(outLines).toContain(`  location: ${resolvedAgentsPath}`);
      expect(outLines).toContain(`  key:      ${branch("alpha")}`);
      expect(outLines).toContain(`vault: pushed origin/${branch("alpha")}`);

      expect(existsSync(path.join(agentsPath, ".git"))).toBe(true);
      const after = await listFilesRecursive(agentsPath);
      for (const f of before) expect(after).toContain(f);

      const worktrees = await listProjectWorktrees(vaultDir(fx.marrowHome));
      expect(worktrees.map((w) => w.branch)).toContain(branch("alpha"));

      const readme = await readFile(path.join(agentsPath, "README.md"), "utf8");
      expect(readme).toContain("## Marrow");
      expect(readme).toContain(`branch: \`${branch("alpha")}\``);
      expect(readLedgerEntry(readme, "persistence-block")).toBe(await templateVersion(fx.toolRoot, "persistence-block.md"));

      const rev = await git(["rev-parse", "HEAD"], agentsPath);
      const remoteRev = await git(["rev-parse", `origin/${branch("alpha")}`], agentsPath);
      expect(remoteRev.stdout).toBe(rev.stdout);
    });

    test("backup tarball is created and non-empty", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

      const backupsDir = path.join(fx.marrowHome, "backups");
      const entries = await readdir(backupsDir);
      expect(entries.length).toBe(1);
      expect((await stat(path.join(backupsDir, entries[0]))).size).toBeGreaterThan(0);
    });

    test("backup failure does not append to the parent .gitignore", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "untracked");
      await Bun.write(path.join(fx.marrowHome, "backups"), "not a directory\n");

      const { code } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

      expect(code).toBe(1);
      expect(existsSync(path.join(projectDir, ".gitignore"))).toBe(false);
      expect(existsSync(path.join(projectDir, ".agents", ".git"))).toBe(false);
    });

    test("collision-proof backups: same directory basename, different --id, neither overwrites the other", async () => {
      const orgA = path.join(fx.projectsRoot, "org-a");
      const orgB = path.join(fx.projectsRoot, "org-b");
      await mkdir(orgA, { recursive: true });
      await mkdir(orgB, { recursive: true });
      const projectA = await makeProjectRepo(fx, "widget", "ignored", orgA);
      const projectB = await makeProjectRepo(fx, "widget", "ignored", orgB);
      await Bun.write(path.join(projectA, ".agents", "sentinel.md"), "sentinel-A\n");
      await Bun.write(path.join(projectB, ".agents", "sentinel.md"), "sentinel-B\n");

      const resultA = await captureLogs(() => attachCommand(projectA, { id: "org-a/widget" }, fx.marrowHome, fx.toolRoot));
      const resultB = await captureLogs(() => attachCommand(projectB, { id: "org-b/widget" }, fx.marrowHome, fx.toolRoot));
      expect(resultA.code).toBe(0);
      expect(resultB.code).toBe(0);

      const backupsDir = path.join(fx.marrowHome, "backups");
      const entries = (await readdir(backupsDir)).filter((f) => f.startsWith("widget-"));
      expect(entries.length).toBe(2);
      expect(entries[0]).not.toBe(entries[1]);

      for (const entry of entries) {
        const full = path.join(backupsDir, entry);
        expect((await stat(full)).size).toBeGreaterThan(0);
        const listed = await run("tar", ["-tzf", full], backupsDir);
        expect(listed.code).toBe(0);
        expect(listed.stdout).toContain(".agents/sentinel.md");
      }

      const readSentinel = async (entry: string) => (await run("tar", ["-xzOf", path.join(backupsDir, entry), ".agents/sentinel.md"], backupsDir)).stdout;
      const [sentinelForA, sentinelForB] = await Promise.all(entries.map(readSentinel));
      expect([sentinelForA, sentinelForB].sort()).toEqual(["sentinel-A", "sentinel-B"]);
    });

    test("creates required current-state.md with the parent HEAD when adopting without one", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      await rm(path.join(projectDir, ".agents", "current-state.md"));
      const parentHead = (await git(["rev-parse", "--short", "HEAD"], projectDir)).stdout;

      const { code } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

      expect(code).toBe(0);
      const currentState = await readFile(path.join(projectDir, ".agents", "current-state.md"), "utf8");
      expect(currentState).toContain(`(@${parentHead} + init)`);
    });

    test("reports a local-only attach after the result when the vault has no origin", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      await git(["remote", "remove", "origin"], vaultDir(fx.marrowHome));

      const preview = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );
      expect(preview.code).toBe(0);
      expect(preview.outLines).toContain("vault: any commit would stay local (no origin configured)");

      const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect(outLines).toContain("attached alpha to marrow");
      expect(outLines.join("\n")).toContain("Adopted existing .agents\n  backup:");
      expect(outLines.join("\n")).toContain("  files:  4 before, 4 after");
      expect(outLines.join("\n")).toContain("  size:   89B before,");
      expect(outLines).toContain("vault: not pushed (no origin configured)");
    });

    test("appends .agents/ to parent .gitignore when untracked-not-ignored", async () => {
      const projectDir = await makeProjectRepo(fx, "beta", "untracked");
      const { code } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      const gitignore = await readFile(path.join(projectDir, ".gitignore"), "utf8");
      expect(gitignore).toContain(".agents/");
    });

    test("aborts when .agents is tracked by the parent repo, without touching it", async () => {
      const projectDir = await makeProjectRepo(fx, "tracked-project", "tracked");
      const { code, errLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("tracked");
      expect(existsSync(path.join(projectDir, ".agents", ".git"))).toBe(false);
    });

    test("aborts when a branch of the same name already exists in marrow", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      const otherAgents = path.join(fx.projectsRoot, "alpha-other", ".agents");
      await git(["worktree", "add", "--orphan", "-b", branch("alpha"), otherAgents], vaultDir(fx.marrowHome));
      // An orphan branch has no ref until its first commit ("unborn branch").
      await git(["commit", "--allow-empty", "-q", "-m", "seed"], otherAgents);

      const { code, errLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("already attached");
    });

    test("aborts when .agents is already a worktree", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      const agentsPath = path.join(projectDir, ".agents");
      await rm(agentsPath, { recursive: true, force: true });
      await mkdir(agentsPath, { recursive: true });
      await Bun.write(path.join(agentsPath, ".git"), "gitdir: /somewhere\n");

      const { code, errLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("already a git worktree");
    });

    test("--dry-run does not change the project or worktree registry", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored");
      const agentsPath = path.join(projectDir, ".agents");
      const before = await listFilesRecursive(agentsPath);

      const { code, outLines } = await captureLogs(() => attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect(outLines).toContain("vault: would push to origin/alpha");
      expect((await git(["branch", "--list"], fx.bareOrigin)).stdout).toBe("");

      expect(existsSync(path.join(agentsPath, ".git"))).toBe(false);
      expect(await listFilesRecursive(agentsPath)).toEqual(before);
      expect(await listProjectWorktrees(vaultDir(fx.marrowHome))).toEqual([]);
    });

    test("--dry-run against an untracked project reports the .gitignore step without writing it", async () => {
      const projectDir = await makeProjectRepo(fx, "beta", "untracked");
      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("would append");
      expect(existsSync(path.join(projectDir, ".gitignore"))).toBe(false);
    });

    test("--dry-run previews prepending the parent instruction block without writing it", async () => {
      const projectDir = await makeProjectRepo(fx, "needs-block", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), "Read .agents/README.md first.\n");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );

      const output = outLines.join("\n");
      expect(code).toBe(0);
      expect(output).toContain("Project instructions:");
      expect(output).toContain("AGENTS.md                 would add marrow .agents note");
      expect(output).toContain("AGENTS.md                 1 existing .agents reference found; review for inconsistent guidance");
      expect(await readFile(path.join(projectDir, "AGENTS.md"), "utf8")).toBe("Read .agents/README.md first.\n");
      expect(existsSync(path.join(projectDir, ".agents", ".git"))).toBe(false);
    });

    test("live attach prepends the parent instruction block to AGENTS.md when it is missing", async () => {
      const projectDir = await makeProjectRepo(fx, "prepend-block", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), "Read .agents/README.md first.\n");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );

      const output = outLines.join("\n");
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
      expect(code).toBe(0);
      expect(output).toContain("Project instructions:");
      expect(output).toContain("AGENTS.md                 marrow .agents note added");
      expect(output).toContain("AGENTS.md                 1 existing .agents reference found; review for inconsistent guidance");
      expect(outLines.filter((line) => line === "marrow did not commit these project files.")).toHaveLength(1);
      expect(agents).toStartWith("> [!NOTE]");
      expect(agents).toContain("Read .agents/README.md first.");
      const readme = await readFile(path.join(projectDir, ".agents", "README.md"), "utf8");
      expect(readLedgerEntry(readme, "agents-note")).toBe(await templateVersion(fx.toolRoot, "agents-block.md"));
    });

    test("live attach creates a CLAUDE.md redirect when AGENTS.md exists and CLAUDE.md does not", async () => {
      const projectDir = await makeProjectRepo(fx, "needs-redirect", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), "Read .agents/README.md first.\n");

      const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

      const output = outLines.join("\n");
      expect(code).toBe(0);
      expect(output).toContain("Claude Code compatibility:");
      expect(output).toContain("CLAUDE.md                 redirect to AGENTS.md added");
      expect(outLines.filter((line) => line === "marrow did not commit these project files.")).toHaveLength(1);
      expect(await readFile(path.join(projectDir, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    });

    test("--dry-run previews the CLAUDE.md redirect without writing it", async () => {
      const projectDir = await makeProjectRepo(fx, "needs-redirect-dry", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), "Read .agents/README.md first.\n");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("would add redirect to AGENTS.md");
      expect(existsSync(path.join(projectDir, "CLAUDE.md"))).toBe(false);
    });

    test("--dry-run lists exactly the parent files a live attach creates when neither instruction file exists", async () => {
      const dryDir = await makeProjectRepo(fx, "neither-dry", "ignored");
      const liveDir = await makeProjectRepo(fx, "neither-live", "ignored");
      const parentFiles = async (dir: string) =>
        (await readdir(dir)).filter((f) => f === "AGENTS.md" || f === "CLAUDE.md").sort();
      const branchOf = async (dir: string) => (await git(["rev-parse", "--abbrev-ref", "HEAD"], dir)).stdout;
      const branchBefore = await branchOf(dryDir);
      expect(await parentFiles(dryDir)).toEqual([]);

      const dry = await captureLogs(() => attachCommand(dryDir, { dryRun: true }, fx.marrowHome, fx.toolRoot));
      expect(dry.code).toBe(0);
      const dryOut = dry.outLines.join("\n");
      expect(await parentFiles(dryDir)).toEqual([]);
      expect(await branchOf(dryDir)).toBe(branchBefore);

      const live = await captureLogs(() => attachCommand(liveDir, {}, fx.marrowHome, fx.toolRoot));
      expect(live.code).toBe(0);
      const created = await parentFiles(liveDir);
      expect(created).toEqual(["AGENTS.md", "CLAUDE.md"]);
      const named = ["AGENTS.md", "CLAUDE.md"].filter((f) =>
        dry.outLines.some((line) => line.trimStart().startsWith(f) && line.includes("would")),
      );
      expect(named).toEqual(created);
      expect(dryOut).toContain("would add redirect to AGENTS.md");
    });

    test("--dry-run does not preview a redirect when only CLAUDE.md exists or CLAUDE.md is present", async () => {
      const projectDir = await makeProjectRepo(fx, "only-claude-dry", "ignored");
      await Bun.write(path.join(projectDir, "CLAUDE.md"), "custom instructions\n");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );

      expect(code).toBe(0);
      expect(outLines.join("\n")).not.toContain("redirect");
      expect(existsSync(path.join(projectDir, "AGENTS.md"))).toBe(false);
      expect(await readFile(path.join(projectDir, "CLAUDE.md"), "utf8")).toBe("custom instructions\n");
    });

    test("live attach never modifies an existing CLAUDE.md", async () => {
      const projectDir = await makeProjectRepo(fx, "has-claude", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), "Read .agents/README.md first.\n");
      await Bun.write(path.join(projectDir, "CLAUDE.md"), "custom instructions\n");

      const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

      expect(code).toBe(0);
      expect(outLines.join("\n")).not.toContain("Claude Code compatibility:");
      expect(await readFile(path.join(projectDir, "CLAUDE.md"), "utf8")).toBe("custom instructions\n");
    });

    test("live attach backfills a missing CLAUDE.md redirect for an already-attached project", async () => {
      const projectDir = await makeProjectRepo(fx, "backfill", "ignored");
      const first = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(first.code).toBe(0);
      expect(existsSync(path.join(projectDir, "CLAUDE.md"))).toBe(true);
      await rm(path.join(projectDir, "CLAUDE.md"));

      const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("CLAUDE.md                 redirect to AGENTS.md added");
      expect(existsSync(path.join(projectDir, "CLAUDE.md"))).toBe(true);
    });

    test("live attach disables Codex and Claude Code built-in memory for the parent project", async () => {
      const projectDir = await makeProjectRepo(fx, "disable-memory", "ignored");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("Updated project settings:\n  .codex/config.toml");
      expect(outLines.join("\n")).toContain("Codex memory disabled");
      expect(outLines.join("\n")).toContain("Claude Code auto memory disabled");
      expect(outLines).toContain("marrow did not commit these project files.");
      expect(await readFile(path.join(projectDir, ".codex", "config.toml"), "utf8")).toBe([
        "[features]",
        "memories = false",
        "",
        "[memories]",
        "use_memories = false",
        "generate_memories = false",
        "",
      ].join("\n"));
      expect(JSON.parse(await readFile(path.join(projectDir, ".claude", "settings.json"), "utf8"))).toEqual({
        $schema: "https://json.schemastore.org/claude-code-settings.json",
        autoMemoryEnabled: false,
      });
    });

    test("live attach updates existing agent memory configs without replacing unrelated settings", async () => {
      const projectDir = await makeProjectRepo(fx, "update-memory-config", "ignored");
      await mkdir(path.join(projectDir, ".codex"), { recursive: true });
      await mkdir(path.join(projectDir, ".claude"), { recursive: true });
      await Bun.write(path.join(projectDir, ".codex", "config.toml"), [
        'model = "gpt-5.6"',
        "",
        "[features]",
        "memories = true",
        "",
        "[sandbox]",
        'mode = "workspace-write"',
        "",
      ].join("\n"));
      await Bun.write(path.join(projectDir, ".claude", "settings.json"), JSON.stringify({ model: "claude-sonnet-5" }));

      const { code } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );

      const codex = await readFile(path.join(projectDir, ".codex", "config.toml"), "utf8");
      const claude = JSON.parse(await readFile(path.join(projectDir, ".claude", "settings.json"), "utf8"));
      expect(code).toBe(0);
      expect(codex).toContain('model = "gpt-5.6"');
      expect(codex).toContain("[features]\nmemories = false");
      expect(codex).toContain("[sandbox]");
      expect(codex).toContain("[memories]\nuse_memories = false\ngenerate_memories = false");
      expect(claude.model).toBe("claude-sonnet-5");
      expect(claude.autoMemoryEnabled).toBe(false);
    });

    test("live attach still succeeds when an existing .claude/settings.json is not valid JSON", async () => {
      const projectDir = await makeProjectRepo(fx, "bad-claude-settings", "ignored");
      await mkdir(path.join(projectDir, ".claude"), { recursive: true });
      await Bun.write(path.join(projectDir, ".claude", "settings.json"), "{ not valid json,, }");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain(".claude/settings.json     could not update:");
      expect(outLines.join("\n")).toContain("Codex memory disabled");
      expect(await readFile(path.join(projectDir, ".claude", "settings.json"), "utf8")).toBe("{ not valid json,, }");
    });

    test("keeps Codex memory settings inside the intended TOML tables", async () => {
      const projectDir = await makeProjectRepo(fx, "complex-toml-config", "ignored");
      await mkdir(path.join(projectDir, ".codex"), { recursive: true });
      await Bun.write(path.join(projectDir, ".codex", "config.toml"), [
        "[features]",
        "enabled = true",
        "",
        "[[profile]]",
        'name = "work"',
        "",
        '[mcp_servers."foo/bar"]',
        'command = "server"',
        "",
      ].join("\n"));

      const { code } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );

      const codex = await readFile(path.join(projectDir, ".codex", "config.toml"), "utf8");
      expect(code).toBe(0);
      expect(codex).toContain("[features]\nenabled = true\nmemories = false\n\n[[profile]]");
      expect(codex).toContain('[[profile]]\nname = "work"\n\n[mcp_servers."foo/bar"]');
      expect(codex).toContain('[mcp_servers."foo/bar"]\ncommand = "server"');
      expect(codex).toContain("[memories]\nuse_memories = false\ngenerate_memories = false");
    });

    test("does not update parent instruction files when either one has the canonical block", async () => {
      const projectDir = await makeProjectRepo(fx, "has-block", "ignored");
      const block = await agentsBlock(fx.toolRoot, "project");
      await Bun.write(path.join(projectDir, "CLAUDE.md"), `Project notes.\n\n${block}`);

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );

      expect(code).toBe(0);
      expect(outLines.join("\n")).not.toContain("project instructions");
    });

    test("updates a stale parent instruction block even when another file is current", async () => {
      const projectDir = await makeProjectRepo(fx, "mixed-note-blocks", "ignored");
      const block = await agentsBlock(fx.toolRoot, "project");
      const agentsContent = `${block.trim()}\n\n# Existing Guidance\n`;
      await Bun.write(path.join(projectDir, "AGENTS.md"), agentsContent);
      await Bun.write(path.join(projectDir, "CLAUDE.md"), [
        "> [!Note]",
        "> **Agent memory:** Read [`.agents/README.md`](.agents/README.md) before work.",
        "> Keep `.agents/` current.",
        "> <p align=\"right\">v10.20.30.40</p>",
        "",
        "# Claude Guidance",
        "",
      ].join("\n"));

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );

      const output = outLines.join("\n");
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
      const claude = await readFile(path.join(projectDir, "CLAUDE.md"), "utf8");
      expect(code).toBe(0);
      expect(output).toContain("Project instructions:");
      expect(outLines.some((line) => line.includes("CLAUDE.md") && line.includes("marrow .agents note updated"))).toBe(
        true,
      );
      expect(agents).toBe(agentsContent);
      expect(claude).toContain(block.trim());
      expect(claude).not.toContain("v10.20.30.40");
      expect(claude).toContain("# Claude Guidance");
      const readme = await readFile(path.join(projectDir, ".agents", "README.md"), "utf8");
      expect(readLedgerEntry(readme, "agents-note")).toBe(await templateVersion(fx.toolRoot, "agents-block.md"));
    });

    test("dry-run treats non-canonical .agents prose as missing", async () => {
      const projectDir = await makeProjectRepo(fx, "noncanonical-block", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), "Read .agents/README.md, then continue.\n");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("Project instructions:");
      expect(outLines.join("\n")).toContain("AGENTS.md                 1 existing .agents reference found; review for inconsistent guidance");
    });

    test("previews updating a versioned old note block", async () => {
      const projectDir = await makeProjectRepo(fx, "old-note-block", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), [
        "> [!Note]",
        "> **Agent memory:** Read [`.agents/README.md`](.agents/README.md) before work.",
        "> Keep `.agents/` current.",
        "> <p align=\"right\">v10.20.30.40</p>",
        "",
        "# Existing Guidance",
        "",
      ].join("\n"));
      const before = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
      );
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("Project instructions:");
      expect(outLines.join("\n")).toContain(`would update marrow .agents note (v10.20.30.40 -> v${await templateVersion(fx.toolRoot, "agents-block.md")})`);
      expect(outLines.join("\n")).not.toContain("existing .agents reference");
      expect(agents).toBe(before);
    });

    test("live attach replaces a stale versioned note in place, keeping the rest of the file", async () => {
      const projectDir = await makeProjectRepo(fx, "old-note-block", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), [
        "> [!Note]",
        "> **Agent memory:** Read [`.agents/README.md`](.agents/README.md) before work.",
        "> Keep `.agents/` current.",
        "> <p align=\"right\">v10.20.30.40</p>",
        "",
        "# Existing Guidance",
        "",
        "Read `.agents/custom-plan.md` before changing the custom flow.",
        "",
      ].join("\n"));

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
      const currentVersion = await templateVersion(fx.toolRoot, "agents-block.md");

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("Project instructions:");
      expect(outLines.join("\n")).toContain(`marrow .agents note updated (v10.20.30.40 -> v${currentVersion})`);
      expect(outLines.join("\n")).toContain("AGENTS.md                 1 existing .agents reference found; review for inconsistent guidance");
      expect(outLines).toContain("marrow did not commit these project files.");
      expect(agents).toContain((await agentsBlock(fx.toolRoot, "project")).trim());
      expect(agents).not.toContain("v10.20.30.40");
      expect(agents).not.toContain("<p align=");
      expect(agents).toContain("# Existing Guidance");
      expect(agents).toContain("`.agents/custom-plan.md`");
      const readme = await readFile(path.join(projectDir, ".agents", "README.md"), "utf8");
      expect(readLedgerEntry(readme, "agents-note")).toBe(currentVersion);
    });

    test("updates a note whose wording is byte-identical except for a removed trailing tag", async () => {
      // The real-world v3 -> v4 migration: the template body text didn't change at all,
      // only the trailing `<p align="right">vN</p>` tag was dropped. That makes the new,
      // shorter template text a literal prefix of the old note — a regression guard for
      // a real bug where `agentsBlockStatus` used `file.content.includes(block)` (a
      // whole-file substring search) instead of comparing the extracted note span
      // exactly, so every not-yet-migrated real project was wrongly reported "current".
      const projectDir = await makeProjectRepo(fx, "prefix-note-block", "ignored");
      const block = await agentsBlock(fx.toolRoot, "project");
      const oldNote = `${block.trim()}\n>\n> <p align="right">v3</p>`;
      await Bun.write(path.join(projectDir, "AGENTS.md"), `${oldNote}\n\n# Existing Guidance\n`);

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
      const currentVersion = await templateVersion(fx.toolRoot, "agents-block.md");

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain(`marrow .agents note updated (v3 -> v${currentVersion})`);
      expect(agents).toContain(block.trim());
      expect(agents).not.toContain("v3</p>");
      expect(agents).not.toContain("<p align=");
      expect(agents).toContain("# Existing Guidance");
      const readme = await readFile(path.join(projectDir, ".agents", "README.md"), "utf8");
      expect(readLedgerEntry(readme, "agents-note")).toBe(currentVersion);
    });

    test("upgrades a real historical v1 note to the current version", async () => {
      const projectDir = await makeProjectRepo(fx, "historical-v1", "ignored");
      await Bun.write(path.join(projectDir, "AGENTS.md"), [
        "> [!NOTE]",
        "> **Agent memory:** Read [`.agents/README.md`](.agents/README.md) before non-trivial",
        "> work. It indexes private working notes. Update `.agents/` as plans, findings, and",
        "> decisions change.",
        "> <p align=\"right\">v1</p>",
        "",
        "# Existing Guidance",
        "",
      ].join("\n"));

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
      const currentVersion = await templateVersion(fx.toolRoot, "agents-block.md");

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain(`marrow .agents note updated (v1 -> v${currentVersion})`);
      expect(outLines.join("\n")).not.toContain("existing .agents reference");
      expect(agents).toContain((await agentsBlock(fx.toolRoot, "project")).trim());
      expect(agents).not.toContain("<p align=");
      expect(agents).toContain("# Existing Guidance");
      const readme = await readFile(path.join(projectDir, ".agents", "README.md"), "utf8");
      expect(readLedgerEntry(readme, "agents-note")).toBe(currentVersion);
    });

    test("does nothing when the note already carries the current version", async () => {
      const projectDir = await makeProjectRepo(fx, "current-note-block", "ignored");
      const block = await agentsBlock(fx.toolRoot, "project");
      const agentsContent = `${block.trim()}\n\n# Existing Guidance\n`;
      await Bun.write(path.join(projectDir, "AGENTS.md"), agentsContent);

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");

      expect(code).toBe(0);
      expect(outLines.join("\n")).not.toContain("project instructions");
      expect(agents).toBe(agentsContent);
    });

    test("repairs a note whose wording drifted from the template, even with no note-version history yet", async () => {
      const projectDir = await makeProjectRepo(fx, "drifted-note-block", "ignored");
      const block = await agentsBlock(fx.toolRoot, "project");
      // One word of wording changed: the shape that let four projects carry one banner
      // and five another while all nine claimed the same version. This project has
      // never been attached before (its `.agents/README.md` ledger carries no
      // `agents-note` entry yet), so the repair is correctly labeled from "unknown" —
      // `test/doctor.test.ts` covers the same-version "not verbatim" label for a
      // project the ledger already has version history for.
      const drifted = block.trim().replace("and keep it current as you go.", "and keep it up to date.");
      expect(drifted).not.toBe(block.trim());
      await Bun.write(path.join(projectDir, "AGENTS.md"), `${drifted}\n\n# Existing Guidance\n`);

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot),
      );
      const agents = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
      const currentVersion = await templateVersion(fx.toolRoot, "agents-block.md");

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain(`marrow .agents note updated (vunknown -> v${currentVersion})`);
      expect(agents).toContain(block.trim());
      expect(agents).toContain("# Existing Guidance");
    });

    test("repairs a formatter-folded note in place instead of prepending a second one", async () => {
      const projectDir = await makeProjectRepo(fx, "folded-note-block", "ignored");
      const block = (await agentsBlock(fx.toolRoot, "project")).trim();
      const folded = block.replace("[!NOTE]\n>\n> ", "[!NOTE] > ");
      expect(folded).not.toBe(block);
      await Bun.write(path.join(projectDir, "AGENTS.md"), `# Guidance\n\n${folded}\n\nMore guidance.\n`);

      const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("marrow .agents note updated");
      expect(outLines.join("\n")).not.toContain("marrow .agents note added");
      expect(await readFile(path.join(projectDir, "AGENTS.md"), "utf8")).toBe(`# Guidance\n\n${block}\n\nMore guidance.\n`);
    });

    test("adopts a project at an explicit path", async () => {
      const projectDir = await makeProjectRepo(fx, "alpha", "ignored", path.join(fx.root, "elsewhere"));
      const { code } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      const worktrees = await listProjectWorktrees(vaultDir(fx.marrowHome));
      expect(worktrees.map((w) => w.branch)).toContain(branch("alpha"));
    });

    test("--id from a subdirectory still lands .agents/ at the repo root, not the subdirectory", async () => {
      const projectDir = await makeProjectRepo(fx, "nested-repo", "ignored", path.join(fx.root, "elsewhere"));
      const nested = path.join(projectDir, "packages", "sub");
      await mkdir(nested, { recursive: true });

      const { code } = await captureLogs(() => attachCommand(nested, { id: "custom/nested-repo" }, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect(existsSync(path.join(projectDir, ".agents", ".git"))).toBe(true);
      expect(existsSync(path.join(nested, ".agents"))).toBe(false);
    });
  });

  describe("creating a fresh .agents/", () => {
    test("creates a fresh .agents worktree seeded from the README template", async () => {
      const projectDir = path.join(fx.root, "elsewhere", "freshproj");
      const { code } = await captureLogs(() => attachCommand(projectDir, { id: "local/freshproj" }, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);

      const agentsPath = path.join(projectDir, ".agents");
      expect(existsSync(path.join(agentsPath, ".git"))).toBe(true);

      const readme = await readFile(path.join(agentsPath, "README.md"), "utf8");
      expect(readme).toContain("freshproj");
      expect(readme).toContain("## Marrow");
      expect(readme).toContain("## Scope");
      expect(readme).not.toContain("## Ownership");
      expect(readme).toContain("remain authoritative for accepted requirements");
      expect(readLedgerEntry(readme, "persistence-block")).toBe(await templateVersion(fx.toolRoot, "persistence-block.md"));

      const currentState = await readFile(path.join(agentsPath, "current-state.md"), "utf8");
      expect(currentState).toContain("# Current state — freshproj");
      expect(currentState).toContain("(@no-HEAD + no commits yet)");
      expect(currentState).toContain("No resumption context has been recorded yet.");

      const agentsMd = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
      expect(agentsMd).toStartWith("> [!NOTE]");
      expect(readLedgerEntry(readme, "agents-note")).toBe(await templateVersion(fx.toolRoot, "agents-block.md"));

      const worktrees = await listProjectWorktrees(vaultDir(fx.marrowHome));
      expect(worktrees.map((w) => w.branch)).toContain("local/freshproj");

      const rev = await git(["rev-parse", "HEAD"], agentsPath);
      const remoteRev = await git(["rev-parse", "origin/local/freshproj"], agentsPath);
      expect(remoteRev.stdout).toBe(rev.stdout);
    });

    test("--dry-run makes no changes when there is nothing to adopt", async () => {
      const projectDir = path.join(fx.root, "elsewhere", "freshproj");
      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true, id: "local/freshproj" }, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(0);
      expect(outLines).toContain("would attach freshproj to marrow");
      expect(outLines).toContain(`  project:  ${projectDir}`);
      expect(outLines).toContain(`  location: ${path.join(projectDir, ".agents")}`);
      expect(outLines).toContain("  key:      local/freshproj");
      expect(outLines).toContain("plan: create new .agents");
      expect(outLines).toContain("vault: would push to origin/local/freshproj");
      expect((await git(["branch", "--list"], fx.bareOrigin)).stdout).toBe("");
      expect(existsSync(path.join(projectDir, ".agents"))).toBe(false);
      expect(await listProjectWorktrees(vaultDir(fx.marrowHome))).toEqual([]);
    });

    test("appends .agents/ to the parent repo's .gitignore when it is not already ignored", async () => {
      const projectDir = path.join(fx.projectsRoot, "freshrepo");
      await mkdir(projectDir, { recursive: true });
      await git(["init", "-q", "-b", "main"], projectDir);

      await git(["remote", "add", "origin", "https://github.com/test/freshrepo.git"], projectDir);
      const { code } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect(await readFile(path.join(projectDir, ".gitignore"), "utf8")).toContain(".agents/");
      expect((await git(["check-ignore", "-q", "--", ".agents"], projectDir)).code).toBe(0);
    });

    test("ignores .agents up front even when the project is not a git repo yet", async () => {
      // Nothing to ignore into today, but a later `git init` here must not pick
      // .agents/ up.
      const projectDir = path.join(fx.root, "elsewhere", "notarepo");
      const { code } = await captureLogs(() => attachCommand(projectDir, { id: "local/notarepo" }, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect(await readFile(path.join(projectDir, ".gitignore"), "utf8")).toContain(".agents/");
    });

    test("--dry-run reports the .gitignore step without writing it", async () => {
      const projectDir = path.join(fx.projectsRoot, "freshdry");
      await mkdir(projectDir, { recursive: true });
      await git(["init", "-q", "-b", "main"], projectDir);

      const { code, outLines } = await captureLogs(() =>
        attachCommand(projectDir, { dryRun: true, id: "local/freshdry" }, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(0);
      expect(outLines.join("\n")).toContain("would append");
      expect(existsSync(path.join(projectDir, ".gitignore"))).toBe(false);
      expect(existsSync(path.join(projectDir, ".codex"))).toBe(false);
      expect(existsSync(path.join(projectDir, ".claude"))).toBe(false);
    });

    test("fails if a branch of that name already exists in marrow", async () => {
      const otherAgents = path.join(fx.projectsRoot, "other", ".agents");
      await git(["worktree", "add", "--orphan", "-b", "local/dupbranch", otherAgents], vaultDir(fx.marrowHome));
      // An orphan branch has no ref until its first commit ("unborn branch").
      await git(["commit", "--allow-empty", "-q", "-m", "seed"], otherAgents);

      const { code, errLines } = await captureLogs(() =>
        attachCommand(path.join(fx.projectsRoot, "dupbranch"), { id: "local/dupbranch" }, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("already attached");
    });

    test("names the missing worktree's directory and points at detach, rather than reporting a false success", async () => {
      const otherAgents = path.join(fx.projectsRoot, "other-missing", ".agents");
      await git(["worktree", "add", "--orphan", "-b", "local/dupbranch-missing", otherAgents], vaultDir(fx.marrowHome));
      await git(["commit", "--allow-empty", "-q", "-m", "seed"], otherAgents);
      await rm(otherAgents, { recursive: true, force: true });

      const { code, errLines } = await captureLogs(() =>
        attachCommand(path.join(fx.projectsRoot, "dupbranch-missing"), { id: "local/dupbranch-missing" }, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("already attached");
      expect(errLines.join("\n")).toContain("marrow detach local/dupbranch-missing");
    });
  });

  test("re-running attach on an unchanged, present worktree succeeds without changing it", async () => {
    const projectDir = await makeProjectRepo(fx, "steady", "ignored");
    const resolvedProjectDir = await realpath(projectDir);
    const first = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(first.code).toBe(0);

    const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines).toContain("steady is already managed by marrow");
    expect(outLines).toContain(`  project:  ${resolvedProjectDir}`);
    expect(outLines).toContain(`  location: ${path.join(resolvedProjectDir, ".agents")}`);
    expect(outLines).toContain("  key:      steady");
    expect(outLines).toContain("Project settings already up to date.");
  });

  test("re-running attach creates a missing current-state.md and pushes it", async () => {
    const projectDir = await makeProjectRepo(fx, "steady", "ignored");
    const first = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(first.code).toBe(0);
    await rm(path.join(projectDir, ".agents", "current-state.md"));
    const parentHead = (await git(["rev-parse", "--short", "HEAD"], projectDir)).stdout;

    const { code, outLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));

    expect(code).toBe(0);
    expect(outLines).toContain("Working memory:");
    expect(outLines).toContain("  .agents/current-state.md created");
    expect(outLines).toContain("vault: pushed origin/steady");
    const currentState = await readFile(path.join(projectDir, ".agents", "current-state.md"), "utf8");
    expect(currentState).toContain(`(@${parentHead} + init)`);
    const rev = await git(["rev-parse", "HEAD"], path.join(projectDir, ".agents"));
    const remoteRev = await git(["rev-parse", "origin/steady"], path.join(projectDir, ".agents"));
    expect(remoteRev.stdout).toBe(rev.stdout);
  });

  test("dry-run re-running attach previews a missing current-state.md repair", async () => {
    const projectDir = await makeProjectRepo(fx, "steady", "ignored");
    const first = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(first.code).toBe(0);
    const statePath = path.join(projectDir, ".agents", "current-state.md");
    await rm(statePath);
    const remoteHead = await git(["rev-parse", "refs/heads/steady"], fx.bareOrigin);
    const localHead = await git(["rev-parse", "HEAD"], path.dirname(statePath));

    const { code, outLines } = await captureLogs(() =>
      attachCommand(projectDir, { dryRun: true }, fx.marrowHome, fx.toolRoot),
    );

    expect(code).toBe(0);
    expect(outLines).toContain("  .agents/current-state.md would be created");
    expect(outLines).toContain("vault: would push to origin/steady");
    expect(existsSync(statePath)).toBe(false);
    expect(await git(["rev-parse", "refs/heads/steady"], fx.bareOrigin)).toEqual(remoteHead);
    expect(await git(["rev-parse", "HEAD"], path.dirname(statePath))).toEqual(localHead);
  });

  test("refuses to report false success when the worktree at the target path is missing", async () => {
    const projectDir = await makeProjectRepo(fx, "vanished", "ignored");
    const first = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(first.code).toBe(0);
    await rm(path.join(projectDir, ".agents"), { recursive: true, force: true });

    const { code, errLines } = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(1);
    expect(errLines.join("\n")).toContain("worktree directory is missing");
    expect(errLines.join("\n")).toContain("marrow detach vanished");
    expect(existsSync(path.join(projectDir, ".agents"))).toBe(false);
  });

  test("attaches an existing branch when there is no local .agents directory", async () => {
    const seededAgents = await addProjectWorktree(fx, "seeded", "local/attach");
    await git(["worktree", "remove", seededAgents], vaultDir(fx.marrowHome));
    const projectDir = path.join(fx.projectsRoot, "attach");
    await mkdir(projectDir, { recursive: true });
    const instructionsPath = path.join(projectDir, "AGENTS.md");
    const remoteHead = await git(["rev-parse", "refs/heads/local/attach"], fx.bareOrigin);
    const preview = () => captureLogs(() =>
      attachCommand(projectDir, { id: "local/attach", dryRun: true }, fx.marrowHome, fx.toolRoot),
    );
    await Bun.write(instructionsPath, await agentsBlock(fx.toolRoot, "attach"));
    const currentNote = await preview();
    expect(currentNote.code).toBe(0);
    expect(currentNote.outLines.some((line) => line.startsWith("vault:"))).toBe(false);
    await rm(instructionsPath);
    const missingNote = await preview();
    expect(missingNote.code).toBe(0);
    expect(missingNote.outLines).toContain(
      "vault: would push to origin/local/attach if recording the note version leaves README.md changes to commit",
    );
    expect(existsSync(instructionsPath)).toBe(false);
    expect(existsSync(path.join(projectDir, ".agents"))).toBe(false);
    expect(await git(["rev-parse", "refs/heads/local/attach"], fx.bareOrigin)).toEqual(remoteHead);

    const { code, outLines } = await captureLogs(() =>
      attachCommand(projectDir, { id: "local/attach" }, fx.marrowHome, fx.toolRoot),
    );

    expect(code).toBe(0);
    expect(outLines).toContain("attached attach to marrow");
    expect(outLines).toContain(`  project:  ${projectDir}`);
    expect(outLines).toContain(`  location: ${path.join(projectDir, ".agents")}`);
    expect(outLines).toContain("  key:      local/attach");
    expect(existsSync(path.join(projectDir, ".agents", ".git"))).toBe(true);
  });

  test("plans conflict precedence without mutating rejected targets", async () => {
    const cases: {
      name: string;
      setup: () => Promise<{ projectDir: string; opts?: Parameters<typeof attachCommand>[1]; unchangedPath: string }>;
      expected: string;
    }[] = [
      {
        name: "wrong worktree at target",
        setup: async () => {
          const projectDir = await makeProjectRepo(fx, "wrong-target", "ignored");
          const agentsPath = path.join(projectDir, ".agents");
          await rm(agentsPath, { recursive: true, force: true });
          await git(["worktree", "add", "--orphan", "-b", "local/other", agentsPath], vaultDir(fx.marrowHome));
          return { projectDir, unchangedPath: agentsPath };
        },
        expected: "is a worktree for 'local/other'",
      },
      {
        name: "same branch attached elsewhere",
        setup: async () => {
          const projectDir = await makeProjectRepo(fx, "attached-elsewhere", "ignored");
          const agentsPath = path.join(projectDir, ".agents");
          const otherAgents = path.join(fx.projectsRoot, "attached-elsewhere-other", ".agents");
          await git(["worktree", "add", "--orphan", "-b", branch("attached-elsewhere"), otherAgents], vaultDir(fx.marrowHome));
          await git(["commit", "--allow-empty", "-q", "-m", "seed"], otherAgents);
          return { projectDir, unchangedPath: agentsPath };
        },
        expected: "already attached",
      },
      {
        name: "local content and existing branch",
        setup: async () => {
          const projectDir = await makeProjectRepo(fx, "branch-and-content", "ignored");
          const agentsPath = path.join(projectDir, ".agents");
          const seededAgents = await addProjectWorktree(fx, "branch-and-content-seed", branch("branch-and-content"));
          await git(["worktree", "remove", seededAgents], vaultDir(fx.marrowHome));
          return { projectDir, unchangedPath: agentsPath };
        },
        expected: "has local content",
      },
    ];

    for (const c of cases) {
      const { projectDir, opts = {}, unchangedPath } = await c.setup();
      const before = await listFilesRecursive(unchangedPath);
      const { code, errLines } = await captureLogs(() => attachCommand(projectDir, opts, fx.marrowHome, fx.toolRoot));

      expect(code, c.name).toBe(1);
      expect(errLines.join("\n"), c.name).toContain(c.expected);
      expect(await listFilesRecursive(unchangedPath), c.name).toEqual(before);
    }
  });
});
