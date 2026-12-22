import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { main } from "../src/cli";
import { git } from "../src/git";
import { loadThreads } from "../src/thread-graph";
import { titleWords } from "../src/thread-id";
import { addProjectWorktree, makeFixture, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";
import { cloneThread, footprint, seedThread } from "./thread-seed";

let fx: Fixture;
let agents: string;
let projectDir: string;

beforeEach(async () => {
  fx = await makeFixture();
  agents = await addProjectWorktree(fx, "proj");
  projectDir = path.dirname(agents);
});
afterEach(() => fx.cleanup());

const run = (argv: string[], cwd?: string) => captureLogs(() => main(argv, fx.marrowHome, fx.toolRoot, cwd));
const thread = (...args: string[]) => run(["thread", ...args, "--project", "proj"]);
// Placeholder titles such as "A" are all filler words, so they get an explicit slug.
const created = async (...args: string[]): Promise<string> => {
  const bare = titleWords(args[0]).length === 0 && !args.includes("--slug");
  const r = await thread("create", ...args, ...(bare ? ["--slug", args[0].toLowerCase().replace(/[^a-z0-9]+/g, "") || "x"] : []));
  expect(r.errLines).toEqual([]);
  expect(r.code).toBe(0);
  return r.outLines[0].replace("created proj#", "");
};
const lines = (r: { outLines: string[] }): string[] => r.outLines.join("\n").split("\n").filter(Boolean);
const prefixOf = (id: string): string => id.slice(0, 5);
const file = (id: string) => path.join(agents, "threads", `${id}.md`);
const jsonOf = async (...args: string[]) => JSON.parse((await thread(...args, "--json")).outLines.join("\n"));

describe("thread dispatch", () => {
  test("the global usage lists the group, and the group help lists every verb", async () => {
    expect((await run(["--help"])).outLines.join("\n")).toContain("thread <verb> [args]");
    const help = await run(["thread", "--help"]);
    expect(help.code).toBe(0);
    for (const verb of ["create", "show", "list", "set", "close"]) expect(help.outLines.join("\n")).toContain(verb);
  });

  test("a verb's --help documents its options and exits 0", async () => {
    const r = await run(["thread", "close", "--help"]);
    expect(r.code).toBe(0);
    expect(r.outLines[0]).toContain("usage: marrow thread close <ref> --kind <kind> --reason <text>");
    expect(r.outLines.join("\n")).toContain("--duplicate-of");
    expect((await run(["thread", "show", "-h"])).code).toBe(0);
  });

  test("a missing or unknown verb prints the group usage to stderr and exits 2", async () => {
    for (const argv of [["thread"], ["thread", "frobnicate"]]) {
      const r = await run(argv);
      expect(r.code).toBe(2);
      expect(r.outLines).toEqual([]);
      expect(r.errLines.join("\n")).toContain("usage: marrow thread <verb> [args]");
    }
  });

  test("bad usage exits 2 with the verb's usage line", async () => {
    const cases: string[][] = [
      ["show"], ["show", "a", "b"], ["create"], ["create", "t", "--bogus"], ["create", "t", "--priority", "9"],
      ["close", "abc", "--reason", "r"], ["close", "abc", "--kind", "completed"], ["close", "abc", "--kind", "bogus", "--reason", "r"],
      ["list", "extra"], ["list", "--state", "weird"], ["set", "abc"], ["set", "abc", "--status", "weird"],
      ["set", "abc", "--expect", "nothex", "--title", "x"],
    ];
    for (const args of cases) {
      const r = await thread(...args);
      expect({ args, code: r.code }).toEqual({ args, code: 2 });
      expect(r.errLines.join("\n")).toContain("usage: marrow thread");
    }
    expect((await thread("set", "abc", "--parent", "x", "--no-parent")).code).toBe(2);
    expect((await thread("set", "abc", "--user-blocker", "x", "--no-user-blocker")).code).toBe(2);
    expect((await thread("set", "abc", "--status", "closed")).code).toBe(1); // unknown ref reached before the op refusal
  });

  test("set --status closed is a usage error that points at close", async () => {
    const id = await created("T");
    const r = await thread("set", id, "--status", "closed");
    expect(r.code).toBe(2);
    expect(r.errLines.join("\n")).toContain("marrow thread close");
    expect(r.errLines.join("\n")).toContain("usage: marrow thread set <ref>");
  });

  test("existing commands keep their help and error contracts", async () => {
    expect((await run(["sync", "--help"])).outLines[0].split("\n")[0]).toBe("usage: marrow sync [project...] [-m <msg>]");
    const bad = await run(["status", "extra"]);
    expect(bad.code).toBe(2);
    expect(bad.errLines).toEqual(["usage: marrow status"]);
  });
});

describe("project selection", () => {
  test("the cwd inside the project, its .agents, or a subdirectory selects it", async () => {
    await mkdir(path.join(projectDir, "src", "deep"), { recursive: true });
    await created("Here");
    for (const cwd of [projectDir, agents, path.join(projectDir, "src", "deep")]) {
      const r = await run(["thread", "list"], cwd);
      expect(r.code).toBe(0);
      expect(r.outLines.join("\n")).toContain("Here");
    }
  });

  test("outside every project and unknown names exit 1 with no fallback", async () => {
    await created("Here");
    const outside = await run(["thread", "list"], fx.root);
    expect(outside.code).toBe(1);
    expect(outside.errLines.join("\n")).toContain("no attached project contains");
    const unknown = await run(["thread", "list", "--project", "nope"]);
    expect(unknown.code).toBe(1);
    expect(unknown.errLines.join("\n")).toContain("unknown project: nope");
  });

  test("a second project is never touched by another project's command", async () => {
    const other = await addProjectWorktree(fx, "other");
    await created("Mine");
    const r = await run(["thread", "list", "--project", "other"]);
    expect(r.outLines).toEqual(["No threads."]);
    expect(await Bun.file(path.join(other, "threads")).exists()).toBe(false);
  });
});

describe("create, show, list", () => {
  test("create → list → show round trip, with project-qualified refs", async () => {
    const a = await created("Alpha", "--priority", "1");
    const z = await created("Zed", "--priority", "3");
    const b = await created("Beta", "--parent", a.slice(0, 5), "--blocked-by", z);
    const list = await thread("list");
    expect(lines(list)).toEqual([`${a}  P1  open  Alpha`, `${b}  P2  open  Beta  [blocked]`, `${z}  P3  open  Zed`]);

    const shown = await jsonOf("show", `proj#${b}`);
    expect(shown.record).toMatchObject({ id: b, parent: a, blocked_by: [z] });
    expect(shown.ancestors.map((x: any) => x.id)).toEqual([a]);
    expect(shown.blockers[0]).toMatchObject({ id: z, status: "open" });
    expect(shown.blocked).toBe(true);
    expect(shown.version).toBe((await loadThreads(agents)).records.get(b)!.hash);

    const text = await thread("show", a);
    expect(text.code).toBe(0);
    expect(text.outLines.join("\n")).toContain("Children:");
    expect(text.outLines.join("\n")).toMatch(/version: [0-9a-f]{64}  \(pass as --expect to set\/close\)/);
  });

  test("show prints the body without its framing, and the JSON has no framing field", async () => {
    const id = await created("Alpha");
    const text = await readFile(file(id), "utf8");
    const head = text.slice(0, text.indexOf("\n```\n") + 4);
    await writeFile(file(id), `${head}\n\n\nHand-written.\n\n`);
    const shown = await jsonOf("show", id);
    expect(Object.keys(shown).sort()).toEqual(["ancestors", "blocked", "blockers", "body", "children", "record", "version"]);
    expect(Object.keys(shown.record)).not.toContain("framing");
    expect(shown.body).toBe("\nHand-written.\n\n");
    expect((await thread("show", id)).outLines.join("\n").endsWith("---\n\nHand-written.")).toBe(true);
    const listed = (await jsonOf("list"))[0];
    expect(Object.keys(listed)).not.toContain("framing");
    // A metadata change through the CLI leaves the hand-written suffix as it was.
    expect((await thread("set", id, "--priority", "0")).code).toBe(0);
    expect((await readFile(file(id), "utf8")).endsWith("\n```\n\n\nHand-written.\n\n")).toBe(true);
  });

  test("list filters: ready, state, blocked-on-user, parent, all", async () => {
    const a = await created("A");
    const b = await created("B", "--blocked-by", a);
    const c = await created("C");
    expect((await thread("set", c, "--user-blocker", "approve the plan")).code).toBe(0);
    const d = await created("D", "--parent", a);
    expect((await thread("set", d, "--status", "deferred")).code).toBe(0);
    const ids = async (...args: string[]) => lines(await thread("list", ...args)).map((l) => l.split("  ")[0]);

    expect(await ids("--ready")).toEqual(["No threads."]); // a waits on its unfinished child d
    expect(await ids("--blocked-on-user")).toEqual([c]);
    expect(await ids("--state", "deferred")).toEqual([d]);
    expect(await ids("--parent", a)).toEqual([d]);
    expect((await ids()).sort()).toEqual([a, b, c, d].sort());

    expect((await thread("close", d, "--kind", "cancelled", "--reason", "no longer needed")).code).toBe(0);
    expect(await ids("--ready")).toEqual([a]);
    expect(await ids()).not.toContain(d);
    expect(await ids("--all")).toContain(d);
    expect(await ids("--state", "closed")).toEqual([d]);
    const json = await jsonOf("list", "--all");
    expect(json).toHaveLength(4);
    expect(json.find((r: any) => r.id === b).blocked).toBe(true);
  });

  test("an unknown ref exits 1", async () => {
    const r = await thread("show", "nope00");
    expect(r.code).toBe(1);
    expect(r.errLines.join("\n")).toContain("unknown thread");
  });
});

describe("set and close", () => {
  test("set changes fields, clears nullable ones, and and manages blockers", async () => {
    const a = await created("A");
    const b = await created("B");
    const c = await created("C");
    expect((await thread("set", b, "--title", "B2", "--priority", "0", "--parent", a, "--add-blocker", c, "--user-blocker", "need sign-off")).outLines)
      .toEqual([`updated proj#${b}`]);
    expect((await jsonOf("show", b)).record).toMatchObject({ title: "B2", priority: 0, parent: a, blocked_by: [c], user_blocker: "need sign-off" });
    expect((await thread("set", b, "--no-parent", "--no-user-blocker", "--remove-blocker", c)).code).toBe(0);
    expect((await jsonOf("show", b)).record).toMatchObject({ parent: null, blocked_by: [], user_blocker: null });
    expect((await thread("set", b, "--remove-blocker", c)).code).toBe(1);
  });

  test("one set naming a thread to add and to remove is a usage error in either flag order", async () => {
    const a = await created("A");
    const b = await created("B");
    const c = await created("C");
    expect((await thread("set", b, "--add-blocker", a)).code).toBe(0);
    const before = async () => [await readFile(file(a), "utf8"), await readFile(file(b), "utf8"), await readFile(file(c), "utf8")];
    const snapshot = await before();
    const cases = [
      // present blocker, absent blocker, then each mix of prefix and full-id spelling
      ["--add-blocker", a, "--remove-blocker", a], ["--remove-blocker", a, "--add-blocker", a],
      ["--add-blocker", c, "--remove-blocker", c], ["--remove-blocker", c, "--add-blocker", c],
      ["--add-blocker", prefixOf(a), "--remove-blocker", a], ["--remove-blocker", a, "--add-blocker", prefixOf(a)],
      ["--add-blocker", a, "--remove-blocker", prefixOf(a)], ["--remove-blocker", prefixOf(c), "--add-blocker", c],
    ];
    for (const flags of cases) {
      const r = await thread("set", b, ...flags);
      expect(r.code).toBe(2);
      expect(r.outLines).toEqual([]);
      expect(r.errLines.join("\n")).toContain("conflict");
      expect(r.errLines.join("\n")).toContain("usage: marrow thread set <ref>");
      expect(await before()).toEqual(snapshot);
    }
  });

  test("unknown and ambiguous blocker refs exit 1, not 2, and change nothing", async () => {
    const a = await created("A");
    const b = await created("B");
    await created("Fix stale one");
    await created("Fix stale two");
    const snapshot = await readFile(file(b), "utf8");
    for (const ref of ["zz999", "fix-stale"]) {
      for (const flags of [["--add-blocker", a, "--remove-blocker", ref], ["--remove-blocker", ref, "--add-blocker", ref]]) {
        const r = await thread("set", b, ...flags);
        expect({ ref, code: r.code }).toEqual({ ref, code: 1 });
        expect(r.errLines.join("\n")).toMatch(/unknown thread|ambiguous ref/);
      }
    }
    expect(await readFile(file(b), "utf8")).toBe(snapshot);
  });

  test("repeated blocker options act once; an absent removal still exits 1", async () => {
    const a = await created("A");
    const b = await created("B");
    const c = await created("C");
    expect((await thread("set", c, "--add-blocker", a, "--add-blocker", prefixOf(a), "--add-blocker", b, "--add-blocker", b)).code).toBe(0);
    expect((await jsonOf("show", c)).record.blocked_by).toEqual([a, b].sort());
    expect((await thread("set", c, "--add-blocker", a)).code).toBe(0);
    expect((await thread("set", c, "--remove-blocker", a, "--remove-blocker", prefixOf(a))).code).toBe(0);
    expect((await jsonOf("show", c)).record.blocked_by).toEqual([b]);
    expect((await thread("set", c, "--remove-blocker", a)).code).toBe(1);
    expect((await thread("set", c, "--add-blocker", a, "--remove-blocker", b)).code).toBe(0);
    expect((await jsonOf("show", c)).record.blocked_by).toEqual([a]);
  });

  test("set with no field option is a usage error", async () => {
    const id = await created("A");
    expect((await thread("set", id)).code).toBe(2);
  });

  test("a body edit invalidates --expect, exit 3, and nothing changes", async () => {
    const id = await created("A");
    const version = (await jsonOf("show", id)).version;
    await writeFile(file(id), (await readFile(file(id), "utf8")) + "\nprose added in an editor\n");
    const stale = await thread("set", id, "--title", "B", "--expect", version);
    expect(stale.code).toBe(3);
    expect(stale.errLines.join("\n")).toContain("review it");
    expect((await jsonOf("show", id)).record.title).toBe("A");
    expect((await thread("set", id, "--title", "B", "--expect", (await jsonOf("show", id)).version)).code).toBe(0);
  });

  test("cycles, active-with-blocker, and unfinished children are refused with exit 1", async () => {
    const a = await created("A");
    const b = await created("B", "--parent", a);
    expect((await thread("set", b, "--add-blocker", a)).errLines.join("\n")).toContain("wait cycle");
    expect((await thread("set", a, "--parent", b)).errLines.join("\n")).toContain("cycle");
    expect((await thread("close", a, "--kind", "completed", "--reason", "r")).errLines.join("\n")).toContain("unfinished children");
    expect((await thread("set", a, "--user-blocker", "ask")).code).toBe(0);
    expect((await thread("set", a, "--status", "active")).errLines.join("\n")).toContain("user blocker");
  });

  test("close verifies a supplied commit against the parent repo, records evidence, and reopen clears it", async () => {
    await git(["init", "-q", "-b", "main"], projectDir);
    await setTestIdentity(projectDir);
    await Bun.write(path.join(projectDir, "f.txt"), "x");
    await git(["add", "f.txt"], projectDir);
    await git(["commit", "-q", "-m", "init"], projectDir);
    const sha = (await git(["rev-parse", "--short", "HEAD"], projectDir)).stdout;
    const id = await created("Ship");

    const bad = await thread("close", id, "--kind", "completed", "--reason", "done", "--verify-commit", "deadbee");
    expect(bad.code).toBe(1);
    expect(bad.errLines.join("\n")).toContain("does not exist");

    const ok = await thread("close", id, "--kind", "completed", "--reason", "merged", "--verify-command", "bun test", "--verify-result", "pass", "--verify-commit", sha, "--verify-dirty");
    expect(ok.outLines).toEqual([`closed proj#${id}`]);
    const closed = (await jsonOf("show", id)).record;
    expect(closed).toMatchObject({ status: "closed", resolution: { kind: "completed", reason: "merged" }, verification: { command: "bun test", result: "pass", commit: sha, dirty: true } });
    expect((await thread("close", id, "--kind", "completed", "--reason", "again")).code).toBe(1);

    expect((await thread("set", id, "--status", "open")).code).toBe(0);
    expect((await jsonOf("show", id)).record).toMatchObject({ status: "open", resolution: null, verification: null });
  });

  test("duplicate close needs a different existing thread", async () => {
    const a = await created("A");
    const b = await created("B");
    expect((await thread("close", b, "--kind", "duplicate", "--reason", "same")).code).toBe(1);
    expect((await thread("close", b, "--kind", "duplicate", "--reason", "same", "--duplicate-of", b)).code).toBe(1);
    expect((await thread("close", b, "--kind", "duplicate", "--reason", "same", "--duplicate-of", a)).code).toBe(0);
    expect((await jsonOf("show", b)).record.resolution).toEqual({ kind: "duplicate", reason: "same", duplicate_of: a });
  });
});

describe("invalid records", () => {
  test("one bad record blocks every mutation with named guidance; reads stay usable but incomplete", async () => {
    const id = await created("Good");
    await writeFile(file("aa990-bad-record"), "not a record\n");

    for (const args of [["create", "More"], ["set", id, "--title", "X"], ["close", id, "--kind", "completed", "--reason", "r"]]) {
      const r = await thread(...args);
      expect(r.code).toBe(1);
      expect(r.errLines.join("\n")).toContain("threads/aa990-bad-record.md: ");
      expect(r.errLines.join("\n")).toContain("no records changed. Repair the file by hand, then retry.");
    }
    expect((await loadThreads(agents)).records.get(id)!.record.title).toBe("Good");

    const list = await thread("list");
    expect(list.code).toBe(1);
    expect(lines(list)).toEqual([`${id}  P2  open  Good`]);
    expect(list.errLines).toEqual([expect.stringContaining("threads/aa990-bad-record.md: "), "thread: incomplete — 1 invalid records"]);
    const show = await thread("show", id);
    expect(show.code).toBe(1);
    expect(show.outLines.join("\n")).toContain("Good");
    expect((await thread("show", "aa990-bad-record")).code).toBe(1);
  });
});

describe("status, doctor, and sync", () => {
  test("doctor warns about references to a renamed thread until tidy runs", async () => {
    const a = await created("Alpha", "--slug", "alpha");
    const b = await created("Beta", "--blocked-by", a);
    const next = `${a.slice(0, 5)}-gamma`;
    await cloneThread(agents, a, next);
    await rm(file(a));
    const doctor = (await run(["doctor"])).outLines.join("\n");
    expect(doctor).toContain(`proj: threads/ has 1 record naming a renamed thread by its old phrase (threads/${b}.md); run \`marrow thread tidy\``);
    expect((await run(["status"])).outLines.join("\n")).toContain("1 thread record naming a renamed thread by its old phrase");
    await thread("tidy");
    expect((await run(["doctor"])).outLines.join("\n")).not.toContain("old phrase");
    expect((await run(["status"])).outLines.join("\n")).not.toContain("old phrase");
  });

  test("status and doctor name invalid records and leftover temp files; clean projects pass", async () => {
    await created("Fine");
    const clean = (await run(["status"])).outLines.join("\n");
    expect(clean).not.toContain("invalid thread record");
    expect((await run(["doctor", "--verbose"])).outLines.join("\n")).toContain("thread records valid for 1 project worktree");

    await writeFile(file("aa990-bad-record"), "nope\n");
    await writeFile(path.join(agents, "threads", ".tmp-aaaaaa-1-abcd1234"), "partial");
    expect((await run(["status"])).outLines.join("\n")).toContain("1 invalid thread record");
    const doctor = (await run(["doctor"])).outLines.join("\n");
    expect(doctor).toContain("proj: threads/ has 1 invalid thread record (threads/aa990-bad-record.md) and 1 leftover temp file (.tmp-aaaaaa-1-abcd1234); edit or delete them by hand");
  });

  test("status lists user blockers on open and active threads, not deferred or closed ones", async () => {
    const open = await created("Open decision");
    expect((await thread("set", open, "--user-blocker", "pick a lint tool")).code).toBe(0);
    const parked = await created("Parked decision");
    expect((await thread("set", parked, "--user-blocker", "parked question", "--status", "deferred")).code).toBe(0);
    const out = (await run(["status"])).outLines.join("\n");
    expect(out).toContain("1 blocked on you");
    expect(out).toContain(`proj#${open}: pick a lint tool`);
    expect(out).not.toContain("parked question");
  });

  test("a project without threads/ is neither flagged nor required to have it", async () => {
    expect((await run(["status"])).outLines.join("\n")).not.toContain("thread");
    expect((await run(["doctor"])).outLines.join("\n")).not.toContain("threads/");
  });

  test("sync backs up malformed records and never stages temp files or the lock", async () => {
    await created("Kept");
    await writeFile(file("aa990-bad-record"), "malformed but backed up\n");
    await writeFile(path.join(agents, "threads", ".tmp-zzzzzz-9-feedbeef"), "abandoned");
    const lock = path.join((await git(["rev-parse", "--absolute-git-dir"], agents)).stdout, "marrow-threads.lock");
    await writeFile(lock, "{}");
    const r = await run(["sync", "proj", "-m", "threads"]);
    expect(r.code).toBe(0);
    const tracked = (await git(["ls-tree", "-r", "--name-only", "HEAD"], agents)).stdout.split("\n");
    expect(tracked).toContain("threads/aa990-bad-record.md");
    expect(tracked).toContain(".gitignore");
    expect(tracked.filter((n) => n.includes(".tmp-") || n.includes("lock"))).toEqual([]);
    expect((await git(["status", "--porcelain"], agents)).stdout).toBe("");
  });

  test("an empty ref value is an unknown thread, not an omitted option", async () => {
    const a = await created("A");
    const before = (await jsonOf("list", "--all")).length;
    for (const args of [
      ["create", "T", "--parent", ""], ["create", "T", "--blocked-by", ""],
      ["set", a, "--parent", ""], ["set", a, "--add-blocker", ""],
      ["close", a, "--kind", "completed", "--reason", "r", "--duplicate-of", ""],
      ["list", "--parent", ""],
    ]) {
      const r = await thread(...args);
      expect({ args, code: r.code }).toEqual({ args, code: 1 });
      expect(r.errLines.join("\n")).toContain("unknown thread");
    }
    expect((await jsonOf("list", "--all")).length).toBe(before);
    expect((await jsonOf("show", a)).record).toMatchObject({ parent: null, blocked_by: [], status: "open" });
  });

  test("create builds a dated id with a phrase, and refs resolve by prefix", async () => {
    const id = await created("Fix the stale writer lock message today", "--priority", "1");
    expect(id).toMatch(/^[a-hjkmnp-tv-z]{2}\d{3}-fix-stale-writer-lock$/);
    expect((await jsonOf("show", id.slice(0, 5))).record.id).toBe(id);
    expect((await jsonOf("show", "fix-stale-w")).record.id).toBe(id);
    expect((await thread("show", "fix")).code).toBe(0);
    expect(file(id)).toContain(`${id}.md`);
    const other = await created("Fix stale reads");
    expect(other.slice(0, 3)).toBe(id.slice(0, 3)); // same day
    expect(other.slice(3, 5)).not.toBe(id.slice(3, 5)); // a prefix is never reused
    const ambiguous = await thread("show", "fix-stale");
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.errLines.join("\n")).toContain("ambiguous ref fix-stale");
  });

  test("create --slug sets the phrase and rejects a bad slug without writing", async () => {
    const id = await created("Resolve open code-review findings from the thread build", "--slug", "review-findings");
    expect(id).toMatch(/^[a-hjkmnp-tv-z]{2}\d{3}-review-findings$/);
    expect((await jsonOf("show", "review-f")).record.title).toBe("Resolve open code-review findings from the thread build");
    for (const bad of ["Review Findings", "a-b-c-d-e", ""]) {
      const r = await thread("create", "Other", "--slug", bad);
      expect({ bad, code: r.code }).toEqual({ bad, code: 2 });
      expect(r.errLines.join("\n")).toContain("--slug must be one to four lowercase words");
    }
    expect((await jsonOf("list", "--all")).length).toBe(1);
  });

  test("rename changes the phrase, keeps the prefix, and old names still resolve with a note", async () => {
    const a = await created("Alpha work", "--slug", "alpha");
    const b = await created("Beta", "--parent", a);
    const prefix = a.slice(0, 5);
    const renamed = await thread("rename", a, "different-name");
    expect(renamed.code).toBe(0);
    expect(renamed.outLines).toEqual([`renamed proj#${a} to proj#${prefix}-different-name (updated references in 1)`]);
    expect((await jsonOf("show", b)).record.parent).toBe(`${prefix}-different-name`);

    const old = await thread("show", a, "--json");
    expect(old.code).toBe(0);
    expect(old.errLines).toEqual([`thread: ${a} is now ${prefix}-different-name`]);
    expect((await thread("rename", prefix)).outLines[0]).toContain("alpha-work"); // phrase from the title
    expect((await thread("rename", prefix, "Bad Phrase")).code).toBe(2);
    expect((await thread("rename", prefix, "alpha-work")).code).toBe(1); // already that phrase
  });

  test("tidy rewrites references to an old phrase", async () => {
    const a = await created("Alpha", "--slug", "alpha");
    const b = await created("Beta", "--blocked-by", a);
    const next = `${a.slice(0, 5)}-beta-two`;
    await cloneThread(agents, a, next);
    await rm(file(a));
    expect((await thread("tidy")).outLines).toEqual(["updated references in 1 records"]);
    expect((await jsonOf("show", b)).record.blocked_by).toEqual([next]);
    expect((await thread("tidy")).outLines).toEqual(["no stale references"]);
  });

  test("a title with no usable words needs --slug", async () => {
    const refused = await thread("create", "The of a");
    expect(refused.code).toBe(2);
    expect(refused.errLines.join("\n")).toContain("the title has no usable words for an id; pass --slug");
    expect(await created("The of a", "--slug", "placeholder")).toMatch(/^[a-hjkmnp-tv-z]{2}\d{3}-placeholder$/);
  });
});

