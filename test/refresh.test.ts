import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { attachCommand } from "../src/commands/attach";
import { refreshCommand } from "../src/commands/refresh";
import { syncCommand } from "../src/commands/sync";
import { git, vaultDir } from "../src/git";
import { agentsBlock, agentsBlockStatus } from "../src/project";
import { deleteWorktreeDir, makeFixture, makeProjectRepo, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs, listFilesRecursive } from "./helpers";
import { seedThread } from "./thread-seed";

async function noteStatus(toolRoot: string, projectDir: string, project: string) {
  return (await agentsBlockStatus(toolRoot, projectDir, path.join(projectDir, ".agents"), project)).kind;
}

// Drifts a freshly-attached project's note wording, the same content-based staleness
// shape `test/doctor.test.ts`'s staleness tests use now that there's no version tag to
// corrupt, so `refresh` has something to repair. The note stays structurally
// recognizable (still opens with `> [!NOTE]` and links `.agents/README.md`) but no
// longer matches the template exactly.
async function staleNote(projectDir: string): Promise<string> {
  const agentsMdPath = path.join(projectDir, "AGENTS.md");
  const original = await readFile(agentsMdPath, "utf8");
  const drifted = original.replace("and keep it current as you go.", "and keep it up to date.");
  if (drifted === original) throw new Error("staleNote: drift target text not found in the current template");
  await writeFile(agentsMdPath, drifted);
  return agentsMdPath;
}

