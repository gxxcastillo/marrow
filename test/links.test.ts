import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import path from "node:path";
import { main } from "../src/cli";
import { markdownLinks } from "../src/markdown-links";
import { addProjectWorktree, addUnattachedBranch, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

const destinations = (text: string) => markdownLinks(text).map((l) => `${l.line}:${l.destination}`);

describe("markdownLinks", () => {
  test("reads inline, image, angled, titled, reference and HTML destinations", () => {
    const text = [
      '[a](one.md "T") ![b](two.png) [c](<th ree.md> \'T\') [d](f(1).md)',
      "[![i](in.png)](out.md) [wrapped",
      "text](",
      "next.md)",
      "[ref]: four.md (title)",
      "> - [q]: <fi ve.md>",
      "[later]:",
      "  six.md",
      '<a href="seven.md">x</a>',
    ].join("\r\n");
    expect(destinations(text)).toEqual([
      "1:one.md", "1:two.png", "1:th ree.md", "1:f(1).md", "2:in.png", "2:out.md", "4:next.md",
      "5:four.md", "6:fi ve.md", "8:six.md", "9:seven.md",
    ]);
  });

  test("reports links inside code", () => {
    expect(destinations("`[a](one.md)`\n```md\n[b](two.md)\n```\n\n    [c](three.md)")).toEqual([
      "1:one.md", "3:two.md", "6:three.md",
    ]);
    for (const text of [
      "```md\n> ```\n```\n\n[a](x.md)",
      "a ` b\n---\n[a](x.md) `",
      "<!--\n```\n-->\n[a](x.md)\n```",
      '<span title="`">[a](x.md) `',
    ]) {
      expect(markdownLinks(text).map((l) => l.destination)).toContain("x.md");
    }
  });

  test("reads definitions with a wrapped label or nested markers", () => {
    expect(destinations("[a long\nlabel]: x.md\n\n- > [r]: y.md")).toEqual(["2:x.md", "4:y.md"]);
  });

  test("reads unquoted attributes and tags with > or < in an earlier one", () => {
    const text = '<a href=one.md>x</a>\n<img src=two.png />\n<a title="a > b" href="three.md">\n<a data-x="<" href=\'four.md\'>';
    expect(destinations(text)).toEqual(["1:one.md", "2:two.png", "3:three.md", "4:four.md"]);
  });
});

describe("links", () => {
  let fx: Fixture;
  let agents: string;

  beforeEach(async () => {
    fx = await makeFixture();
    agents = await addProjectWorktree(fx, "alpha");
    await rm(path.join(agents, "README.md"), { force: true });
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  async function run(args: string[], cwd = agents): Promise<{ code: number; out: string; err: string }> {
    const res = await captureLogs(() => main(["links", ...args], fx.marrowHome, fx.toolRoot, cwd));
    return { code: res.code, out: res.outLines.join("\n"), err: res.errLines.join("\n") };
  }

  async function write(files: Record<string, string>): Promise<void> {
    for (const [name, content] of Object.entries(files)) await Bun.write(path.join(agents, name), content);
  }

  const hits = (out: string) => [...out.matchAll(/^ {2}(\S+:\d+) {2}/gm)].map((m) => m[1]).sort();

  test("finds each spelling of a link to a file, from any directory", async () => {
    await write({
      "plans/Old Plan.md": "[self](Old%20Plan.md)\n",
      "a.md": "[x](plans/Old%20Plan.md#goal)\n[y](<./plans/Old Plan.md>)\n",
      "notes/b.md": '[x](../plans/old%20plan.md?v=1 "t")\n\n[r]: ../plans/Old%20Plan.md\n',
      "notes/deep/c.md": `[x](/plans/Old%20Plan.md)\n[y](${agents}/plans/Old%20Plan.md)\n[z](../../../.agents/plans/Old%20Plan.md)\n`,
      "miss.md": "[u](https://example.com/plans/Old%20Plan.md) [v](plans/Old%20Plan.md.bak) [w](Old%20Plan.md) [a](#top)\n",
    });
    const { code, out } = await run(["plans/Old Plan.md"]);
    expect(code).toBe(0);
    expect(hits(out)).toEqual([
      "a.md:1", "a.md:2", "notes/b.md:1", "notes/b.md:3", "notes/deep/c.md:1", "notes/deep/c.md:2", "notes/deep/c.md:3",
    ]);
    expect(out).toContain("target: plans/Old Plan.md  (file) in alpha");
    expect(out).toContain("Other lines naming its path: none found");
    expect(out).toContain("leaving out 1 inside the target");
  });

  test("covers a directory, its contents, and plain mentions of its path", async () => {
    await write({
      "old/one.md": "[sibling](two.md)\n",
      "old/two.md": "x\n",
      "a.md": "[d](old)\n[e](old/)\n[f](./old/one.md)\n[g](older.md)\nsee `old/one.md`\nan old idea\nbold/x\n",
    });
    for (const target of ["old", "old/", ".agents/old", path.join(agents, "old")]) {
      const { code, out } = await run([target]);
      expect(code).toBe(0);
      expect(out).toContain("target: old  (directory)");
      expect(out).toContain("Markdown links to it (3):");
      expect(out).toContain("Other lines naming its path (1):");
      expect(hits(out)).toEqual(["a.md:1", "a.md:2", "a.md:3", "a.md:5"]);
    }
  });

  test("checks a target that is already gone, and says what was covered when nothing is found", async () => {
    await write({ "a.md": "[x](gone/file.md)\n", "data.json": "{}" });
    const broken = await run(["gone"]);
    expect(broken.code).toBe(0);
    expect(broken.out).toContain("target: gone  (does not exist)");
    expect(hits(broken.out)).toEqual(["a.md:1"]);

    const none = await run(["nothing.md"]);
    expect(none.code).toBe(1);
    expect(none.err).toBe("");
    expect(none.out).toContain("Markdown links to it: none found");
    expect(none.out).toMatch(/^Checked \d+ Markdown file\(s\) in /m);
    expect(none.out).toContain("Not checked: 1 non-Markdown file(s); the parent project; other projects;");
  });

  test("does not read through symlinks or into .git, and refuses targets outside the memory root", async () => {
    const outside = path.join(fx.root, "outside");
    await mkdir(outside);
    await Bun.write(path.join(outside, "o.md"), `[x](${agents}/t.md)\n`);
    await write({ "t.md": "t\n", "sub/.git/n.md": "[x](../../t.md)\n" });
    await symlink(outside, path.join(agents, "ext"));
    await symlink(path.join(outside, "o.md"), path.join(agents, "ext.md"));

    const { code, out } = await run(["t.md"]);
    expect(code).toBe(1);
    expect(hits(out)).toEqual([]);
    expect(out).toContain("Symlinks not read: ext, ext.md");

    for (const target of ["", ".", "..", "../x.md", "ext/o.md", path.join(outside, "o.md")]) {
      const res = await run([target]);
      expect(res.code).toBe(1);
      expect(res.out).toBe("");
      expect(res.err).toStartWith("links: ");
    }
  });

  test("counts links through a symlinked directory inside the memory root", async () => {
    await write({ "plans/t.md": "t\n", "a.md": "[1](alias/t.md)\n", "b.md": "[d](alias)\n", "c.md": "see alias/t.md\n" });
    await symlink("plans", path.join(agents, "alias"));
    expect(hits((await run(["plans/t.md"])).out)).toEqual(["a.md:1"]);
    expect(hits((await run(["plans"])).out)).toEqual(["a.md:1", "b.md:1"]);
    const typed = await run(["alias/t.md"]);
    expect(typed.out).toContain("target: plans/t.md  (file)");
    expect(hits(typed.out)).toEqual(["a.md:1", "c.md:1"]);
    expect(hits((await run(["alias"])).out)).toEqual(["a.md:1", "b.md:1", "c.md:1"]);

    await rm(path.join(agents, "plans"), { recursive: true });
    expect(hits((await run(["plans/t.md"])).out)).toEqual(["a.md:1"]);
  });

  test("ignores the case of a .agents/ prefix in the target and in destinations", async () => {
    await write({ "sub/a.md": "[x](../../.Agents/t.md)\n" });
    for (const target of ["t.md", ".Agents/t.md", "./.AGENTS/t.md"]) {
      const { out } = await run([target]);
      expect(out).toContain("target: t.md ");
      expect(hits(out)).toEqual(["sub/a.md:1"]);
    }
  });

  test("refuses the memory root however it is spelled", async () => {
    for (const target of [".agents", "./.agents", ".Agents", ".agents/", agents]) {
      const res = await run([target]);
      expect(res.code).toBe(1);
      expect(res.err).toStartWith("links: ");
    }
  });

  test("finds mentions wrapped in underscore emphasis", async () => {
    await write({ "a.md": "_plans/t.md_\n__plans/t.md__\n_see plans/t.md_.\n" });
    expect(hits((await run(["plans/t.md"])).out)).toEqual(["a.md:1", "a.md:2", "a.md:3"]);
  });

  test("decodes numeric character references in destinations", async () => {
    await write({ "a.md": "[d](caf&#233;.md)\n[h](caf&#xE9;.md)\n" });
    expect(hits((await run(["café.md"])).out)).toEqual(["a.md:1", "a.md:2"]);
  });

  test("selects the project like history and writes nothing", async () => {
    await write({ "a.md": "[x](t.md)\n" });
    const snapshot = async () => {
      const names = (await readdir(fx.marrowHome, { recursive: true })).concat(await readdir(agents, { recursive: true })).sort();
      return [names, (await stat(path.join(agents, "a.md"))).mtimeMs, await readFile(path.join(agents, "a.md"), "utf8")];
    };
    const before = await snapshot();
    expect((await run(["t.md", "--project", "alpha"], fx.root)).code).toBe(0);
    expect(await snapshot()).toEqual(before);

    expect((await run(["t.md"], fx.root)).err).toStartWith("links: no attached project contains");
    expect((await run(["t.md", "--project", "nope"])).err).toBe("links: unknown project: nope");
    await addUnattachedBranch(fx, "beta");
    expect((await run(["t.md", "--project", "beta"])).err).toContain("not attached on this machine");
    expect((await run([])).code).toBe(2);
  });
});