// Mutations load, resolve refs, and validate under the writer lock, and prepare the ignore rule
// last (spec/cli.md -> thread -> Write protocol). A refused command changes nothing.
describe("refusals leave the project unchanged", () => {
  const RULE = "/threads/.tmp-*\n";
  const seedGraph = async () => {
    await seedThread(agents, "aa100-alpha");
    await seedThread(agents, "ab101-child", "Child", { parent: "aa100-alpha" });
    await seedThread(agents, "ac102-closed", "Closed", { status: "closed" });
    await seedThread(agents, "ad103-user", "User", { userBlocker: "ask" });
    await seedThread(agents, "ba200-other", "Other");
    await seedThread(agents, "ae104-twin", "Twin");
    await seedThread(agents, "ae104-twin2", "Twin two");
  };
  const zeros = "0".repeat(64);
  const REFUSED: Array<[string, string[], number]> = [
    ["create with an unknown parent", ["create", "X", "--parent", "zz999"], 1],
    ["create with an ambiguous blocker", ["create", "X", "--blocked-by", "ae104"], 1],
    ["set of an unknown thread", ["set", "zz999", "--title", "X"], 1],
    ["set of an ambiguous prefix", ["set", "ae104", "--title", "X"], 1],
    ["set with a stale --expect", ["set", "ba200", "--title", "X", "--expect", zeros], 3],
    ["set active with a user blocker", ["set", "ad103", "--status", "active"], 1],
    ["set --status closed", ["set", "ba200", "--status", "closed"], 2],
    ["a blocker to add and to remove", ["set", "ba200", "--add-blocker", "aa100", "--remove-blocker", "aa100-alpha"], 2],
    ["a blocker conflict with a stale --expect", ["set", "ba200", "--add-blocker", "aa100", "--remove-blocker", "aa100-alpha", "--expect", zeros], 2],
    ["a parent cycle", ["set", "aa100", "--parent", "ab101"], 1],
    ["close with an unfinished child", ["close", "aa100", "--kind", "completed", "--reason", "r"], 1],
    ["close of a closed thread", ["close", "ac102", "--kind", "completed", "--reason", "r"], 1],
    ["close with a stale --expect", ["close", "ba200", "--kind", "completed", "--reason", "r", "--expect", zeros], 3],
    ["close duplicate of an unknown thread", ["close", "ba200", "--kind", "duplicate", "--reason", "r", "--duplicate-of", "zz999"], 1],
    ["rename of an unknown thread", ["rename", "zz999", "x"], 1],
    ["rename to the current phrase", ["rename", "aa100", "alpha"], 1],
    ["rename with a stale --expect", ["rename", "aa100", "beta", "--expect", zeros], 3],
  ];

  for (const [label, gitignore] of [["no .gitignore", null], ["a custom .gitignore without a final newline", "scratch/"]] as const) {
    test(`with ${label}, refused commands leave .gitignore, records, and threads/ untouched`, async () => {
      await seedGraph();
      if (gitignore !== null) await writeFile(path.join(agents, ".gitignore"), gitignore);
      const before = await footprint(agents);
      for (const [name, args, code] of REFUSED) {
        const r = await thread(...args);
        expect({ name, code: r.code, out: r.outLines }).toEqual({ name, code, out: [] });
        expect({ name, ...(await footprint(agents)) }).toEqual({ name, ...before });
      }
      expect((await thread("tidy")).outLines).toEqual(["no stale references"]);
      expect(await footprint(agents)).toEqual(before);
    });
  }

  test("a usage conflict between resolved blockers beats a stale --expect; a stale --expect beats an operation refusal", async () => {
    await seedGraph();
    const conflict = await thread("set", "ba200", "--add-blocker", "aa100", "--remove-blocker", "aa100-alpha", "--expect", zeros);
    expect(conflict.code).toBe(2);
    expect(conflict.errLines.join("\n")).toContain("--add-blocker and --remove-blocker conflict for aa100-alpha");
    expect(conflict.errLines.join("\n")).toContain("usage: marrow thread set <ref>");
    expect((await thread("set", "ad103", "--status", "active", "--expect", zeros)).code).toBe(3);
    // Resolution comes first: an unknown ref is exit 1 even beside a conflict on other refs.
    expect((await thread("set", "ba200", "--add-blocker", "aa100", "--remove-blocker", "aa100-alpha", "--add-blocker", "zz999")).code).toBe(1);
  });

  test("an invalid first create does not create threads/", async () => {
    const before = await footprint(agents);
    expect(before).toEqual({ gitignore: null, threads: null });
    for (const args of [["create", "X", "--parent", "zz999"], ["create", "X", "--blocked-by", ""]]) expect((await thread(...args)).code).toBe(1);
    expect(await footprint(agents)).toEqual(before);
  });

  test("an invalid record blocks every verb before the rule is installed", async () => {
    await seedGraph();
    await writeFile(file("aa990-bad-record"), "not a record\n");
    const before = await footprint(agents);
    for (const args of [["create", "X"], ["set", "ba200", "--title", "X"], ["close", "ba200", "--kind", "completed", "--reason", "r"], ["rename", "ba200", "x"], ["tidy"]]) {
      const r = await thread(...args);
      expect({ args, code: r.code }).toEqual({ args, code: 1 });
      expect(r.errLines.join("\n")).toContain("no records changed. Repair the file by hand, then retry.");
    }
    expect(await footprint(agents)).toEqual(before);
  });

  test("the first successful set, close, rename, create, or stale-reference tidy installs the rule once", async () => {
    const first = async (args: string[]) => {
      const r = await thread(...args);
      expect({ args, code: r.code }).toEqual({ args, code: 0 });
      expect((await footprint(agents)).gitignore).toBe(RULE);
    };
    await seedGraph();
    await first(["set", "ba200", "--title", "Retitled"]);
    await thread("set", "ba200", "--title", "Again");
    expect((await footprint(agents)).gitignore).toBe(RULE);

    for (const [args, seed] of [
      [["close", "ba200", "--kind", "completed", "--reason", "done"], async () => seedThread(agents, "ba200-other")],
      [["rename", "ba200", "renamed"], async () => seedThread(agents, "ba200-other")],
      [["create", "Fresh", "--slug", "fresh"], async () => undefined],
    ] as const) {
      await rm(path.join(agents, ".gitignore"));
      await rm(path.join(agents, "threads"), { recursive: true });
      await seed();
      await first([...args]);
    }

    await rm(path.join(agents, ".gitignore"));
    await rm(path.join(agents, "threads"), { recursive: true });
    await seedThread(agents, "aa100-alpha");
    await seedThread(agents, "ab101-dep", "Dep", { blockedBy: ["aa100-alpha"] });
    await rm(file("aa100-alpha"));
    await seedThread(agents, "aa100-beta", "Alpha");
    await first(["tidy"]);
  });
});

