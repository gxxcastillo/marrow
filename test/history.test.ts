import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { main } from "../src/cli";
import { git, vaultDir } from "../src/git";
import { addProjectWorktree, addUnattachedBranch, deleteWorktreeDir, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

describe("history", () => {
  let fx: Fixture;
  let agents: string;

  beforeEach(async () => {
    fx = await makeFixture();
    agents = await addProjectWorktree(fx, "alpha");
    await git(["config", "core.quotePath", "true"], agents);
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  async function run(args: string[], cwd = agents): Promise<{ code: number; out: string; err: string }> {
    const res = await captureLogs(() => main(["history", ...args], fx.marrowHome, fx.toolRoot, cwd));
    return { code: res.code, out: res.outLines.join("\n"), err: res.errLines.join("\n") };
  }

  async function must(args: string[]): Promise<void> {
    const res = await git(args, agents);
    if (res.code !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  }

  async function commit(files: Record<string, string | null>): Promise<void> {
    for (const [name, content] of Object.entries(files)) {
      if (content === null) await rm(path.join(agents, name));
      else await Bun.write(path.join(agents, name), content);
    }
    await must(["add", "-A"]);
    await must(["commit", "-q", "-m", "change"]);
  }

  // Runs each printed command through a real shell, as a user pasting it would.
  async function contents(out: string): Promise<string[]> {
    const commands = [...out.matchAll(/^ {2}\d{4}-\d\d-\d\d {2}[0-9a-f]{12,} {2}(.+)$/gm)].map((m) => m[1]);
    return Promise.all(
      commands.map(async (command) => {
        const proc = Bun.spawn(["sh", "-c", command], { cwd: fx.root, stdout: "pipe" });
        const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await new Response(proc.stdout).arrayBuffer());
        expect(await proc.exited).toBe(0);
        return text;
      }),
    );
  }

  test("lists every version of a deleted file and returns the original bytes", async () => {
    const first = "﻿  first\r\n\r\n";
    await commit({ "notes/Old Plan's.md": first });
    await commit({ "notes/Old Plan's.md": "second, no newline" });
    await commit({ "notes/Old Plan's.md": null });

    const { code, out } = await run(["old plan"]);
    expect(code).toBe(0);
    expect(out).toMatch(/^notes\/Old Plan's\.md {2}\(not in the current tip; removed in \d{4}-\d\d-\d\d [0-9a-f]{12,}\)$/m);
    expect(await contents(out)).toEqual(["second, no newline", first]);
  });

  test("keeps both lives of a deleted and recreated file", async () => {
    await commit({ "idea.md": "one\n" });
    await commit({ "idea.md": null });
    await commit({ "idea.md": "two\n" });

    const { out } = await run(["idea"]);
    expect(out).toContain("idea.md  (current)");
    expect(await contents(out)).toEqual(["two\n", "one\n"]);
  });

  test("follows earlier names from the new name and points forward from the old one", async () => {
    const body = "line\n".repeat(20);
    await commit({ "draft.md": body });
    await rename(path.join(agents, "draft.md"), path.join(agents, "final.md"));
    await commit({});

    const fromNew = await run(["final"]);
    expect(fromNew.out).toContain("final.md  (current; renamed from draft.md in ");
    expect(fromNew.out).toMatch(/^draft\.md {2}\(not in the current tip; renamed to final\.md in /m);
    const fromOld = await run(["draft"]);
    expect(fromOld.out).toContain("renamed to final.md");
    expect(fromOld.out).not.toContain("(current");
  });

  test("includes side-branch versions and content written while resolving a merge", async () => {
    await commit({ "merged.md": "base\n" });
    await must(["switch", "-q", "-c", "side"]);
    await commit({ "merged.md": "side\n", "gone.md": "side only\n" });
    await commit({ "gone.md": null });
    await must(["switch", "-q", "alpha"]);
    await commit({ "merged.md": "main\n" });
    expect((await git(["merge", "side"], agents)).code).not.toBe(0);
    await commit({ "merged.md": "resolved\n" });

    const merged = await run(["merged"]);
    expect((await contents(merged.out)).sort()).toEqual(["base\n", "main\n", "resolved\n", "side\n"]);
    const gone = await run(["gone"]);
    expect(gone.out).toContain("gone.md  (not in the current tip; removed in ");
    expect(await contents(gone.out)).toEqual(["side only\n"]);
  });

  test("matches non-ASCII paths without quoting them", async () => {
    await commit({ "Überblick café.md": "x\n" });

    const { out } = await run(["überblick CAFÉ".normalize("NFD")]);
    expect(out).toContain("Überblick café.md  (current)");
    expect(await contents(out)).toEqual(["x\n"]);
  });

  test("selects a project by --project and writes nothing", async () => {
    // Auto maintenance runs detached after a commit; its lock file can vanish mid-snapshot.
    await must(["config", "maintenance.auto", "false"]);
    await commit({ "kept.md": "x\n" });
    await Bun.write(path.join(agents, "kept.md"), "uncommitted\n");
    const snapshot = async () => {
      const files = (await readdir(vaultDir(fx.marrowHome), { recursive: true })).sort();
      return Promise.all(files.map(async (file) => `${file} ${(await stat(path.join(vaultDir(fx.marrowHome), file))).mtimeMs}`));
    };
    const before = await snapshot();

    const { code, out } = await run(["kept", "--project", "alpha"], fx.root);
    expect(code).toBe(0);
    expect(await contents(out)).toEqual(["x\n"]);
    expect(await snapshot()).toEqual(before);
  });

  test("exits 1 with a reason when there is nothing to show", async () => {
    await commit({ "kept.md": "x\n" });
    expect(await run(["nothing-like-this"])).toEqual({
      code: 1, out: "", err: 'history: no path matching "nothing-like-this" in the history of alpha',
    });

    const unborn = path.join(fx.projectsRoot, "unborn", ".agents");
    expect((await git(["worktree", "add", "--orphan", "-b", "unborn", unborn], vaultDir(fx.marrowHome))).code).toBe(0);
    expect((await run(["x"], unborn)).err).toBe("history: unborn has no committed history");
    expect((await run(["x"], fx.root)).err).toContain("history: no attached project contains");
    expect((await run(["x", "--project", "nope"])).err).toBe("history: unknown project: nope");

    await addUnattachedBranch(fx, "beta");
    expect((await run(["x", "--project", "beta"])).err).toContain("beta is a vault branch not attached on this machine");

    await deleteWorktreeDir(agents);
    expect((await run(["x", "--project", "alpha"], fx.root)).err).toContain("history: worktree directory missing");
  });

  test("a detached HEAD is reported, with no advice to attach", async () => {
    // The branch differs from the directory name, as a project id can.
    const other = await addProjectWorktree(fx, "checkout", "beta");
    expect((await git(["checkout", "-q", "--detach"], other)).code).toBe(0);
    for (const command of ["history", "links"]) {
      for (const project of ["beta", "checkout"]) {
        const res = await captureLogs(() => main([command, "x", "--project", project], fx.marrowHome, fx.toolRoot, fx.root));
        const err = res.errLines.join("\n");
        expect(res.code).toBe(1);
        expect(err).toStartWith(`${command}: unknown project: ${project}; detached HEAD`);
        expect(err).toContain(path.join("checkout", ".agents"));
        expect(err).not.toContain("attach");
      }
    }
  });

  test("a path spelled from the project, the cwd or the root finds the same file", async () => {
    await commit({ "plans/old.md": "one\n", ".agent-notes": "n\n", "x.agents": "x\n" });
    await commit({ "plans/old.md": null });
    const spellings = [".agents/plans/old.md", "./plans/old.md", "./.AGENTS//plans/old.md", path.join(agents, "plans/old.md"), `${agents}/plans/`, "/old.md"];
    for (const spelled of spellings) {
      const res = await run([spelled]);
      expect(res.code).toBe(0);
      expect(res.out).toStartWith("plans/old.md  (not in the current tip");
    }
    expect((await run([".agent"])).out).toContain(".agent-notes  (current)");
    expect((await run([".agents"])).out).toStartWith("x.agents  (current)");
    expect((await run([".agents/"])).out).toBe((await run([""])).out);
    expect((await run([path.join(fx.root, "plans/old.md")])).code).toBe(1);

    await mkdir(path.join(agents, ".agents"));
    await commit({ ".agents/inner.md": "i\n" });
    expect((await run([".agents/"])).out).toStartWith(".agents/inner.md");
  });

  const lines = async (fragment: string) => {
    const res = await run([fragment]);
    expect(res.code).toBe(0);
    return { out: res.out, versions: await contents(res.out) };
  };

  // Commits on a side branch, then on alpha.
  async function branches(side: () => Promise<void>, main: () => Promise<void>): Promise<void> {
    await must(["switch", "-q", "-c", "side"]);
    await side();
    await must(["switch", "-q", "alpha"]);
    await main();
  }

  const NOTE = "history crosses a merge: order and dates do not show which content was kept";
  const body = "line\n".repeat(20);
  const at = String.raw`in \d{4}-\d\d-\d\d [0-9a-f]{12,}`;
  // The header and version lines of one path.
  const block = (out: string, name: string) => out.split(/\n(?=\S)/).find((part) => part.startsWith(`${name}  (`))!;

  test("lists each content once, newest writer first, after content is restored", async () => {
    await commit({ "plan.md": "A\n" });
    await commit({ "plan.md": "B\n" });
    await commit({ "plan.md": "A\n" });
    await commit({ "plan.md": null });

    const { out, versions } = await lines("plan");
    expect(versions).toEqual(["A\n", "B\n"]);
    expect(out).toMatch(new RegExp(`^plan\\.md {2}\\(not in the current tip; removed ${at}\\)$`, "m"));
    expect(out).not.toContain("merge");
  });

  test("lists the tip content first for a current path", async () => {
    await commit({ "plan.md": "kept\n" });
    await branches(
      () => commit({ "plan.md": "discarded\n" }),
      () => commit({ "m.md": "m\n" }),
    );
    await must(["merge", "-q", "-s", "ours", "side"]);

    const { out, versions } = await lines("plan");
    expect(out).toContain("plan.md  (current)");
    expect(out).toContain(NOTE);
    expect(versions).toEqual(["kept\n", "discarded\n"]);
  });

  test("makes no latest claim for a side edit discarded after main deleted the file", async () => {
    await commit({ "plan.md": "base\n" });
    await branches(
      () => commit({ "plan.md": "discarded\n" }),
      () => commit({ "plan.md": null }),
    );
    const deletion = (await git(["rev-parse", "--short=12", "HEAD"], agents)).stdout.trim();
    await must(["merge", "-q", "-s", "ours", "side"]);

    const { out, versions } = await lines("plan");
    expect(out).toContain("plan.md  (not in the current tip; removed in ");
    expect(out.split("\n")[0]).toEndWith(` ${deletion})`);
    expect(out.match(/removed in/g)).toHaveLength(1);
    expect(out).toContain(NOTE);
    expect(out).not.toContain("latest");
    expect(versions.sort()).toEqual(["base\n", "discarded\n"]);
  });

  test("does not call the new name current when a merge discarded the rename", async () => {
    await commit({ "x.md": body });
    await branches(
      async () => {
        await must(["mv", "x.md", "y.md"]);
        await commit({});
      },
      () => commit({ "m.md": "m\n" }),
    );
    await must(["merge", "-q", "-s", "ours", "side"]);

    const { out } = await lines("y.md");
    expect(block(out, "y.md")).toMatch(new RegExp(`^y\\.md {2}\\(not in the current tip; renamed from x\\.md ${at}\\)\n`));
    expect(block(out, "x.md")).toContain("x.md  (current; a merge diff pairs it with y.md)");
    expect(out).not.toContain("renamed to");
  });

  test("shows the earlier name when a merge renames a file one side had recreated", async () => {
    await commit({ "x.md": "first life\n" });
    await commit({ "x.md": null });
    await branches(
      async () => {
        await commit({ "x.md": body });
        await commit({ "x.md": `${body}edit\n` });
      },
      () => commit({ "m.md": "m\n" }),
    );
    await must(["merge", "-q", "--no-commit", "side"]);
    await must(["mv", "x.md", "y.md"]);
    await commit({});

    const { out, versions } = await lines("y.md");
    expect(out).toContain("y.md  (current; a merge diff pairs it with x.md)");
    expect(block(out, "x.md")).toStartWith("x.md  (not in the current tip; removed in ");
    expect(versions).toContain("first life\n");
    expect(versions).toContain(`${body}edit\n`);
  });

  test("does not pair empty files as a rename", async () => {
    await commit({ "old.md": "" });
    await commit({ "old.md": null, "new.md": "" });

    const { out } = await lines(".md");
    expect(out).toContain("new.md  (current)");
    expect(out).toContain("old.md  (not in the current tip; removed in ");
    expect(out).not.toContain("renamed");
  });

  test("mentions each rename once after merging a branch that made it", async () => {
    await commit({ "x.md": body });
    await branches(
      async () => {
        await must(["mv", "x.md", "y.md"]);
        await commit({});
      },
      () => commit({ "m.md": "m\n" }),
    );
    await must(["merge", "-q", "--no-edit", "side"]);

    const { out } = await lines(".md");
    expect(out.match(/renamed to y\.md/g)).toHaveLength(1);
    expect(out.match(/renamed from x\.md/g)).toHaveLength(1);
    expect(out).not.toContain("merge diff pairs");
  });

  test.each(["resolved by hand", "both deleted"])("claims no latest content for a two-machine merge (%s)", async (how) => {
    await commit({ "plan.md": "base\n" });
    const edit = (text: string) => async () => {
      await commit({ "plan.md": text });
      if (how === "both deleted") await commit({ "plan.md": null });
    };
    await branches(edit("side\n"), edit("main\n"));
    const merge = await git(["merge", "-q", "--no-edit", "side"], agents);
    if (merge.code !== 0) await commit({ "plan.md": "resolved\n" });

    const { out, versions } = await lines("plan");
    expect(out).toContain(NOTE);
    expect(out).not.toContain("latest");
    expect(versions.sort()).toEqual(
      how === "both deleted" ? ["base\n", "main\n", "side\n"] : ["base\n", "main\n", "resolved\n", "side\n"],
    );
  });

  test.each(["rename first", "edit first"])("keeps the rename when another branch edited the old name (%s)", async (order) => {
    await commit({ "x.md": body });
    const renameIt = async () => {
      await must(["mv", "x.md", "y.md"]);
      await commit({});
    };
    const editIt = () => commit({ "x.md": `${body}edit\n` });
    if (order === "rename first") await branches(renameIt, editIt);
    else await branches(editIt, renameIt);
    await must(["merge", "-q", "--no-edit", "side"]);

    const { out, versions } = await lines("x.md");
    expect(out).toMatch(/^x\.md {2}\(not in the current tip; renamed to y\.md in /m);
    expect(versions.sort()).toEqual([body, `${body}edit\n`].sort());
    expect((await lines("y.md")).out).toContain("y.md  (current; renamed from x.md in ");
  });

  test.each(["both parents", "side only"])("keeps a rename made while resolving a merge (%s)", async (where) => {
    if (where === "both parents") await commit({ "x.md": body });
    await branches(
      () => commit(where === "side only" ? { "x.md": body } : { "s.md": "s\n" }),
      () => commit({ "m.md": "m\n" }),
    );
    await must(["merge", "-q", "--no-commit", "side"]);
    await must(["mv", "x.md", "y.md"]);
    await commit({});

    // Only a rename against every parent is the merge's own change.
    const own = where === "both parents";
    expect((await lines("y.md")).out).toContain(own ? "y.md  (current; renamed from x.md in " : "y.md  (current; a merge diff pairs it with x.md)");
    expect((await lines("x.md")).out).toContain(
      own ? "x.md  (not in the current tip; renamed to y.md in " : "x.md  (not in the current tip; a merge diff pairs it with y.md)",
    );
  });

  test("is unaffected by user git config", async () => {
    const body = (name: string) => `${name}\n`.repeat(20);
    await commit({ "a.md": body("a"), "b.md": body("b") });
    await must(["mv", "a.md", "c.md"]);
    await must(["mv", "b.md", "d.md"]);
    await commit({ "c.md": `${body("a")}more\n`, "d.md": `${body("b")}more\n` });
    for (const [key, value] of [
      ["diff.renameLimit", "1"], ["diff.renames", "false"], ["diff.orderFile", "/nonexistent"],
      ["log.diffMerges", "off"], ["log.showSignature", "true"], ["i18n.logOutputEncoding", "UTF-16"],
    ]) await must(["config", key, value]);

    const { out } = await lines(".md");
    expect(out).toContain("c.md  (current; renamed from a.md in ");
    expect(out).toContain("d.md  (current; renamed from b.md in ");
  });

  test("prints commands that work from anywhere when MARROW_HOME is relative", async () => {
    await commit({ "kept.md": "x\n" });
    const relative = path.relative(process.cwd(), fx.marrowHome);
    const res = await captureLogs(() => main(["history", "kept"], relative, fx.toolRoot, agents));

    expect(await contents(res.outLines.join("\n"))).toEqual(["x\n"]);
  });

  test("reports a failing git command in one line", async () => {
    await commit({ "kept.md": "x\n" });
    const parent = (await git(["rev-parse", "HEAD"], agents)).stdout.trim();
    await commit({ "kept.md": "y\n" });
    await rm(path.join(vaultDir(fx.marrowHome), "objects", parent.slice(0, 2), parent.slice(2)));

    const res = await run(["kept"]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toMatch(/^history: git log failed: .+$/);
    expect(res.err).not.toContain("\n");
  });
});
