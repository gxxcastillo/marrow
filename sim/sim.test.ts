import { afterEach, describe, expect, test } from "bun:test";
import { chmod, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { cli, spawnEnv, withoutWallTime, type World } from "./cli";
import { assertSafe, GuardError } from "./guard";
import { utcDayPrefix } from "./probe";
import { runSim } from "./run";
import { attachProject, buildWorld } from "./world";

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await rm(w.root, { recursive: true, force: true });
});

async function world(seed = 1): Promise<World> {
  const w = await buildWorld(seed);
  worlds.push(w);
  return w;
}

const guardInput = (w: World) => ({
  root: w.root, env: spawnEnv(w, "A", w.now), cwd: w.machines.A.projectsRoot, projectPaths: w.projects.flatMap((p) => Object.values(p.paths)),
});

describe("guard", () => {
  test("accepts the world it was built for", async () => {
    const input = guardInput(await world());
    expect(() => assertSafe(input)).not.toThrow();
  });

  test("refuses MARROW_HOME at the real vault", async () => {
    const w = await world();
    const input = guardInput(w);
    const realVault = path.join(userInfo().homedir, ".marrow");
    expect(() => assertSafe({ ...input, env: { ...input.env, MARROW_HOME: realVault } })).toThrow(GuardError);
    expect(() => assertSafe({ ...input, env: { ...input.env, MARROW_HOME: path.join(realVault, "vault.git") } })).toThrow(GuardError);
  });

  test("refuses an unset MARROW_HOME and a HOME outside the root", async () => {
    const input = guardInput(await world());
    const { MARROW_HOME: _unset, ...withoutHome } = input.env;
    expect(() => assertSafe({ ...input, env: withoutHome })).toThrow(/MARROW_HOME is unset/);
    expect(() => assertSafe({ ...input, env: { ...input.env, HOME: userInfo().homedir } })).toThrow(/HOME/);
  });

  test("refuses a project path outside the temp root", async () => {
    const input = guardInput(await world());
    const outside = path.join(userInfo().homedir, "dev", "somewhere");
    expect(() => assertSafe({ ...input, projectPaths: [...input.projectPaths, outside] })).toThrow(/outside the temp root/);
    expect(() => assertSafe({ ...input, projectPaths: [path.join(tmpdir(), "elsewhere")] })).toThrow(GuardError);
  });

  test("refuses an outside absolute path in args but allows option values", async () => {
    const w = await world();
    const input = guardInput(w);
    expect(() => assertSafe({ ...input, args: ["attach", path.join(userInfo().homedir, "real")] })).toThrow(/outside the temp root/);
    expect(() => assertSafe({ ...input, args: ["sync", "--project=/etc/passwd"] })).toThrow(GuardError);
    expect(() => assertSafe({ ...input, args: ["thread", "create", "--project", "alpha", "-m", "a message"] })).not.toThrow();
    expect(() => assertSafe({ ...input, args: ["attach", w.projects[0].paths.A] })).not.toThrow();
  });

  test("cli() refuses an outside path argument before spawn and logs nothing", async () => {
    const w = await world();
    await expect(cli(w, "A", ["attach", "/Users/x/real"])).rejects.toThrow(GuardError);
    expect(w.ops.length).toBe(0);
  });

  test("refuses a PATH where gh is reachable", async () => {
    const w = await world();
    const input = guardInput(w);
    await Bun.write(path.join(w.root, "fake-bin", "gh"), "#!/bin/sh\n");
    await chmod(path.join(w.root, "fake-bin", "gh"), 0o755);
    expect(() => assertSafe({ ...input, env: { ...input.env, PATH: `${path.join(w.root, "fake-bin")}:${input.env.PATH}` } })).toThrow(/gh is reachable/);
    expect(() => assertSafe({ ...input, env: { ...input.env, GH_TOKEN: "x" } })).toThrow(/GH_TOKEN/);
  });

  test("cli() re-checks before every spawn and records nothing when it refuses", async () => {
    const w = await world();
    const before = w.ops.length;
    w.projects[0].paths.A = path.join(userInfo().homedir, "dev", "not-in-the-world");
    await expect(cli(w, "A", ["--version"])).rejects.toThrow(GuardError);
    expect(w.ops.length).toBe(before);
  });
});

describe("determinism", () => {
  test("two runs with seed 1 give identical logs ignoring wall time", async () => {
    const a = await runSim({ seed: 1, days: 1, probe: false });
    const b = await runSim({ seed: 1, days: 1, probe: false });
    expect(a.ops.length).toBe(12);
    expect(withoutWallTime(a.ops)).toEqual(withoutWallTime(b.ops));
    const c = await runSim({ seed: 2, days: 1, probe: false });
    expect(withoutWallTime(c.ops)).not.toEqual(withoutWallTime(a.ops));
  }, 120_000);
});

describe("clock preload", () => {
  test("a thread created under 2026-01-15 gets that day's prefix and created_at", async () => {
    const w = await world();
    const project = w.projects.find((p) => p.kind === "ignored")!;
    expect((await attachProject(w, "A", project)).code).toBe(0);
    const now = "2026-01-15T12:00:00Z";
    const created = await cli(w, "A", ["thread", "create", "Dated thread"], { cwd: project.paths.A, now });
    expect(created.code).toBe(0);
    const id = /#(\S+)/.exec(created.stdout)![1];
    expect(id.startsWith(utcDayPrefix(now))).toBe(true);
    const shown = await cli(w, "A", ["thread", "show", id, "--json"], { cwd: project.paths.A, now });
    expect(JSON.parse(shown.stdout).record.created_at).toStartWith("2026-01-15T12:00:00");
  }, 60_000);
});
