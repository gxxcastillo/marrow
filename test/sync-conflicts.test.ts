import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { syncCommand } from "../src/commands/sync";
import { conflictedFiles, hasConflictMarkers } from "../src/conflicts";
import { shellQuote } from "../src/format";
import { dirtyCount, git } from "../src/git";
import type { SyncHooks } from "../src/sync-conflicts";
import { addProjectWorktree, makeFixture, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs, listFilesRecursive } from "./helpers";

const MARKED = "<<<<<<< Updated upstream\nours\n=======\ntheirs\n>>>>>>> Stashed changes\n";
const THREAD = "threads/ab123-example.md";
const thread = (body: string) => `---\nid: ab123-example\n---\n\n${body}\n`;

let fx: Fixture;
let alpha: string;
let beta: string;

beforeEach(async () => {
  fx = await makeFixture();
  alpha = await addProjectWorktree(fx, "alpha");
  beta = await addProjectWorktree(fx, "beta");
});

afterEach(async () => {
  await fx.cleanup();
});

async function ok(args: string[], cwd: string): Promise<string> {
  const res = await git(args, cwd);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

const write = (file: string, content: string) => Bun.write(path.join(alpha, file), content);

async function commitAll(message: string): Promise<void> {
  await ok(["add", "-A"], alpha);
  await ok(["commit", "-q", "-m", message], alpha);
}

// Commits `file`, stashes an edit of it, and commits again, so that popping conflicts.
async function stashForConflict(file: string, base: string, stashed: string, committed: string | null): Promise<void> {
  await write(file, base);
  await commitAll("base");
  await write(file, stashed);
  await ok(["stash", "push"], alpha);
  if (committed === null) await rm(path.join(alpha, file));
  else await write(file, committed);
  await commitAll("other side");
}

async function popConflicting(): Promise<void> {
  expect((await git(["stash", "pop"], alpha)).code).not.toBe(0);
}

async function conflictedStashPop(file: string, base: string, stashed: string, committed: string | null): Promise<void> {
  await stashForConflict(file, base, stashed, committed);
  await popConflicting();
}

async function advanceOrigin(): Promise<void> {
  const tmp = path.join(fx.root, "other-machine");
  await ok(["clone", "-q", "-b", "alpha", fx.bareOrigin, tmp], fx.root);
  await setTestIdentity(tmp);
  await Bun.write(path.join(tmp, "remote.md"), "remote\n");
  await ok(["add", "-A"], tmp);
  await ok(["commit", "-q", "-m", "remote"], tmp);
  await ok(["push", "-q", "origin", "alpha"], tmp);
}

// Nothing here refreshes the index, so its bytes can be compared too.
async function snapshot() {
  const index = await ok(["rev-parse", "--path-format=absolute", "--git-path", "index"], alpha);
  const files: Record<string, string> = {};
  for (const name of await listFilesRecursive(alpha, [".git"])) {
    files[name] = Buffer.from(await Bun.file(path.join(alpha, name)).bytes()).toString("base64");
  }
  return {
    head: await ok(["rev-parse", "HEAD"], alpha),
    stash: await ok(["stash", "list"], alpha),
    index: Buffer.from(await Bun.file(index).bytes()).toString("base64"),
    files,
  };
}

// The indented block under the refusal's first line.
function listedFiles(message: string): string[] {
  const lines = message.split("\n").slice(1);
  return lines.slice(0, lines.findIndex((line) => !line.startsWith("  "))).map((line) => line.trim());
}

// Syncs alpha and a dirty beta: alpha is refused untouched, and beta is still committed and pushed.
async function expectRefusal(named: string[]): Promise<string> {
  await Bun.write(path.join(beta, "note.md"), "note\n");
  const before = await snapshot();
  const { code, outLines, errLines } = await captureLogs(() => syncCommand(["alpha", "beta"], {}, fx.marrowHome));
  expect(code).toBe(1);
  expect(await snapshot()).toEqual(before);
  expect(await dirtyCount(beta)).toBe(0);
  expect(await ok(["rev-parse", "origin/beta"], beta)).toBe(await ok(["rev-parse", "HEAD"], beta));
  expect(outLines).toContain("push: ok");
  const errors = errLines.filter((line) => line.startsWith("alpha: ERROR "));
  expect(errors).toHaveLength(1);
  expect(listedFiles(errors[0])).toEqual(named);
  expect(errors[0]).toContain("Then re-run: marrow sync alpha");
  return errors[0];
}

async function expectCommitted(): Promise<void> {
  const before = await ok(["rev-parse", "HEAD"], alpha);
  const { code, errLines } = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome));
  expect(errLines.filter((line) => line.includes("ERROR"))).toEqual([]);
  expect(code).toBe(0);
  expect(await ok(["rev-parse", "HEAD"], alpha)).not.toBe(before);
}

