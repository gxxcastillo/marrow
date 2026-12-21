// Counts thread-directory listings and record reads per command at the fs boundary, by spying on
// node:fs/promises. The spy lives only in this suite; production code carries no counting hook.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { main } from "../src/cli";
import { addProjectWorktree, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";
import { seedThread } from "./thread-seed";

let fx: Fixture;
let agents: string;
beforeEach(async () => {
  fx = await makeFixture();
  agents = await addProjectWorktree(fx, "proj");
});
afterEach(() => fx.cleanup());

interface Counts { listings: number; reads: number }

async function measure(argv: string[]): Promise<Counts & { code: number; out: string[]; err: string[] }> {
  const dirs = path.join(realpathSync(agents), "threads");
  const lists = spyOn(fsp, "readdir");
  const reads = spyOn(fsp, "readFile");
  try {
    const r = await captureLogs(() => main(argv, fx.marrowHome, fx.toolRoot));
    // Normalise every spelling (relative, symlinked, trailing slash) so a second listing cannot hide.
    const norm = (p: unknown): string => {
      const abs = path.resolve(String(p));
      try { return realpathSync(abs); } catch { return abs; }
    };
    const listings = lists.mock.calls.filter(([p]) => norm(p) === dirs).length;
    const underDir = lists.mock.calls.filter(([p]) => norm(p).startsWith(dirs)).length;
    expect(underDir).toBe(listings);
    const recordReads = reads.mock.calls.filter(([p]) => norm(p).startsWith(`${dirs}${path.sep}`)).length;
    return { listings, reads: recordReads, code: r.code, out: r.outLines, err: r.errLines };
  } finally {
    lists.mockRestore();
    reads.mockRestore();
  }
}

// README, two valid records, a malformed record, a valid-looking symlink (its target's id
// differs, so it is an invalid record, not silently skipped), a reserved temp
// directory and a file whose name is not an id. Four validly named candidates in all.
async function seedFixture(): Promise<void> {
  await seedThread(agents, "aa111-first");
  await seedThread(agents, "bb222-second", "second", { userBlocker: "need a key" });
  const dir = path.join(agents, "threads");
  await writeFile(path.join(dir, "cc333-broken.md"), "not a record\n");
  await symlink(path.join(dir, "aa111-first.md"), path.join(dir, "dd444-link.md"));
  await writeFile(path.join(dir, "README.md"), "# threads\n");
  await mkdir(path.join(dir, ".tmp-leftover"));
}

const CANDIDATES = 4; // aa111-first, bb222-second, cc333-broken, dd444-link

describe("thread load counts", () => {
  test("each command lists threads/ once and reads each validly named record once", async () => {
    await seedFixture();
    const cases: Array<[string[], number]> = [
      [["status"], 1],
      [["doctor", "--verbose"], 1],
      [["refresh", "proj", "--dry-run"], 1],
      [["thread", "list", "--project", "proj"], 1],
      [["thread", "list", "--ready", "--project", "proj"], 1],
    ];
    for (const [argv, listings] of cases) {
      const m = await measure(argv);
      expect({ argv, listings: m.listings }).toEqual({ argv, listings });
      expect(m.reads).toBe(argv[0] === "refresh" ? 0 : CANDIDATES);
    }
  });

  // A live refresh lists once to decide whether the block changes and again when writeReadme
  // renders what it persists. The two phases are separate; refresh reads no records.
  test("a live refresh that rewrites the block lists twice and reads no records", async () => {
    await seedFixture();
    const m = await measure(["refresh", "proj"]);
    expect(m.listings).toBe(2);
    expect(m.reads).toBe(0);
  });

  test("an absent threads/ directory costs one failed listing and no reads", async () => {
    for (const argv of [["status"], ["doctor"], ["thread", "list", "--project", "proj"]]) {
      const m = await measure(argv);
      expect({ argv, listings: m.listings, reads: m.reads }).toEqual({ argv, listings: 1, reads: 0 });
    }
  });

  test("doctor keeps its findings and the ready-thread hint from one listing", async () => {
    await seedFixture();
    const m = await measure(["doctor", "--verbose"]);
    const warn = m.out.find((l) => l.includes("proj: threads/ has"));
    expect(warn).toContain("3 invalid thread records (threads/README.md, threads/cc333-broken.md, threads/dd444-link.md)");
    expect(warn).toContain("1 leftover temp file (.tmp-leftover)");
    const refreshed = await measure(["refresh", "proj"]);
    expect(refreshed.code).toBe(0);
    const readme = await Bun.file(path.join(agents, "README.md")).text();
    expect(readme).toContain("marrow thread list --ready");
    const after = await measure(["doctor", "--verbose"]);
    expect(after.out).toContain("OK    working-memory block current for 1 project worktree");
  });

  test("status reports the user blocker and invalid records from one listing", async () => {
    await seedFixture();
    const m = await measure(["status"]);
    expect(m.listings).toBe(1);
    const text = m.out.join("\n");
    expect(text).toContain("need a key");
    expect(text).toContain("3 invalid thread records");
  });

  test("an edit between commands shows on the next invocation", async () => {
    await seedFixture();
    const before = await measure(["doctor"]);
    expect(before.out.join("\n")).toContain("cc333-broken.md");
    await writeFile(path.join(agents, "threads", "cc333-broken.md"), "still not a record\n");
    await rm(path.join(agents, "threads", ".tmp-leftover"), { recursive: true });
    await rm(path.join(agents, "threads", "README.md"));
    await rm(path.join(agents, "threads", "cc333-broken.md"));
    await rm(path.join(agents, "threads", "dd444-link.md"));
    const after = await measure(["doctor"]);
    expect(after.out.join("\n")).not.toContain("threads/ has");
  });
});
