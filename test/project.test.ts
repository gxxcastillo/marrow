import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { git } from "../src/git";
import { writeMemoryFiles } from "../src/memory-files";
import { findAgentsNote, findExtraAgentsNotes } from "../src/agents-note";
import { agentsBlock } from "../src/project";
import { makeFixture, setTestIdentity, type Fixture } from "./fixtures";

describe("project", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  describe("findAgentsNote", () => {
    // Guards phase 2's headline-vs-template ordering hazard: if the template's
    // wording ever outruns the regex, this fails loudly instead of silently marking
    // every project's note "current" (see src/project.ts -> agentsBlockStatus).
    test("recognizes the tool's own current template", async () => {
      const block = await agentsBlock(fx.toolRoot, "project");
      const note = findAgentsNote(block);
      expect(note).toBeDefined();
    });

    test("recognizes an old-format note carrying a trailing legacy version tag", () => {
      const legacy = [
        "> [!Note]",
        "> **Agent memory:** Read [`.agents/README.md`](.agents/README.md) before work.",
        "> Keep `.agents/` current.",
        '> <p align="right">v3</p>',
      ].join("\n");
      const note = findAgentsNote(legacy);
      expect(note).toBeDefined();
      expect(legacy.slice(note!.index, note!.index + note!.length)).toBe(legacy);
    });

    const link = "[`.agents/README.md`](.agents/README.md)";
    const reworded = `> [!NOTE]\n> Project memory: read ${link}.`;
    const example = `> [!NOTE]\n> **Agent working memory:** example ${link}.\n> EXAMPLE ANNOTATION`;
    const folded = `> [!NOTE] > **Agent working memory:** Read ${link}.`;
    const found = (content: string) => {
      const note = findAgentsNote(content);
      return note && content.slice(note.index, note.index + note.length);
    };

    test.each(["```", "~~~"])("a %s-fenced example does not outrank the real top note", (fence) => {
      const content = `${reworded}\n\n${fence}md\n${example}\n${fence}\n`;
      expect(found(content)).toBe(reworded);
      expect(found(content.replaceAll("\n", "\r\n"))).toBe(reworded.replaceAll("\n", "\r\n"));
    });

    test.each([folded, reworded])("a fenced example does not beat the real note after it", (real) => {
      expect(found(`\`\`\`md\n${example}\n\`\`\`\n\n${real}`)).toBe(real);
    });

    test("only a matching run closes a fence, and an unclosed fence runs to the end", () => {
      expect(found(`${reworded}\n\n\`\`\`\`md\n\`\`\`\n~~~~\n${example}\n`)).toBe(reworded);
    });
  });

  describe("findExtraAgentsNotes", () => {
    test("reports a folded copy below the primary, and nothing for single notes, fences or quotes", async () => {
      const block = (await agentsBlock(fx.toolRoot, "project")).trim();
      const folded = block.replace("[!NOTE]\n>\n> ", "[!NOTE] > ");
      expect(folded).not.toBe(block);
      const extras = findExtraAgentsNotes(`${block}\n\nText.\n\n${folded}\n`);
      expect(extras).toHaveLength(1);
      expect(findExtraAgentsNotes(`${block}\n`)).toEqual([]);
      expect(findExtraAgentsNotes(`${block}\n\n\`\`\`md\n${block}\n\`\`\`\n`)).toEqual([]);
      const quote = "> [!NOTE]\n> See [`.agents/README.md`](.agents/README.md) for details.";
      expect(findExtraAgentsNotes(`${block}\n\n${quote}\n`)).toEqual([]);
    });
  });

  describe("writeMemoryFiles", () => {
    async function readmeFixture(name: string): Promise<{ dir: string; readmePath: string }> {
      const dir = path.join(fx.root, "readme-fixtures", name);
      await mkdir(dir, { recursive: true });
      return { dir, readmePath: path.join(dir, "README.md") };
    }

    test.each(["Persistence", "Working memory via marrow"])("migrates a trailing ## %s section to the current heading, without stacking", async (heading) => {
      const { dir, readmePath } = await readmeFixture("unfenced");
      await Bun.write(
        readmePath,
        [
          "# routing guide",
          "",
          "## Start here",
          "",
          "- some file",
          "",
          `## ${heading}`,
          "",
          "This directory is a git worktree of the private marrow vault (branch: `widget`).",
          "Old unfenced body.",
          "",
        ].join("\n"),
      );

      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      const content = await readFile(readmePath, "utf8");

      expect(content).toContain("## Start here");
      expect(content).not.toContain("Old unfenced body.");
      expect(content).not.toContain(`## ${heading}\n`);
      expect((content.match(/## Marrow/g) ?? []).length).toBe(1);
    });

    test("a second pass does not stack a duplicate block", async () => {
      const { dir, readmePath } = await readmeFixture("idempotent");

      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      const once = await readFile(readmePath, "utf8");
      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      const twice = await readFile(readmePath, "utf8");

      expect(twice).toBe(once);
      expect((twice.match(/## Marrow/g) ?? []).length).toBe(1);
    });

    test("appends when no persistence section exists at all", async () => {
      const { dir, readmePath } = await readmeFixture("no-section");
      await Bun.write(readmePath, "# custom routing guide\n\nsome hand-written notes.\n");

      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      const content = await readFile(readmePath, "utf8");

      expect(content).toContain("some hand-written notes.");
      expect(content).toContain("## Marrow");
    });

    test("preserves a user-authored Persistence section and appends the managed block", async () => {
      const { dir, readmePath } = await readmeFixture("user-persistence");
      const original = "# custom routing guide\n\n## Persistence\n\nKeep this user-authored policy.\n";
      await Bun.write(readmePath, original);

      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      const content = await readFile(readmePath, "utf8");

      // The version ledger's frontmatter must be the literal first bytes of the file,
      // so it precedes the preserved user content rather than the other way around.
      expect(content).toStartWith("---\nmarrow-versions:");
      expect(content).toContain(original);
      expect(content).toContain("Keep this user-authored policy.");
      expect(content).toContain("## Marrow");
    });

    test("creates required current-state.md without overwriting an existing one", async () => {
      const { dir } = await readmeFixture("current-state");

      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      const statePath = path.join(dir, "current-state.md");
      const seeded = await readFile(statePath, "utf8");
      expect(seeded).toContain("# Current state — widget");
      expect(seeded).toContain("(@no-HEAD + no commits yet)");

      await Bun.write(statePath, "custom state\n");
      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      expect(await readFile(statePath, "utf8")).toBe("custom state\n");
    });

    test("summarizes the parent's latest commit subject, truncated when long", async () => {
      const { dir } = await readmeFixture("current-state-with-parent");
      const parent = path.dirname(dir);
      await git(["init", "-q", "-b", "main"], parent);
      await setTestIdentity(parent);
      await Bun.write(path.join(parent, "file.txt"), "content\n");
      await git(["add", "file.txt"], parent);
      const longSubject = "a very long commit subject line that should get truncated in the stamp because it runs on";
      await git(["commit", "-q", "-m", longSubject], parent);
      const head = (await git(["rev-parse", "--short", "HEAD"], parent)).stdout;

      await writeMemoryFiles(fx.toolRoot, dir, "widget", "widget");
      const seeded = await readFile(path.join(dir, "current-state.md"), "utf8");

      expect(longSubject.length).toBeGreaterThan(72);
      expect(seeded).toContain(`@${head} + ${longSubject.slice(0, 69)}...`);
      expect(seeded).not.toContain(longSubject);
    });
  });
});
