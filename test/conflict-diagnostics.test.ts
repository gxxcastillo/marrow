import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import path from "node:path";
import { doctorCommand } from "../src/commands/doctor";
import { statusCommand } from "../src/commands/status";
import { git } from "../src/git";
import { addProjectWorktree, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

const MARKED = "<<<<<<< Updated upstream\nours\n=======\ntheirs\n>>>>>>> Stashed changes\n";
const THREAD = "threads/ab123-example.md";
const thread = (body: string) => `---\nid: ab123-example\n---\n\n${body}\n`;

let fx: Fixture;
let alpha: string;

beforeEach(async () => {
  fx = await makeFixture();
  alpha = await addProjectWorktree(fx, "alpha");
  await addProjectWorktree(fx, "beta");
});

afterEach(async () => {
  await fx.cleanup();
});

async function ok(args: string[]): Promise<void> {
  const res = await git(args, alpha);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

const write = (file: string, content: string) => Bun.write(path.join(alpha, file), content);

async function commitAll(message: string): Promise<void> {
  await ok(["add", "-A"]);
  await ok(["commit", "-q", "-m", message]);
}

async function diagnose() {
  const status = await captureLogs(() => statusCommand(fx.marrowHome));
  const doctor = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
  const row = (key: string) => status.outLines.find((line) => line.split(/\s{2,}/)[1] === key) ?? "";
  const summary = status.outLines.find((line) => line.startsWith("2 projects:")) ?? "";
  const conflictLines = doctor.outLines.filter((line) => line.startsWith("FAIL") && line.includes("conflicted file"));
  return { status, doctor, alphaRow: row("alpha"), betaRow: row("beta"), summary, conflictLines };
}

async function expectReported(): Promise<void> {
  const { status, doctor, alphaRow, betaRow, summary, conflictLines } = await diagnose();
  expect(status.code).toBe(0);
  expect(alphaRow).toContain("conflicted (1 file)");
  expect(betaRow).not.toBe("");
  expect(betaRow).not.toContain("conflicted");
  expect(summary).toContain("1 with conflicted files");
  expect(summary).not.toContain("all clean");
  expect(doctor.code).toBe(1);
  expect(conflictLines).toEqual([
    `FAIL  alpha: 1 conflicted file in .agents (${THREAD}); \`marrow sync alpha\` refuses the project and prints the next step`,
  ]);
}

describe("status and doctor report conflicted files", () => {
  test("a conflicted stash pop in a thread file", async () => {
    await write(THREAD, thread("base"));
    await commitAll("base");
    await write(THREAD, thread("stashed"));
    await ok(["stash", "push"]);
    await write(THREAD, thread("committed"));
    await commitAll("other side");
    expect((await git(["stash", "pop"], alpha)).code).not.toBe(0);
    await expectReported();
  });

  test("markers committed in an otherwise clean checkout", async () => {
    await write(THREAD, thread(MARKED));
    await commitAll("markers");
    await ok(["push", "-q", "origin", "alpha"]);
    await expectReported();
    expect((await diagnose()).alphaRow).toContain("clean, synced, conflicted (1 file)");
  });

  test("a setext underline is not reported", async () => {
    await write("note.md", "Title\n=======\n\ntext\n");
    await commitAll("setext");
    const { alphaRow, summary, doctor, conflictLines } = await diagnose();
    expect(alphaRow).not.toContain("conflict");
    expect(summary).not.toContain("conflict");
    expect(conflictLines).toEqual([]);
    expect(doctor.outLines).toContain("OK    no conflicted files for 2 project worktrees");
  });

  // Root reads a mode-000 file, so the failure cannot be produced there.
  test.skipIf(process.getuid?.() === 0)("a file that cannot be read is reported as unchecked", async () => {
    await write("locked.md", "text\n");
    await commitAll("note");
    const locked = path.join(alpha, "locked.md");
    await chmod(locked, 0o000);
    try {
      const { status, doctor, alphaRow, betaRow, summary } = await diagnose();
      expect(status.code).toBe(0);
      expect(alphaRow).toContain("conflict check failed (");
      expect(betaRow).not.toContain("conflict");
      expect(summary).toContain("1 with conflict check failed");
      expect(summary).not.toContain("all clean");
      expect(doctor.code).toBe(1);
      expect(doctor.outLines.some((line) => line.startsWith("FAIL  alpha: could not check .agents for conflicted files ("))).toBe(true);
      expect(doctor.outLines.some((line) => line.startsWith("OK    no conflicted files"))).toBe(false);
      expect(doctor.outLines.at(-1)).toStartWith("doctor: FAIL");
    } finally {
      await chmod(locked, 0o644);
    }
  });
});
