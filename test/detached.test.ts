import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { detachCommand } from "../src/commands/detach";
import { doctorCommand } from "../src/commands/doctor";
import { grepCommand } from "../src/commands/grep";
import { refreshCommand } from "../src/commands/refresh";
import { statusCommand } from "../src/commands/status";
import { syncCommand } from "../src/commands/sync";
import { git } from "../src/git";
import { addProjectWorktree, deleteWorktreeDir, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

let fx: Fixture;
let alpha: string;

async function ok(args: string[]): Promise<string> {
  const res = await git(args, alpha);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

async function commit(content: string): Promise<void> {
  await Bun.write(path.join(alpha, "note.md"), content);
  await ok(["add", "-A"]);
  await ok(["commit", "-q", "-m", content.trim()]);
}

// The branch differs from the directory name, as a project id can.
beforeEach(async () => {
  fx = await makeFixture();
  alpha = await addProjectWorktree(fx, "checkout", "alpha");
});

afterEach(() => fx.cleanup());

async function stopRebase(): Promise<void> {
  await ok(["checkout", "-q", "-b", "side"]);
  await commit("side\n");
  await ok(["checkout", "-q", "alpha"]);
  await commit("mine\n");
  expect((await git(["rebase", "side"], alpha)).code).not.toBe(0);
  // Resolved on disk, so nothing but the missing branch marks it as unfinished.
  await Bun.write(path.join(alpha, "note.md"), "merged\n");
}

const sync = (targets: string[] = []) => captureLogs(() => syncCommand(targets, {}, fx.marrowHome));

describe("a memory checkout with no branch checked out", () => {
  test("in a stopped rebase is reported by sync, and other projects still sync", async () => {
    await stopRebase();
    const beta = await addProjectWorktree(fx, "beta");
    await Bun.write(path.join(beta, "new.md"), "new\n");
    const head = await ok(["rev-parse", "HEAD"]);

    const all = await sync();
    expect(all.code).toBe(1);
    expect(all.errLines.join("\n")).toContain("checkout: ERROR a rebase of alpha is stopped at");
    expect(all.errLines.join("\n")).toContain("rebase --abort");
    expect(all.outLines).toContain("beta: committed (1 change(s))");
    for (const name of ["alpha", "checkout"]) {
      const named = await sync([name]);
      expect(named.code).toBe(1);
      expect(named.errLines.join("\n")).toContain("a rebase of alpha is stopped");
      expect(named.errLines.join("\n")).not.toContain("unknown project");
    }
    expect((await sync(["beta"])).code).toBe(0);
    expect(await ok(["rev-parse", "HEAD"])).toBe(head);

    await ok(["rebase", "--abort"]);
    expect((await sync()).code).toBe(0);
  });

  test("is shown by status and fails doctor, even as the only project", async () => {
    await stopRebase();
    const status = await captureLogs(() => statusCommand(fx.marrowHome));
    const out = status.outLines.join("\n");
    expect(status.code).toBe(0);
    expect(status.outLines[0]).toBe("1 project: 1 with no branch checked out");
    expect(out).toContain("checkout: a rebase of alpha is stopped");
    expect(out).not.toContain("No projects attached");
    // `side` is a stray branch; alpha is checked out here and is not called unattached.
    expect(status.outLines).not.toContain("  alpha");

    const doctor = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
    expect(doctor.code).toBe(1);
    expect(doctor.outLines.some((line) => line.startsWith("FAIL  checkout: a rebase of alpha is stopped"))).toBe(true);
  });

  test("outside a rebase says to switch back to the branch", async () => {
    await ok(["checkout", "-q", "--detach"]);
    const res = await sync();
    expect(res.code).toBe(1);
    expect(res.errLines.join("\n")).toContain("switch <branch>");
  });

  test("is refused by refresh and detach, which leave its files alone", async () => {
    await stopRebase();
    const before = await Bun.file(path.join(alpha, "README.md")).text();
    const refresh = await captureLogs(() => refreshCommand([], {}, fx.marrowHome, fx.toolRoot));
    expect(refresh.code).toBe(1);
    expect(refresh.errLines.join("\n")).toContain("a rebase of alpha is stopped");
    const detach = await captureLogs(() => detachCommand("alpha", {}, fx.marrowHome));
    expect(detach.code).toBe(1);
    expect(detach.errLines.join("\n")).toContain("marrow detach: a rebase of alpha is stopped");
    expect(await Bun.file(path.join(alpha, "README.md")).text()).toBe(before);
  });

  test("is still searched by grep", async () => {
    await stopRebase();
    expect((await captureLogs(() => grepCommand("merged", ["-q"], fx.marrowHome))).code).toBe(0);
  });

  test("whose directory is gone is reported without crashing", async () => {
    await ok(["checkout", "-q", "--detach"]);
    await deleteWorktreeDir(alpha);
    const res = await sync();
    expect(res.code).toBe(1);
    expect(res.errLines.join("\n")).toContain("worktree directory missing");
    expect((await captureLogs(() => statusCommand(fx.marrowHome))).code).toBe(0);
  });
});