describe("sync refuses a conflicted checkout", () => {
  test("after a conflicted stash pop in a thread file", async () => {
    await mkdir(path.join(alpha, "threads"));
    await conflictedStashPop(THREAD, thread("base"), thread("stashed"), thread("committed"));
    const message = await expectRefusal([THREAD]);
    expect(message).toContain("git stash list");
    expect(message).toContain("To keep a quoted marker example, indent its lines.");
  });

  test("naming where untracked files that the pop did not restore are", async () => {
    await write("note.md", "base\n");
    await commitAll("base");
    await write("note.md", "stashed\n");
    await write("untracked.md", "only in the stash\n");
    await ok(["stash", "push", "--include-untracked"], alpha);
    await write("note.md", "committed\n");
    await commitAll("other side");
    await write("untracked.md", "written since\n");
    await popConflicting();

    const message = await expectRefusal(["note.md"]);
    expect(message).toContain("git ls-tree -r --name-only 'stash@{0}^3'");
    expect(message).toContain("git show 'stash@{0}^3:<path>'");
    expect(await ok(["ls-tree", "-r", "--name-only", "stash@{0}^3"], alpha)).toBe("untracked.md");
    expect(await ok(["show", "stash@{0}^3:untracked.md"], alpha)).toBe("only in the stash");
    expect(await Bun.file(path.join(alpha, "untracked.md")).text()).toBe("written since\n");
  });

  test("with an unmerged non-Markdown path that has no marker lines", async () => {
    await conflictedStashPop("data.json", "{}\n", '{"a":1}\n', null);
    expect(await Bun.file(path.join(alpha, "data.json")).text()).not.toContain("<<<<<<<");
    await expectRefusal(["data.json"]);
  });

  test("with staged marker-only Markdown and no unmerged entries", async () => {
    await write("note.md", MARKED);
    await ok(["add", "note.md"], alpha);
    expect(await ok(["ls-files", "-u"], alpha)).toBe("");
    await expectRefusal(["note.md"]);
  });

  test.each([
    ["repaired", "repaired\n"],
    ["deleted", null],
  ])("when the markers are only staged and the file on disk was %s", async (_, onDisk) => {
    await write("note.md", MARKED);
    await ok(["add", "note.md"], alpha);
    if (onDisk === null) await rm(path.join(alpha, "note.md"));
    else await write("note.md", onDisk);
    await expectRefusal(["note.md"]);
  });

  test("with markers in root current-state.md and in a nested memory file", async () => {
    await write("current-state.md", MARKED);
    await commitAll("markers committed by an older marrow");
    await mkdir(path.join(alpha, "plans", "deep"), { recursive: true });
    await write("plans/deep/a plan é.md", MARKED);
    await expectRefusal(["current-state.md", "plans/deep/a plan é.md"]);
  });

  test("with markers committed in an otherwise clean checkout that is behind origin", async () => {
    await write("current-state.md", MARKED);
    await commitAll("markers");
    await ok(["push", "-q", "origin", "alpha"], alpha);
    await advanceOrigin();
    const message = await expectRefusal(["current-state.md"]);
    expect(message).toContain(`fix may already be there. To take it:\n  cd ${shellQuote(await realpath(alpha))}\n  git merge --ff-only origin/alpha\n`);
    expect(await Bun.file(path.join(alpha, "remote.md")).exists()).toBe(false);
  });

  test("and behind origin, without printing the stash steps", async () => {
    await conflictedStashPop("note.md", "base\n", "stashed\n", "committed\n");
    await ok(["push", "-q", "origin", "alpha"], alpha);
    await advanceOrigin();
    const message = await expectRefusal(["note.md"]);
    expect(message).not.toContain("git stash push");
    expect(message).not.toContain("reconcile manually");
    expect(message).not.toContain("git merge --ff-only");
    expect(await ok(["rev-list", "--count", "HEAD..origin/alpha"], alpha)).toBe("1");
  });

  test("and still sends the commits its branch already holds", async () => {
    await write("note.md", MARKED);
    await commitAll("markers");
    await expectRefusal(["note.md"]);
    expect(await ok(["rev-parse", "origin/alpha"], alpha)).toBe(await ok(["rev-parse", "HEAD"], alpha));
  });

  test("on a branch with no commits", async () => {
    await ok(["checkout", "-q", "--orphan", "unborn"], alpha);
    await write("note.md", MARKED);
    await ok(["add", "note.md"], alpha);
    await write("note.md", "repaired\n");
    expect(await conflictedFiles(alpha)).toEqual(["note.md"]);
  });
});

