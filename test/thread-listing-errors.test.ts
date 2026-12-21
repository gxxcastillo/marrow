import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { main } from "../src/cli";
import { hasThreadFiles, threadHealth } from "../src/thread-graph";
import { addProjectWorktree, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

let fx: Fixture;
let agents: string;
beforeEach(async () => {
  fx = await makeFixture();
  agents = await addProjectWorktree(fx, "proj");
});
afterEach(() => fx.cleanup());

// Measured on the pre-change tree: doctor throws the raw listing error (ENOTDIR, EACCES) and prints
// nothing, because the thread checks end each worktree's pass. The reorder must not change that.
async function doctorError(): Promise<string> {
  try {
    await captureLogs(() => main(["doctor", "--verbose"], fx.marrowHome, fx.toolRoot));
    return "no error";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err);
  }
}

test("doctor throws ENOTDIR when threads is a file", async () => {
  await writeFile(path.join(agents, "threads"), "x");
  expect(await doctorError()).toBe("ENOTDIR");
});

test("doctor throws EACCES when threads is unreadable", async () => {
  if (process.getuid?.() === 0) return;
  await mkdir(path.join(agents, "threads"));
  await chmod(path.join(agents, "threads"), 0o000);
  try {
    expect(await doctorError()).toBe("EACCES");
  } finally {
    await chmod(path.join(agents, "threads"), 0o755);
  }
});

// hasRecordFiles (from loadThreads) must agree with hasThreadFiles wherever both answer. ENOTDIR is
// the one legitimate difference: hasThreadFiles says false, loadThreads throws (covered above).
const ID = "aa111-first";
const cases: Array<[string, (dir: string) => Promise<void>, boolean]> = [
  ["missing dir", async () => {}, false],
  ["README only", async (d) => { await mkdir(d); await writeFile(path.join(d, "README.md"), "x"); }, false],
  ["only .tmp-*", async (d) => { await mkdir(d); await writeFile(path.join(d, ".tmp-a"), "x"); }, false],
  ["directory named like a record", async (d) => { await mkdir(path.join(d, `${ID}.md`), { recursive: true }); }, false],
  ["dangling symlink with valid id", async (d) => { await mkdir(d); await symlink(path.join(d, "nope"), path.join(d, `${ID}.md`)); }, true],
  ["valid record", async (d) => { await mkdir(d); await writeFile(path.join(d, `${ID}.md`), "x"); }, true],
];
for (const [name, setup, expected] of cases) {
  test(`hasRecordFiles matches hasThreadFiles: ${name}`, async () => {
    await setup(path.join(agents, "threads"));
    expect(await hasThreadFiles(agents)).toBe(expected);
    expect((await threadHealth(agents)).hasRecordFiles).toBe(expected);
  });
}

test("ENOTDIR: hasThreadFiles answers false, threadHealth throws", async () => {
  await writeFile(path.join(agents, "threads"), "x");
  expect(await hasThreadFiles(agents)).toBe(false);
  await expect(threadHealth(agents)).rejects.toMatchObject({ code: "ENOTDIR" });
});