describe("refs resolve under the lock", () => {
  test("an old phrase resolves to the renamed thread: notice on stderr, output names the real id", async () => {
    await seedThread(agents, "aa100-beta", "Beta");
    await seedThread(agents, "ba200-dep", "Dep");
    const note = "thread: aa100-alpha is now aa100-beta";
    const set = await thread("set", "aa100-alpha", "--title", "Retitled");
    expect(set).toMatchObject({ code: 0, outLines: ["updated proj#aa100-beta"], errLines: [note] });

    const block = await thread("set", "ba200", "--add-blocker", "aa100-alpha");
    expect(block).toMatchObject({ code: 0, outLines: ["updated proj#ba200-dep"], errLines: [note] });
    expect((await jsonOf("show", "ba200")).record.blocked_by).toEqual(["aa100-beta"]);

    const stale = await thread("set", "aa100-alpha", "--title", "Nope", "--expect", "0".repeat(64));
    expect(stale.code).toBe(3);
    expect(stale.errLines[0]).toBe(note);

    const closed = await thread("close", "aa100-alpha", "--kind", "completed", "--reason", "done");
    expect(closed).toMatchObject({ code: 0, outLines: ["closed proj#aa100-beta"], errLines: [note] });
  });

  test("create and rename report ids they resolved themselves", async () => {
    await seedThread(agents, "aa100-beta", "Beta");
    const child = await thread("create", "Child", "--slug", "child", "--parent", "proj#aa100-alpha");
    expect(child.code).toBe(0);
    expect(child.errLines).toEqual(["thread: aa100-alpha is now aa100-beta"]);
    const childId = child.outLines[0].replace("created proj#", "");
    expect((await jsonOf("show", childId)).record.parent).toBe("aa100-beta");

    const renamed = await thread("rename", "proj#aa100-alpha", "gamma");
    expect(renamed.outLines).toEqual(["renamed proj#aa100-beta to proj#aa100-gamma (updated references in 1)"]);
    expect(renamed.errLines).toEqual(["thread: aa100-alpha is now aa100-beta"]);
  });

  test("a usage refusal from the store still reports the notice for a ref resolved through an old phrase", async () => {
    await seedThread(agents, "aa100-beta", "The of a");
    await seedThread(agents, "ba200-dep", "Dep");
    const note = "thread: aa100-alpha is now aa100-beta";
    const before = await footprint(agents);

    const set = await thread("set", "ba200", "--add-blocker", "aa100-alpha", "--remove-blocker", "aa100-beta");
    expect(set.code).toBe(2);
    expect(set.outLines).toEqual([]);
    expect(set.errLines[0]).toBe(note);
    expect(set.errLines.join("\n")).toContain("conflict");
    expect(set.errLines.join("\n")).toContain("usage: marrow thread set <ref>");

    const rename = await thread("rename", "aa100-alpha");
    expect(rename.code).toBe(2);
    expect(rename.outLines).toEqual([]);
    expect(rename.errLines[0]).toBe(note);
    expect(rename.errLines.join("\n")).toContain("the title has no usable words for a phrase; pass one");
    expect(rename.errLines.join("\n")).toContain("usage: marrow thread rename <ref>");
    expect(await footprint(agents)).toEqual(before);
  });

  test("a project-qualified ref for another project, and an ambiguous prefix, are refused with exit 1", async () => {
    await seedThread(agents, "aa100-alpha");
    await seedThread(agents, "aa100-copy");
    const wrong = await thread("set", "other#aa100-alpha", "--title", "X");
    expect(wrong.code).toBe(1);
    expect(wrong.errLines.join("\n")).toContain("names a different project");
    const ambiguous = await thread("set", "aa100", "--title", "X");
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.errLines.join("\n")).toContain("ambiguous ref aa100: matches aa100-alpha, aa100-copy");
  });

  test("rename with no phrase and a title without usable words is a usage error, and writes nothing", async () => {
    await seedThread(agents, "aa100-stop", "The of a");
    const before = await footprint(agents);
    const r = await thread("rename", "aa100");
    expect(r.code).toBe(2);
    expect(r.errLines.join("\n")).toContain("the title has no usable words for a phrase; pass one");
    expect(r.errLines.join("\n")).toContain("usage: marrow thread rename <ref>");
    expect(await footprint(agents)).toEqual(before);
  });
});