describe("refresh", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  test("refreshes every attached project when no targets are named", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    const beta = await makeProjectRepo(fx, "beta", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await captureLogs(() => attachCommand(beta, {}, fx.marrowHome, fx.toolRoot));
    await staleNote(alpha);
    await staleNote(beta);

    const { code, outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines).toContain("alpha:");
    expect(outLines).toContain("beta:");
    expect(outLines).toContain("refresh: 2 project(s) updated, 0 unchanged");

    expect(await noteStatus(fx.toolRoot, alpha, "alpha")).toBe("current");
    expect(await noteStatus(fx.toolRoot, beta, "beta")).toBe("current");
  });

  test("only refreshes the named subset", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    const beta = await makeProjectRepo(fx, "beta", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await captureLogs(() => attachCommand(beta, {}, fx.marrowHome, fx.toolRoot));
    await staleNote(alpha);
    await staleNote(beta);

    const { code, outLines } = await captureLogs(() => refreshCommand(["alpha"], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines).toContain("alpha:");
    expect(outLines).not.toContain("beta:");
    expect(outLines).toContain("refresh: 1 project(s) updated, 0 unchanged");

    expect(await noteStatus(fx.toolRoot, alpha, "alpha")).toBe("current");
    expect(await noteStatus(fx.toolRoot, beta, "beta")).toBe("stale");
  });

  test("an unknown target is reported and skipped while a valid target in the same call still refreshes", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await staleNote(alpha);

    const { code, outLines, errLines } = await captureLogs(() =>
      refreshCommand(["nonexistent", "alpha"], {}, fx.marrowHome, fx.toolRoot),
    );
    expect(code).toBe(1);
    expect(errLines).toContain("unknown project: nonexistent");
    expect(outLines).toContain("alpha:");

    expect(await noteStatus(fx.toolRoot, alpha, "alpha")).toBe("current");
  });

  test("an ambiguous target name refreshes neither match and names both paths", async () => {
    const vault = vaultDir(fx.marrowHome);
    const agentsA = path.join(fx.projectsRoot, "team-a", "shared", ".agents");
    const agentsB = path.join(fx.projectsRoot, "team-b", "shared", ".agents");
    for (const [agentsPath, branch] of [[agentsA, "shared-a"], [agentsB, "shared-b"]] as const) {
      const wt = await git(["worktree", "add", "--orphan", "-b", branch, agentsPath], vault);
      expect(wt.code).toBe(0);
      await setTestIdentity(agentsPath);
      await git(["commit", "--allow-empty", "-q", "-m", "seed"], agentsPath);
    }

    const { code, errLines } = await captureLogs(() => refreshCommand(["shared"], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(1);
    expect(errLines[0]).toContain("ambiguous name shared matches:");
    expect(errLines[0]).toContain(agentsA);
    expect(errLines[0]).toContain(agentsB);
  });

  test("a fully current project is counted unchanged and prints nothing for it", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));

    const { code, outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines).toEqual(["refresh: 0 project(s) updated, 1 unchanged"]);
  });

  test("repairs the README sync command to use the branch name across checkouts", async () => {
    const project = await makeProjectRepo(fx, "local-folder", "ignored");
    const readmePath = path.join(project, ".agents", "README.md");
    const attached = await captureLogs(() => attachCommand(project, { id: "vault-branch" }, fx.marrowHome, fx.toolRoot));
    expect(attached.code).toBe(0);
    const current = await readFile(readmePath, "utf8");
    expect(current).toContain("`marrow sync vault-branch -m");
    await writeFile(readmePath, current.replace("marrow sync vault-branch", "marrow sync local-folder"));

    const refreshed = await captureLogs(() => refreshCommand(["vault-branch"], {}, fx.marrowHome, fx.toolRoot));
    expect(refreshed.code).toBe(0);
    expect(refreshed.outLines).toContain("refresh: 1 project(s) updated, 0 unchanged");
    expect(await readFile(readmePath, "utf8")).toBe(current);
  });

  test("surfaces a broken .claude/settings.json even when it's the only thing wrong", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await writeFile(path.join(alpha, ".claude", "settings.json"), "{ not valid json");

    const { code, outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
    const output = outLines.join("\n");

    expect(code).toBe(0);
    expect(outLines).toContain("alpha:");
    expect(output).toContain(".claude/settings.json     could not update:");
    expect(outLines).toContain("refresh: 1 project(s) updated, 0 unchanged");
  });

  test("fixes a stale note, a missing CLAUDE.md redirect, and re-enabled memory settings together", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await staleNote(alpha);
    await rm(path.join(alpha, "CLAUDE.md"));
    await writeFile(path.join(alpha, ".claude", "settings.json"), JSON.stringify({ autoMemoryEnabled: true }));

    const { code, outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
    const output = outLines.join("\n");

    expect(code).toBe(0);
    expect(output).toContain("alpha:");
    expect(output).toContain("Project instructions:");
    expect(output).toContain("marrow .agents note updated");
    expect(output).toContain("Claude Code compatibility:");
    expect(output).toContain("CLAUDE.md                 redirect to AGENTS.md added");
    expect(output).toContain("Updated project settings:");
    expect(output).toContain("Claude Code auto memory disabled");
    expect(outLines).toContain("refresh: 1 project(s) updated, 0 unchanged");

    expect(existsSync(path.join(alpha, "CLAUDE.md"))).toBe(true);
    const settings = JSON.parse(await readFile(path.join(alpha, ".claude", "settings.json"), "utf8"));
    expect(settings.autoMemoryEnabled).toBe(false);
  });

  for (const [label, eol] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
    test(`repairs a formatter-folded note once and leaves surrounding ${label} text alone`, async () => {
      const alpha = await makeProjectRepo(fx, "alpha", "ignored");
      await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
      const agentsMdPath = path.join(alpha, "AGENTS.md");
      const block = (await agentsBlock(fx.toolRoot, "alpha")).trim().replaceAll("\n", eol);
      const folded = block.replace(`[!NOTE]${eol}>${eol}> `, "[!NOTE] > ");
      expect(folded).toStartWith("> [!NOTE] > **Agent working memory:** Read ");
      // An unrelated admonition and two lookalikes: no managed lead, and no README link.
      const head = [
        "# Alpha", "",
        "> [!NOTE]", "> Run the tests first.", "",
        "> [!NOTE] > See [`.agents/README.md`](.agents/README.md).", "",
        "> [!NOTE] > **Agent working memory:** is described elsewhere.", "", "",
      ].join(eol);
      const tail = ["", "", "## Build", "", "Plans live in .agents/plans.", ""].join(eol);
      await writeFile(agentsMdPath, head + folded + tail);

      const dry = await captureLogs(() => refreshCommand(["alpha"], { dryRun: true }, fx.marrowHome, fx.toolRoot));
      expect(dry.code).toBe(0);
      expect(dry.outLines.filter((line) => line.includes("would update marrow .agents note"))).toHaveLength(1);
      expect(dry.outLines.join("\n")).not.toContain("would add marrow .agents note");
      // The README link lookalike and the prose line stay under review.
      expect(dry.outLines.join("\n")).toContain("2 existing .agents references found");
      expect(await readFile(agentsMdPath, "utf8")).toBe(head + folded + tail);

      const live = await captureLogs(() => refreshCommand(["alpha"], {}, fx.marrowHome, fx.toolRoot));
      expect(live.code).toBe(0);
      expect(live.outLines.join("\n")).toContain("marrow .agents note updated");
      expect(await readFile(agentsMdPath, "utf8")).toBe(head + block + tail);

      const again = await captureLogs(() => refreshCommand(["alpha"], {}, fx.marrowHome, fx.toolRoot));
      expect(again.outLines).toContain("refresh: 0 project(s) updated, 1 unchanged");
      expect(await readFile(agentsMdPath, "utf8")).toBe(head + block + tail);
    });
  }

  async function attachAlpha() {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    const agentsMdPath = path.join(alpha, "AGENTS.md");
    const block = (await agentsBlock(fx.toolRoot, "alpha")).trim();
    const run = (dryRun = false) => captureLogs(() => refreshCommand(["alpha"], { dryRun }, fx.marrowHome, fx.toolRoot));
    const status = () => agentsBlockStatus(fx.toolRoot, alpha, path.join(alpha, ".agents"), "alpha");
    return { agentsMdPath, block, run, status };
  }

  const userNote = "> [!NOTE]\n> Our own tips. See [`.agents/README.md`](.agents/README.md).";

  test("replaces the managed note and leaves a user's linking note above it alone", async () => {
    const { agentsMdPath, block, run } = await attachAlpha();
    const head = `# Alpha\n\n${userNote}\n\n`;
    await writeFile(agentsMdPath, `${head}${block.replace("keep it current", "keep it fresh")}\n`);

    await run();
    expect(await readFile(agentsMdPath, "utf8")).toBe(`${head}${block}\n`);
  });

  test("never takes a later or fenced linking note for the managed note", async () => {
    const { agentsMdPath, block, run, status } = await attachAlpha();
    const original = `> [!NOTE]\n> Run the tests.\n\n${userNote}\n\n\`\`\`md\n${userNote}\n\`\`\`\n`;
    await writeFile(agentsMdPath, original);

    expect((await status()).kind).toBe("missing");
    await run();
    expect(await readFile(agentsMdPath, "utf8")).toBe(`${block}\n\n${original}`);
  });

  test("repairs a folded v1 note below another admonition", async () => {
    const { agentsMdPath, block, run } = await attachAlpha();
    const head = "> [!NOTE]\n> Run the tests.\n\n";
    const v1 = "> [!NOTE] > **Agent memory:** Read [`.agents/README.md`](.agents/README.md) first.";
    await writeFile(agentsMdPath, `${head}${v1}\n`);

    await run();
    expect(await readFile(agentsMdPath, "utf8")).toBe(`${head}${block}\n`);
  });

  test.each([
    ["no empty line", "[!NOTE]\n> "],
    ["two trailing spaces", "[!NOTE]  \n> "],
  ])("updates a note with %s in place, below another admonition", async (_label, opener) => {
    const { agentsMdPath, block, run, status } = await attachAlpha();
    const head = "> [!NOTE]\n> Run the tests.\n\n";
    const older = block.replace("[!NOTE]\n>\n> ", opener);
    expect(older).not.toBe(block);
    await writeFile(agentsMdPath, `${head}${older}\n`);

    expect((await status()).kind).toBe("stale");
    await run();
    expect(await readFile(agentsMdPath, "utf8")).toBe(`${head}${block}\n`);
  });

  test("a folded copy gets the duplicate warning, not a generic review-mention note", async () => {
    const { agentsMdPath, block, run } = await attachAlpha();
    const folded = block.replace("[!NOTE]\n>\n> ", "[!NOTE] > ");
    const review = /existing \.agents references? found/;

    await writeFile(agentsMdPath, `${folded}\n\n${block}\n`);
    const dry = (await run(true)).outLines.join("\n");
    expect(dry).toContain("AGENTS.md has 2 marrow .agents notes");
    expect(dry).not.toMatch(review);

    // Current note first, a second file gives marrow something to write.
    await writeFile(agentsMdPath, `${block}\n\n${folded}\n`);
    await writeFile(path.join(path.dirname(agentsMdPath), "CLAUDE.md"), `${folded}\n`);
    const live = (await run()).outLines.join("\n");
    expect(live).toContain("AGENTS.md has 2 marrow .agents notes");
    expect(live).not.toMatch(review);
    expect(await readFile(agentsMdPath, "utf8")).toBe(`${block}\n\n${folded}\n`);
  });

  test("an unrelated hand-written mention beside a duplicate still gets the review note", async () => {
    const { agentsMdPath, block, run } = await attachAlpha();
    const folded = block.replace("[!NOTE]\n>\n> ", "[!NOTE] > ");
    await writeFile(agentsMdPath, `${folded}\n\nSee the .agents folder for notes.\n\n${block}\n`);
    const out = (await run(true)).outLines.join("\n");
    expect(out).toContain("AGENTS.md has 2 marrow .agents notes");
    expect(out).toMatch(/AGENTS\.md +1 existing \.agents reference found/);
  });

  test("writes the note with the line ending of the file or note it replaces", async () => {
    const { agentsMdPath, block, run } = await attachAlpha();
    const crlf = block.replaceAll("\n", "\r\n");
    const stale = block.replace("keep it current", "keep it fresh");
    const cases = [
      // Prepend: CRLF file, then an LF file with one stray CRLF.
      ["# A\r\n\r\nText.\r\n", `${crlf}\r\n\r\n# A\r\n\r\nText.\r\n`],
      ["# A\r\n\nText.\nMore.\n", `${block}\n\n# A\r\n\nText.\nMore.\n`],
      // Replace: an LF note in a file with a stray CRLF, and a CRLF note in a mostly LF file.
      [`${stale}\n\nOne.\r\nTwo.\n`, `${block}\n\nOne.\r\nTwo.\n`],
      [`${stale.replaceAll("\n", "\r\n")}\r\n\nA\nB\nC\nD\nE\nF\n`, `${crlf}\r\n\nA\nB\nC\nD\nE\nF\n`],
    ];
    for (const [before, after] of cases) {
      await writeFile(agentsMdPath, before);
      await run();
      expect(await readFile(agentsMdPath, "utf8")).toBe(after);
    }
  });

  test("--dry-run previews a single named target without writing", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    const agentsMdPath = await staleNote(alpha);
    const before = await readFile(agentsMdPath, "utf8");

    const { code, outLines } = await captureLogs(() => refreshCommand(["alpha"], { dryRun: true }, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines.join("\n")).toContain("would update marrow .agents note");
    expect(outLines).toContain("refresh: 1 project(s) updated, 0 unchanged");
    expect(await readFile(agentsMdPath, "utf8")).toBe(before);
  });

  test("--dry-run previews across every attached project without writing", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    const beta = await makeProjectRepo(fx, "beta", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await captureLogs(() => attachCommand(beta, {}, fx.marrowHome, fx.toolRoot));
    const alphaMd = await staleNote(alpha);
    const betaMd = await staleNote(beta);
    const beforeAlpha = await readFile(alphaMd, "utf8");
    const beforeBeta = await readFile(betaMd, "utf8");

    const { code, outLines } = await captureLogs(() => refreshCommand([], { dryRun: true }, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines).toContain("refresh: 2 project(s) updated, 0 unchanged");
    expect(await readFile(alphaMd, "utf8")).toBe(beforeAlpha);
    expect(await readFile(betaMd, "utf8")).toBe(beforeBeta);
  });

  test("warns and continues past a missing worktree directory when no targets are named", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    const beta = await makeProjectRepo(fx, "beta", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await captureLogs(() => attachCommand(beta, {}, fx.marrowHome, fx.toolRoot));
    await deleteWorktreeDir(path.join(alpha, ".agents"));

    const { code, errLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(errLines.join("\n")).toContain("alpha: WARN worktree directory missing");
    expect(errLines.join("\n")).toContain("marrow detach alpha");
  });

  test("repairs a project whose .agents/README.md is missing, and still refreshes the next one", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    const beta = await makeProjectRepo(fx, "beta", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await captureLogs(() => attachCommand(beta, {}, fx.marrowHome, fx.toolRoot));
    await staleNote(alpha);
    await rm(path.join(alpha, ".agents", "README.md"));
    await staleNote(beta);

    const { code, outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines).toContain("alpha:");
    expect(outLines).toContain("beta:");
    expect(outLines).toContain("refresh: 2 project(s) updated, 0 unchanged");

    expect(await noteStatus(fx.toolRoot, alpha, "alpha")).toBe("current");
    expect(await noteStatus(fx.toolRoot, beta, "beta")).toBe("current");
    expect(existsSync(path.join(alpha, ".agents", "README.md"))).toBe(true);
    const readmeContent = await readFile(path.join(alpha, ".agents", "README.md"), "utf8");
    expect(readmeContent).toContain("# alpha — working memory");
  });

  test("keeps a custom README's prose and its `## Ownership` heading verbatim through attach and a block refresh", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    const readmePath = path.join(alpha, ".agents", "README.md");
    const custom = [
      "# alpha — hand-written memory guide",
      "",
      "Custom intro prose that marrow did not write.",
      "",
      "## Ownership",
      "",
      "Distinct ownership text: the alpha team keeps the roadmap here.",
      "",
    ].join("\n");
    await writeFile(readmePath, custom);

    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    const attached = await readFile(readmePath, "utf8");
    expect(attached).toContain(custom);

    // Drift the managed block's wording (the heading and identifying sentence stay
    // recognizable), then add the user's own section after it so refresh has content
    // on both sides of the block to leave alone.
    const trailing = "## Footnotes\n\nCustom trailing prose.\n";
    const drifted = attached.replace("It has its own complete git history", "It has its own full git history");
    expect(drifted).not.toBe(attached);
    await writeFile(readmePath, `${drifted.trimEnd()}\n\n${trailing}`);

    const { code, outLines } = await captureLogs(() => refreshCommand(["alpha"], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(0);
    expect(outLines.join("\n")).toContain("working memory block updated");

    const refreshed = await readFile(readmePath, "utf8");
    expect(refreshed).toContain(custom);
    expect(refreshed).toContain(trailing);
    expect(refreshed).toContain("## Ownership\n\nDistinct ownership text: the alpha team keeps the roadmap here.");
    expect(refreshed).not.toContain("## Scope");
    expect(refreshed.match(/^## Marrow$/gm)).toHaveLength(1);
    expect(refreshed).not.toContain("full git history");
    expect(refreshed).toContain("It has its own complete git history");
  });

  test("keeps lines added under the block, whether or not the block itself is due", async () => {
    const project = await makeProjectRepo(fx, "alpha", "ignored");
    const readme = path.join(project, ".agents", "README.md");
    await captureLogs(() => attachCommand(project, {}, fx.marrowHome, fx.toolRoot));
    const attached = await readFile(readme, "utf8");
    const refresh = () => captureLogs(() => refreshCommand(["alpha"], {}, fx.marrowHome, fx.toolRoot));
    const drift = (text: string) => text.replace("It has its own complete git history", "It has its own full git history");
    const oldEnding = (text: string) => text.replace(/^- `marrow status` shows[\s\S]*safety\.$/m, "- `marrow status` shows unsynced changes; `marrow doctor` checks the setup.");
    const editedEnding = (text: string) => text.replace(/^- `marrow status` shows[\s\S]*safety\.$/m, "- Ask Sam about status.");

    for (const own of ["\nStaging DB is db2.\n", "- staging DB is db2\n", "\n- one\n- two\n\n### Mine\n\ntext\n"]) {
      await writeFile(readme, attached + own);
      expect((await refresh()).outLines).toContain("refresh: 0 project(s) updated, 1 unchanged");
      expect(await readFile(readme, "utf8")).toBe(attached + own);
      for (const change of [drift, oldEnding]) {
        await writeFile(readme, change(attached) + own);
        expect((await refresh()).outLines.join("\n")).toContain("working memory block updated");
        expect(await readFile(readme, "utf8")).toBe(`${attached}\n${own.trimStart()}`);
      }
    }
    // An edited last bullet: the block ends with its list, and prose after that stays.
    await writeFile(readme, `${editedEnding(attached)}\nStaging DB is db2.\n`);
    await refresh();
    expect(await readFile(readme, "utf8")).toBe(`${attached}\nStaging DB is db2.\n`);
  });

  test("refreshes the README hint when a project starts or stops using threads", async () => {
    const project = await makeProjectRepo(fx, "alpha", "ignored");
    const agents = path.join(project, ".agents");
    const readme = path.join(agents, "README.md");
    const hint = "- Find the next ready thread with `marrow thread list --ready`.";
    expect((await captureLogs(() => attachCommand(project, {}, fx.marrowHome, fx.toolRoot))).code).toBe(0);
    const original = await readFile(readme, "utf8");
    const refresh = (dryRun = false) =>
      captureLogs(() => refreshCommand(["alpha"], { dryRun }, fx.marrowHome, fx.toolRoot));

    await mkdir(path.join(agents, "threads"));
    expect((await refresh()).outLines).toContain("refresh: 0 project(s) updated, 1 unchanged");
    expect(original).not.toContain(hint);

    const thread = await seedThread(agents, "kt237-first-task");
    expect((await refresh(true)).outLines.join("\n")).toContain("would update working memory block");
    expect(await readFile(readme, "utf8")).toBe(original);

    expect((await refresh()).code).toBe(0);
    const updated = await readFile(readme, "utf8");
    expect(updated).toContain(hint);
    expect(updated.replace(`${hint}\n`, "")).toBe(original);
    expect((await refresh()).outLines).toContain("refresh: 0 project(s) updated, 1 unchanged");

    await rm(thread);
    expect((await refresh()).code).toBe(0);
    expect(await readFile(readme, "utf8")).toBe(original);
  });

  test("errors on a deleted project directory named explicitly", async () => {
    const alpha = await makeProjectRepo(fx, "alpha", "ignored");
    await captureLogs(() => attachCommand(alpha, {}, fx.marrowHome, fx.toolRoot));
    await deleteWorktreeDir(path.join(alpha, ".agents"));

    const { code, errLines } = await captureLogs(() => refreshCommand(["alpha"], {}, fx.marrowHome, fx.toolRoot));
    expect(code).toBe(1);
    expect(errLines.join("\n")).toContain("alpha: ERROR worktree directory missing");
  });

  describe("duplicate managed notes", () => {
    async function withFoldedCopy(name: string, staleFirst = false) {
      const projectDir = await makeProjectRepo(fx, name, "ignored");
      await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      if (staleFirst) await staleNote(projectDir);
      const file = path.join(projectDir, "AGENTS.md");
      const original = await readFile(file, "utf8");
      const block = (await agentsBlock(fx.toolRoot, name)).trim();
      const folded = block.replace("[!NOTE]\n>\n> ", "[!NOTE] > ");
      const copy = `\n\nMiddle text.\n\n${folded}\n`;
      await writeFile(file, original.trimEnd() + copy);
      return { projectDir, file, folded };
    }

    test("a current primary above a folded copy warns once, counts unchanged, and writes nothing", async () => {
      const { file } = await withFoldedCopy("alpha");
      const before = await readFile(file, "utf8");
      for (const dryRun of [true, false, false]) {
        const { code, outLines } = await captureLogs(() => refreshCommand([], { dryRun }, fx.marrowHome, fx.toolRoot));
        expect(code).toBe(0);
        expect(outLines).toContain("alpha:");
        expect(outLines.filter((l) => l.includes("AGENTS.md has 2 marrow .agents notes"))).toHaveLength(1);
        expect(outLines).toContain("refresh: 0 project(s) updated, 1 unchanged");
        expect(await readFile(file, "utf8")).toBe(before);
      }
    });

    test("a stale primary is repaired once and the secondary keeps its bytes", async () => {
      const { file, folded } = await withFoldedCopy("beta", true);
      const { outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
      expect(outLines.filter((l) => l.includes("has 2 marrow .agents notes"))).toHaveLength(1);
      expect(outLines).toContain("refresh: 1 project(s) updated, 0 unchanged");
      const after = await readFile(file, "utf8");
      expect(after.endsWith(`${folded}\n`)).toBe(true);
      const again = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
      expect(again.outLines).toContain("refresh: 0 project(s) updated, 1 unchanged");
      expect(await readFile(file, "utf8")).toBe(after);
    });

    test("a single note stays silent", async () => {
      const projectDir = await makeProjectRepo(fx, "gamma", "ignored");
      await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      const { outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
      expect(outLines).toEqual(["refresh: 0 project(s) updated, 1 unchanged"]);
    });
  });

  describe("a conflicted README", () => {
    // Follows the block, which sits at the end of the file.
    const CONFLICT = "<<<<<<< Updated upstream\nours\n\n## Notes\n=======\ntheirs\n>>>>>>> Stashed changes\n";

    async function attached(name: string) {
      const projectDir = await makeProjectRepo(fx, name, "ignored");
      await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      const agents = path.join(projectDir, ".agents");
      await setTestIdentity(agents);
      return { projectDir, agents, readme: path.join(agents, "README.md") };
    }

    async function ok(args: string[], cwd: string): Promise<string> {
      const res = await git(args, cwd);
      if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
      return res.stdout;
    }

    // A conflicted stash pop, then clean content written without `git add`: unmerged, no markers.
    async function unmergedReadme(agents: string, readme: string): Promise<string> {
      const base = await readFile(readme, "utf8");
      await writeFile(readme, `${base}stashed\n`);
      await ok(["stash", "push"], agents);
      await writeFile(readme, `${base}committed\n`);
      await ok(["commit", "-qam", "other side"], agents);
      expect((await git(["stash", "pop"], agents)).code).not.toBe(0);
      const resolved = base.replace("This directory is", "This folder is not") + "\n## Own\n";
      await writeFile(readme, resolved);
      return resolved;
    }

    test("is left byte-equal and reported, other work runs, and sync still refuses", async () => {
      const alpha = await attached("alpha");
      const beta = await attached("beta");
      const conflicted = (await readFile(alpha.readme, "utf8")) + CONFLICT;
      await writeFile(alpha.readme, conflicted);
      await staleNote(alpha.projectDir);
      await staleNote(beta.projectDir);
      const head = await ok(["rev-parse", "HEAD"], alpha.agents);

      for (const dryRun of [true, false]) {
        const { code, errLines, outLines } = await captureLogs(() => refreshCommand([], { dryRun }, fx.marrowHome, fx.toolRoot));
        expect(code).toBe(1);
        expect(errLines).toHaveLength(1);
        expect(errLines[0]).toContain(".agents/README.md has unresolved conflicts");
        expect(errLines[0]).toContain("marrow refresh alpha");
        expect(outLines.join("\n")).not.toContain("working memory block");
        expect(outLines).toContain("refresh: 2 project(s) updated, 0 unchanged");
        expect(await readFile(alpha.readme, "utf8")).toBe(conflicted);
      }
      expect(await noteStatus(fx.toolRoot, alpha.projectDir, "alpha")).toBe("current");
      expect(await noteStatus(fx.toolRoot, beta.projectDir, "beta")).toBe("current");

      const sync = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));
      expect(sync.code).toBe(1);
      expect(sync.errLines.join("\n")).toContain("alpha has unresolved conflicts");
      expect(await ok(["rev-parse", "HEAD"], alpha.agents)).toBe(head);
    });

    test("with only the block due counts as neither updated nor unchanged", async () => {
      const alpha = await attached("alpha");
      const conflicted = (await readFile(alpha.readme, "utf8")).replace("not a wrap-up chore", "not an afterthought") + CONFLICT;
      await writeFile(alpha.readme, conflicted);

      const { code, outLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expect(outLines).toContain("refresh: 0 project(s) updated, 0 unchanged");
      expect(await readFile(alpha.readme, "utf8")).toBe(conflicted);
    });

    test("with an unmerged index entry and no markers is left alone", async () => {
      const alpha = await attached("alpha");
      const content = await unmergedReadme(alpha.agents, alpha.readme);

      const { code, errLines } = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain(".agents/README.md has unresolved conflicts");
      expect(await readFile(alpha.readme, "utf8")).toBe(content);
      expect(await ok(["ls-files", "--unmerged"], alpha.agents)).toContain("README.md");
    });

    test("is neither edited nor committed by attach on an attached project", async () => {
      const alpha = await attached("alpha");
      const content = await unmergedReadme(alpha.agents, alpha.readme);
      await staleNote(alpha.projectDir);
      const head = await ok(["rev-parse", "HEAD"], alpha.agents);

      const { code, errLines } = await captureLogs(() => attachCommand(alpha.projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect(errLines.join("\n")).toContain("README.md has unresolved conflicts");
      expect(await readFile(alpha.readme, "utf8")).toBe(content);
      expect(await ok(["rev-parse", "HEAD"], alpha.agents)).toBe(head);
      expect(await ok(["ls-files", "--unmerged"], alpha.agents)).toContain("README.md");
    });

    test("is refused by attach before anything changes", async () => {
      const projectDir = await makeProjectRepo(fx, "gamma", "ignored");
      const readme = path.join(projectDir, ".agents", "README.md");
      const content = `# gamma\n\n## Marrow\n\nThis directory is a git worktree of the private marrow vault (branch: \`gamma\`).\n${CONFLICT}`;
      await mkdir(path.dirname(readme), { recursive: true });
      await writeFile(readme, content);

      for (const dryRun of [true, false]) {
        const { code, errLines } = await captureLogs(() => attachCommand(projectDir, { dryRun }, fx.marrowHome, fx.toolRoot));
        expect(code).toBe(1);
        expect(errLines.join("\n")).toContain("Conflicted files:\n  README.md\n");
        expect(await readFile(readme, "utf8")).toBe(content);
        expect(await listFilesRecursive(fx.marrowHome, ["vault.git"])).toEqual([]);
        expect((await git(["branch", "--list", "gamma"], vaultDir(fx.marrowHome))).stdout).toBe("");
      }
    });

    test("elsewhere in the memory stops attach's note-version commit", async () => {
      const alpha = await attached("alpha");
      await writeFile(path.join(alpha.agents, "note.md"), CONFLICT);
      await ok(["add", "note.md"], alpha.agents);
      await staleNote(alpha.projectDir);
      await writeFile(alpha.readme, (await readFile(alpha.readme, "utf8")).replace(/agents-note: .*/, "agents-note: 1"));
      const head = await ok(["rev-parse", "HEAD"], alpha.agents);
      await captureLogs(() => attachCommand(alpha.projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(await ok(["rev-parse", "HEAD"], alpha.agents)).toBe(head);
    });

    test("in an ignored file does not stop attach", async () => {
      const projectDir = await makeProjectRepo(fx, "delta", "ignored");
      await writeFile(path.join(projectDir, ".agents", ".gitignore"), "scratch.md\n");
      await writeFile(path.join(projectDir, ".agents", "scratch.md"), CONFLICT);
      expect((await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot))).code).toBe(0);
    });
  });
});
