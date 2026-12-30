import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { syncCommand } from "../src/commands/sync";
import { git } from "../src/git";
import { addProjectWorktree, makeFixture, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

let fx: Fixture;
let alpha: string;

async function ok(args: string[], cwd = alpha): Promise<string> {
  const res = await git(args, cwd);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

const file = (name: string) => path.join(alpha, name);
const sync = () => captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));

// `private/` and `local*.md` are ignored here, and the other machine force-adds files there.
beforeEach(async () => {
  fx = await makeFixture();
  alpha = await addProjectWorktree(fx, "alpha");
  await Bun.write(file(".gitignore"), "private/\nlocal*.md\n");
  await ok(["add", "-A"]);
  await ok(["commit", "-q", "-m", "ignore"]);
  await ok(["push", "-q", "origin", "alpha"]);
  const other = path.join(fx.root, "other");
  await ok(["clone", "-q", "-b", "alpha", fx.bareOrigin, other], fx.root);
  await setTestIdentity(other);
  for (const name of ["private/a b.md", "local[1].md", "shared.md"]) await Bun.write(path.join(other, name), "remote\n");
  await ok(["add", "-f", "-A"], other);
  await ok(["commit", "-q", "-m", "remote"], other);
  await ok(["push", "-q", "origin", "alpha"], other);
});

afterEach(() => fx.cleanup());

describe("sync does not pull over a local ignored file", () => {
  for (const state of ["clean", "dirty", "diverged"]) {
    test(`in a ${state} checkout, and prints no manual steps`, async () => {
      await Bun.write(file("private/a b.md"), "mine\n");
      await Bun.write(file("local[1].md"), "mine\n");
      await Bun.write(file("local1.md"), "unrelated\n");
      if (state !== "clean") await Bun.write(file("work.md"), "work\n");
      if (state === "diverged") {
        await ok(["add", "-A"]);
        await ok(["commit", "-q", "-m", "work"]);
      }
      const head = await ok(["rev-parse", "HEAD"]);
      const res = await sync();
      const err = res.errLines.join("\n");
      expect(res.code).toBe(1);
      expect(err).toContain("local copies, so nothing was committed or pulled:\n  local[1].md\n  private/a b.md\nIn ");
      expect(err).not.toContain("git merge");
      expect(err).not.toContain("git pull --no-rebase");
      expect(await ok(["rev-parse", "HEAD"])).toBe(head);
      expect(await Bun.file(file("private/a b.md")).text()).toBe("mine\n");
      expect(await Bun.file(file("local[1].md")).text()).toBe("mine\n");
    });
  }

  test("and fast-forwards when no local file is in the way", async () => {
    await Bun.write(file("local1.md"), "unrelated\n");
    const res = await sync();
    expect(res.code).toBe(0);
    expect(res.outLines).toContain("alpha: fast-forwarded");
    expect(await Bun.file(file("private/a b.md")).text()).toBe("remote\n");
    expect(await Bun.file(file("local1.md")).text()).toBe("unrelated\n");
  });
});