describe("conflict markers", () => {
  const MARKED = "<<<<<<< Updated upstream\nours\n=======\ntheirs\n>>>>>>> Stashed changes\n";
  const warning = (id: string) => `thread: WARN threads/${id}.md has conflict markers; resolve them by hand`;
  const gitOk = async (...args: string[]) => expect((await git(args, agents)).code).toBe(0);
  const append = async (id: string, text: string) => writeFile(file(id), (await readFile(file(id), "utf8")) + text);
  const commit = async (message: string) => {
    await gitOk("add", "-A");
    await gitOk("commit", "-qm", message);
  };

  test("a conflicted stash pop: list and show warn on stderr, stdout and exit code as before", async () => {
    await setTestIdentity(agents);
    const id = await created("Alpha");
    const other = await created("Beta");
    await commit("base");
    const before = (await thread("list")).outLines;
    await append(id, "stashed\n");
    await gitOk("stash", "push");
    await append(id, "committed\n");
    await commit("theirs");
    expect((await git(["stash", "pop"], agents)).code).not.toBe(0);

    const list = await thread("list");
    expect(list.code).toBe(0);
    expect(list.outLines).toEqual(before);
    expect(list.errLines).toEqual([warning(id)]);
    for (const ref of [id, other]) {
      const show = await thread("show", ref);
      expect(show.code).toBe(0);
      expect(show.errLines).toEqual([warning(id)]);
      expect(show.outLines.join("\n")).not.toContain("WARN");
    }
    expect((await jsonOf("show", id)).body).toContain("<<<<<<< ");
    expect((await thread("list", "--state", "closed")).errLines).toEqual([warning(id)]);
  });

  test("a marked file that does not parse, or is not UTF-8, is still named", async () => {
    const id = await created("Alpha");
    await writeFile(file("aa990-unparsed"), MARKED);
    await writeFile(file("aa991-binary"), Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from(MARKED)]));
    const warnings = [warning("aa990-unparsed"), warning("aa991-binary")];

    const list = await thread("list");
    expect(list.code).toBe(1);
    expect(lines(list)).toEqual([`${id}  P2  open  Alpha`]);
    expect(list.errLines).toEqual([
      ...warnings,
      expect.stringContaining("threads/aa990-unparsed.md: "),
      "threads/aa991-binary.md: file is not valid UTF-8",
      "thread: incomplete — 2 invalid records",
    ]);
    const show = await thread("show", "aa990-unparsed");
    expect(show.code).toBe(1);
    expect(show.outLines).toEqual([]);
    expect(show.errLines.slice(0, 2)).toEqual(warnings);
  });

  test("a setext underline draws no warning", async () => {
    const id = await created("Alpha");
    await append(id, "\nHeading\n=======\n");
    expect((await thread("list")).errLines).toEqual([]);
    expect((await thread("show", id)).errLines).toEqual([]);
  });
});
