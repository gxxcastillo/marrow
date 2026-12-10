import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { main } from "../src/cli";
import { addProjectWorktree, makeFixture, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";
import { footprint } from "./thread-seed";

let fx: Fixture;
let agents: string;

beforeEach(async () => {
  fx = await makeFixture();
  agents = await addProjectWorktree(fx, "proj");
});
afterEach(() => fx.cleanup());

const thread = (...args: string[]) => captureLogs(() => main(["thread", ...args, "--project", "proj"], fx.marrowHome, fx.toolRoot));

// stdin cases run the real executable, with MARROW_HOME pointing at the fixture vault.
function spawnCreate<In extends "pipe" | Uint8Array | number>(stdin: In, ...args: string[]) {
  return Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/cli.ts"), "thread", "create", ...args, "--project", "proj"], {
    env: { ...process.env, MARROW_HOME: fx.marrowHome },
    stdin, stdout: "pipe", stderr: "pipe",
  });
}

async function outcome(proc: ReturnType<typeof spawnCreate<Uint8Array | number>>) {
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out.trim(), err };
}

const piped = (input: string | Uint8Array, ...args: string[]) =>
  outcome(spawnCreate(typeof input === "string" ? new TextEncoder().encode(input) : input, ...args));

const idOf = (line: string): string => line.replace("created proj#", "");
const file = (id: string) => path.join(agents, "threads", `${id}.md`);
// Everything after the metadata block's closing fence.
const afterFence = async (id: string): Promise<string> => {
  const text = await readFile(file(id), "utf8");
  return text.slice(text.indexOf("\n```\n") + "\n```".length);
};
const createdWith = async (...args: string[]): Promise<string> => {
  const r = await thread("create", "Body case", ...args);
  expect({ code: r.code, err: r.errLines }).toEqual({ code: 0, err: [] });
  return idOf(r.outLines[0]);
};

describe("thread create --body", () => {
  test("without it the text after the fence is the empty Context heading", async () => {
    expect(await afterFence(await createdWith())).toBe("\n\n## Context\n");
  });

  // The pipe is never closed, so a command that read stdin would not exit.
  test("stdin is not read unless --body - asks for it", async () => {
    const proc = spawnCreate("pipe" as const, "Body case");
    const timer = setTimeout(() => proc.kill(), 10_000);
    try {
      proc.stdin!.write("ignored\n");
      proc.stdin!.flush();
      expect(await proc.exited).toBe(0);
      expect(proc.signalCode).toBeNull();
      expect(await afterFence(idOf((await new Response(proc.stdout).text()).trim()))).toBe("\n\n## Context\n");
    } finally {
      clearTimeout(timer);
      proc.kill();
    }
  }, 20_000);

  test("a stdin that cannot be read exits 1 with one line and writes nothing", async () => {
    const before = await footprint(agents);
    const fd = openSync(fx.marrowHome, "r");
    try {
      const r = await outcome(spawnCreate(fd, "Body case", "--body", "-"));
      expect({ code: r.code, out: r.out }).toEqual({ code: 1, out: "" });
      expect(r.err.trimEnd().split("\n")).toEqual([expect.stringContaining("cannot read the body from stdin")]);
    } finally {
      closeSync(fd);
    }
    expect(await footprint(agents)).toEqual(before);
  });

  test("an argument goes under the Context heading, and a list uses --body=", async () => {
    expect(await afterFence(await createdWith("--body", "One line."))).toBe("\n\n## Context\n\nOne line.\n");
    expect(await afterFence(await createdWith("--body=- a\n- b"))).toBe("\n\n## Context\n\n- a\n- b\n");
  });

  test("a separate value that starts with a dash is a usage error naming --body=", async () => {
    const before = await footprint(agents);
    const r = await thread("create", "Body case", "--body", "- a");
    expect(r.code).toBe(2);
    expect(r.errLines.join("\n")).toContain("--body=");
    expect(await footprint(agents)).toEqual(before);
  });

  test("CRLF and blank lines at the ends are normalized; inner text and indentation stay", async () => {
    const r = await piped("\r\n  \r\r\n    code\r\r\n\r\n```json\r\n{}\r\n```\r\n\r\n  \r\n", "Body case", "--body", "-");
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(await afterFence(idOf(r.out))).toBe("\n\n## Context\n\n    code\n\n```json\n{}\n```\n");
  });

  test("a body with a json fence round-trips through show, set, and rename", async () => {
    const body = "```json\n{\"id\": \"x\"}\n```\n\n---\n- done";
    const expected = `## Context\n\n${body}\n`;
    const r = await piped(`${body}\n`, "Body case", "--body=-");
    const id = idOf(r.out);
    const shown = async (ref: string) => JSON.parse((await thread("show", ref, "--json")).outLines.join("\n")).body;
    expect(await shown(id)).toBe(expected);
    expect((await thread("set", id, "--priority", "1")).code).toBe(0);
    expect(await shown(id)).toBe(expected);
    expect((await thread("rename", id, "other-words")).code).toBe(0);
    const renamed = `${id.slice(0, 5)}-other-words`;
    expect(await shown(renamed)).toBe(expected);
    expect(await afterFence(renamed)).toBe(`\n\n${expected}`);
  });

  test("a large body from stdin is stored whole", async () => {
    const body = "x".repeat(1_000_000);
    const r = await piped(body, "Body case", "--body", "-");
    expect(r.code).toBe(0);
    expect(await afterFence(idOf(r.out))).toBe(`\n\n## Context\n\n${body}\n`);
  });

  test("an empty or non-UTF-8 body exits 2 and writes nothing", async () => {
    const before = await footprint(agents);
    for (const value of ["", " \n\t\r\n"]) {
      const r = await thread("create", "Body case", "--body", value);
      expect(r.code).toBe(2);
      expect(r.errLines.join("\n")).toContain("the body is empty");
      expect(r.errLines.join("\n")).toContain("usage: marrow thread create");
    }
    const cases: Array<[Uint8Array | string, string]> = [["", "the body is empty"], ["\n\n", "the body is empty"], [new Uint8Array([0x61, 0xff, 0x62]), "not valid UTF-8"]];
    for (const [input, message] of cases) {
      const r = await piped(input, "Body case", "--body", "-");
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toContain(message);
    }
    expect(await footprint(agents)).toEqual(before);
  });

  test("--help documents the option", async () => {
    const help = (await thread("create", "--help")).outLines.join("\n");
    expect(help).toContain("[--body <text>|-]");
    expect(help).toContain("--body -");
  });
});