describe("sync refuses a conflict that appears after its first check", () => {
  async function syncAlpha(hooks: SyncHooks = {}) {
    const head = await ok(["rev-parse", "HEAD"], alpha);
    const { code, errLines } = await captureLogs(() => syncCommand(["alpha"], {}, fx.marrowHome, hooks));
    expect(code).toBe(1);
    expect(await ok(["rev-parse", "HEAD"], alpha)).toBe(head);
    const errors = errLines.filter((line) => line.startsWith("alpha: ERROR "));
    expect(errors).toHaveLength(1);
    return errors[0];
  }

  test("from a stash pop before the files are staged", async () => {
    await stashForConflict("note.md", "base\n", "stashed\n", "committed\n");
    await write("new.md", "new\n");
    const message = await syncAlpha({ beforeRecheck: popConflicting });
    expect(message).toContain("so nothing was committed. Conflicted files:");
    expect(message).not.toContain("left staged");
    expect(listedFiles(message)).toEqual(["note.md"]);
    expect(await ok(["diff", "--cached", "--name-only", "--diff-filter=A"], alpha)).toBe("");
  });

  test("from marker lines written during the add, leaving the changes staged", async () => {
    await write("new.md", "new\n");
    const message = await syncAlpha({ beforeAdd: async () => void (await write("note.md", MARKED)) });
    expect(message).toContain("nothing was committed; changes are left staged");
    expect(listedFiles(message)).toEqual(["note.md"]);
    expect(await ok(["diff", "--cached", "--name-only"], alpha)).toBe("new.md\nnote.md");
    expect(listedFiles(await syncAlpha())).toEqual(["note.md"]);
  });

  test("from a stash pop without marker lines during the add, which stays unmerged", async () => {
    await stashForConflict("data.json", "{}\n", '{"a":1}\n', null);
    await write("new.md", "new\n");
    const message = await syncAlpha({ beforeAdd: popConflicting });
    expect(message).toContain("changes are left staged");
    expect(listedFiles(message)).toEqual(["data.json"]);
    expect(await ok(["ls-files", "-u"], alpha)).toContain("data.json");
    expect(listedFiles(await syncAlpha())).toEqual(["data.json"]);
  });

  test("but not a conflict resolved by hand before the sync", async () => {
    await conflictedStashPop("note.md", "base\n", "stashed\n", "committed\n");
    await write("note.md", "resolved\n");
    await ok(["add", "note.md"], alpha);
    await expectCommitted();
  });
});

describe("a failed conflict check", () => {
  test("names the project and the next step, and other targets proceed", async () => {
    await write("locked.md", "text\n");
    await chmod(path.join(alpha, "locked.md"), 0o000);
    await Bun.write(path.join(beta, "note.md"), "note\n");
    const head = await ok(["rev-parse", "HEAD"], alpha);
    const { code, errLines } = await captureLogs(() => syncCommand(["alpha", "beta"], {}, fx.marrowHome));
    expect(code).toBe(1);
    const error = errLines.find((line) => line.startsWith("alpha: ERROR "));
    expect(error).toContain("alpha: the conflict check failed, so nothing was committed or pulled: ");
    expect(error).toContain("EACCES");
    expect(error).toContain("Fix that cause, then re-run: marrow sync alpha");
    expect(await ok(["rev-parse", "HEAD"], alpha)).toBe(head);
    expect(await ok(["diff", "--cached", "--name-only"], alpha)).toBe("");
    expect(await dirtyCount(beta)).toBe(0);
  });
});

describe("sync commits what is not conflicted", () => {
  test("Markdown with a setext underline", async () => {
    await write("note.md", "Title\n=======\n\ntext\n");
    await expectCommitted();
  });

  test("a repair of committed markers that is not yet staged", async () => {
    await write("note.md", MARKED);
    await commitAll("markers");
    await write("note.md", "repaired\n");
    await expectCommitted();
  });

  test("marker lines in ignored files, non-Markdown files and symlink targets", async () => {
    await write(".gitignore", "scratch.md\n");
    await write("scratch.md", MARKED);
    await write("patch.txt", MARKED);
    const outside = path.join(fx.root, "outside.md");
    await Bun.write(outside, MARKED);
    await symlink(outside, path.join(alpha, "link.md"));
    await expectCommitted();
  });
});

describe("hasConflictMarkers", () => {
  test.each([
    ["merge style", MARKED],
    ["CRLF", MARKED.replaceAll("\n", "\r\n")],
    ["diff3 style", "<<<<<<< a\nours\n||||||| base\nwas\n=======\ntheirs\n>>>>>>> b\n"],
    ["inside a code fence", "```\n" + MARKED + "```\n"],
    ["after a byte order mark", new TextEncoder().encode("\uFEFF" + MARKED)],
  ])("finds %s", (_, content) => {
    expect(hasConflictMarkers(content)).toBe(true);
  });

  test.each([
    ["a lone separator", "Title\n=======\n"],
    ["indented markers", MARKED.replace(/^/gm, "    ")],
    ["markers out of order", ">>>>>>> b\n=======\n<<<<<<< a\n"],
    ["an opener and closer alone", "<<<<<<< a\n>>>>>>> b\n"],
    ["markers in mid-line", "x <<<<<<< a\ny =======\nz >>>>>>> b\n"],
  ])("ignores %s", (_, content) => {
    expect(hasConflictMarkers(content)).toBe(false);
  });
});
