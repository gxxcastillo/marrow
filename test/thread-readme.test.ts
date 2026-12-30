// The README persistence block a project's first thread updates (spec/cli.md -> thread -> Write protocol).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { main } from "../src/cli";
import { attachCommand } from "../src/commands/attach";
import { loadThreads } from "../src/thread-graph";
import { createThread, type StoreEnv, type WriteHooks, type WriteResult } from "../src/thread-store";
import { makeFixture, makeProjectRepo, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

const HINT = "marrow thread list --ready";

let fx: Fixture;
let projectDir: string;
let agents: string;
let readmePath: string;

beforeEach(async () => {
  fx = await makeFixture();
  projectDir = await makeProjectRepo(fx, "alpha", "ignored");
  await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
  agents = path.join(projectDir, ".agents");
  await setTestIdentity(agents);
  readmePath = path.join(agents, "README.md");
});
afterEach(() => fx.cleanup());

const run = (...argv: string[]) => captureLogs(() => main(argv, fx.marrowHome, fx.toolRoot));
const create = (title: string) => run("thread", "create", title, "--project", "alpha");
const readme = () => readFile(readmePath, "utf8");
const count = (text: string, part: string) => text.split(part).length - 1;
const temps = async () => (await readdir(path.join(agents, "threads"))).filter((n) => n.startsWith(".tmp-"));
const store = (hooks?: WriteHooks): StoreEnv => ({ agentsPath: agents, readme: { toolRoot: fx.toolRoot, project: "alpha", branch: "alpha" }, hooks });

describe("the first thread and the README block", () => {
  test("the first create adds the hint, doctor stays quiet, and the second create leaves the README alone", async () => {
    expect(await readme()).not.toContain(HINT);
    const first = await create("First piece of work");
    expect(first.code).toBe(0);
    expect(first.errLines).toEqual([]);
    const after = await readme();
    expect(count(after, HINT)).toBe(1);
    expect(count(after, "## Marrow")).toBe(1);
    expect(await temps()).toEqual([]);

    const doctor = await run("doctor");
    expect([...doctor.outLines, ...doctor.errLines].join("\n")).not.toContain("stale marrow working-memory block");

    expect((await create("Second piece of work")).code).toBe(0);
    expect(await readme()).toBe(after);
  });

  test("a README with no recognized block is left byte-equal", async () => {
    const own = "# Mine\n\n## Marrow\n\nMy own notes, not the managed block.\n";
    await writeFile(readmePath, own);
    const r = await create("First piece of work");
    expect(r.code).toBe(0);
    expect(r.errLines).toEqual([]);
    expect(await readme()).toBe(own);
  });

  test("a missing README is not created", async () => {
    await rm(readmePath);
    expect((await create("First piece of work")).code).toBe(0);
    expect(existsSync(readmePath)).toBe(false);
  });

  test("lines added under the block survive beside the added hint, with no warning", async () => {
    await writeFile(readmePath, `${await readme()}\n- staging DB is db2\n`);
    const r = await create("First piece of work");
    expect(r.code).toBe(0);
    expect(r.errLines).toEqual([]);
    expect(await readme()).toEndWith(`${HINT}\`.\n\n- staging DB is db2\n`);
  });

  test("an edited or older block is left byte-equal for refresh", async () => {
    const own = (await readme()).replace("not a wrap-up chore", "not an afterthought");
    await writeFile(readmePath, own);
    const r = await create("First piece of work");
    expect(r.errLines).toEqual([]);
    expect(await readme()).toBe(own);
  });

  test("trailing blank lines do not count as an edit", async () => {
    await writeFile(readmePath, `${await readme()}\n\n`);
    expect((await create("First piece of work")).code).toBe(0);
    expect(await readme()).toContain(HINT);
  });

  test("a README saved during the update is kept, with one WARN", async () => {
    const saved = `${await readme()}\n- saved from an editor\n`;
    const r = await createThread(store({
      writeFile: async (file, text, flag) => {
        await writeFile(file, text, { flag });
        if (path.basename(file).startsWith(".tmp-README-")) await writeFile(readmePath, saved);
      },
    }), { title: "First piece of work" });
    expect(r).toMatchObject({ ok: true, warnings: [expect.stringContaining("changed during the update")] });
    expect(r.ok && r.warnings).toHaveLength(1);
    expect(await readme()).toBe(saved);
    expect(await temps()).toEqual([]);
    expect((await loadThreads(agents)).records.size).toBe(1);
  });

  test("the README keeps its mode", async () => {
    await chmod(readmePath, 0o600);
    expect((await create("First piece of work")).code).toBe(0);
    expect(await readme()).toContain(HINT);
    expect((await stat(readmePath)).mode & 0o7777).toBe(0o600);
  });

  test("a symlinked README stays a link", async () => {
    const real = path.join(agents, "notes.md");
    await rename(readmePath, real);
    await symlink("notes.md", readmePath);
    expect((await create("First piece of work")).code).toBe(0);
    expect((await lstat(readmePath)).isSymbolicLink()).toBe(true);
    expect(await readFile(real, "utf8")).toContain(HINT);
  });

  test("a README that cannot be replaced keeps its bytes; the thread stays with exit 0 and one WARN", async () => {
    // threads/ and .gitignore exist, so only the rename into .agents/ itself needs write access there.
    await mkdir(path.join(agents, "threads"), { recursive: true });
    await writeFile(path.join(agents, ".gitignore"), "/threads/.tmp-*\n");
    const before = await readme();
    await chmod(agents, 0o555);
    let r;
    try {
      r = await create("First piece of work");
    } finally {
      await chmod(agents, 0o755);
    }
    expect(r.code).toBe(0);
    expect(r.outLines).toHaveLength(1);
    expect(r.errLines).toHaveLength(1);
    expect(r.errLines[0]).toContain("WARN");
    expect(r.errLines[0]).toContain("`marrow refresh alpha`");
    expect(await readme()).toBe(before);
    const id = r.outLines[0].replace("created alpha#", "");
    expect(existsSync(path.join(agents, "threads", `${id}.md`))).toBe(true);
    expect(await temps()).toEqual([]);
  });

  test("a half-written README temp is removed and the README keeps its bytes", async () => {
    const before = await readme();
    const r = await createThread(store({
      writeFile: async (file, text, flag) => {
        if (!path.basename(file).startsWith(".tmp-README-")) return writeFile(file, text, { flag });
        await writeFile(file, text.slice(0, 20), { flag });
        throw new Error("disk full");
      },
    }), { title: "First piece of work" });
    expect(r).toMatchObject({ ok: true, warnings: [expect.stringContaining("disk full")] });
    expect(r.ok && r.warnings).toHaveLength(1);
    expect(await readme()).toBe(before);
    expect(await temps()).toEqual([]);
    expect((await loadThreads(agents)).records.size).toBe(1);
  });

  test("an overlapping first create is refused while the README is updated, then succeeds", async () => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = createThread(store({
      writeFile: async (file, text, flag) => {
        if (path.basename(file).startsWith(".tmp-README-")) {
          reached.resolve();
          await release.promise;
        }
        await writeFile(file, text, { flag });
      },
    }), { title: "First writer" });

    let refused: WriteResult;
    try {
      // Racing `first` keeps a create that never reaches the README write from hanging the test.
      await Promise.race([reached.promise, first.then(() => { throw new Error("the README update was not reached"); })]);
      refused = await createThread(store(), { title: "Second writer" });
    } finally {
      release.resolve();
    }
    expect(refused).toMatchObject({ ok: false, code: 1, messages: [expect.stringContaining("writer lock held")] });
    expect(await first).toMatchObject({ ok: true, warnings: [] });

    const after = await readme();
    expect(await createThread(store(), { title: "Second writer" })).toMatchObject({ ok: true, warnings: [] });
    expect((await loadThreads(agents)).records.size).toBe(2);
    expect(count(after, "## Marrow")).toBe(1);
    expect(count(after, HINT)).toBe(1);
    expect(await readme()).toBe(after);
  });
});
