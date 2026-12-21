import { afterEach, describe, expect, test } from "bun:test";
import { chmod, rm, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { cli, normalize, spawnEnv, withoutWallTime, type World } from "./cli";
import { assertSafe, GuardError } from "./guard";
import { utcDayPrefix } from "./probe";
import { assignRoles, countOps, generateCalendar, weekdayOf } from "./calendar";
import { Executor } from "./activity";
import { runCalendarOnly } from "./drive";
import { dryEnv, realEnv } from "./env";
import { Model } from "./model";
import { planCalendar } from "./plan";
import { DEFAULT_PROFILE, scaled, validateProfile } from "./profile";
import { runSim } from "./run";
import { attachProject, buildWorld, NAMES } from "./world";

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
    const a = await runSim({ seed: 1, days: 1, probe: false, activity: false });
    const b = await runSim({ seed: 1, days: 1, probe: false, activity: false });
    expect(a.ops.length).toBe(12);
    expect(withoutWallTime(a.ops)).toEqual(withoutWallTime(b.ops));
    const c = await runSim({ seed: 2, days: 1, probe: false, activity: false });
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

describe("profile", () => {
  test("rejects an unknown role and scales creation rates only", () => {
    expect(() => validateProfile({ ...DEFAULT_PROFILE, projectRoles: ["nope"] })).toThrow();
    const half = scaled(DEFAULT_PROFILE, 0.5);
    for (const [k, r] of Object.entries(DEFAULT_PROFILE.roles)) expect(half.roles[k].createsPerActiveDay).toBeCloseTo(r.createsPerActiveDay / 2);
    expect(half.closeRate).toBe(DEFAULT_PROFILE.closeRate);
  });
});

describe("calendar", () => {
  const cal = generateCalendar(NAMES, DEFAULT_PROFILE, 1, 30);
  test("is deterministic and differs by seed", () => {
    expect(generateCalendar(NAMES, DEFAULT_PROFILE, 1, 30)).toEqual(cal);
    expect(generateCalendar(NAMES, DEFAULT_PROFILE, 2, 30)).not.toEqual(cal);
  });
  test("has no thread work on weekends, daily status and weekly doctor and refresh", () => {
    for (const d of cal) {
      const work = d.ops.some((o) => o.type === "create" || o.type === "close");
      if (weekdayOf(d.day) === 0 || weekdayOf(d.day) === 6) expect(work).toBe(false);
    }
    const n = countOps(cal);
    expect(n.status).toBe(30);
    expect(n.doctor).toBe(4);
    expect(n.refresh).toBe(4);
    expect(n.create).toBeGreaterThan(150);
  });
  test("the dormant project stops after day 10", () => {
    const assigned = assignRoles(NAMES, DEFAULT_PROFILE, 1);
    const dormant = NAMES.find((n) => DEFAULT_PROFILE.roles[assigned[n]].dormantAfterDay !== undefined)!;
    const late = cal.filter((d) => d.day >= 10).flatMap((d) => d.ops).filter((o) => o.project === dormant && (o.type === "create" || o.type === "state"));
    expect(late).toEqual([]);
  });
});

describe("model", () => {
  const make = () => {
    const m = new Model();
    const a = m.add("p", { id: "a", title: "a", parent: null, blockers: [], createdDay: 0 });
    const b = m.add("p", { id: "b", title: "b", parent: a.key, blockers: [], createdDay: 0 });
    const c = m.add("p", { id: "c", title: "c", parent: null, blockers: [a.key], createdDay: 0 });
    return { m, a, b, c };
  };
  test("closes only leaves", () => {
    const { m, b, c } = make();
    expect(m.closable("p").map((t) => t.key).sort()).toEqual([b.key, c.key].sort());
    expect(m.counts("p")).toMatchObject({ total: 3, open: 3, closed: 0 });
  });
  test("refuses cycles through parents, children and blockers", () => {
    const { m, a, b, c } = make();
    expect(m.reparentOk("p", a.key, b.key)).toBe(false); // a under its own child
    expect(m.reparentOk("p", a.key, a.key)).toBe(false);
    expect(m.reparentOk("p", b.key, c.key)).toBe(true);
    expect(m.reparentOk("p", c.key, a.key)).toBe(false); // a would wait on c, which waits on a
    expect(m.blockerOk("p", a.key, c.key)).toBe(false); // c is already blocked by a
    expect(m.blockerOk("p", b.key, a.key)).toBe(false); // a waits on its child b
    expect(m.blockerOk("p", c.key, b.key)).toBe(true);
    expect(m.createOk("p", b.key, a.key)).toBe(false); // a waits on b, a new child of b would wait on a
    expect(m.createOk("p", c.key, b.key)).toBe(true);
  });
  test("every illegal case is one the checks refuse", () => {
    const { m } = make();
    const cases = m.illegal("p");
    expect(cases.map((x) => x.kind).sort()).toEqual(["blocker-cycle", "blocker-cycle", "close-with-open-child", "parent-cycle"]);
    for (const x of cases) {
      if (x.kind === "parent-cycle") expect(m.reparentOk("p", x.key, x.target!)).toBe(false);
      if (x.kind === "blocker-cycle") expect(m.blockerOk("p", x.key, x.target!)).toBe(false);
      if (x.kind === "close-with-open-child") expect(m.closable("p").map((t) => t.key)).not.toContain(x.key);
    }
  });
});

describe("normalize", () => {
  test("rewrites hashes with a digit and keeps plain words", async () => {
    const w = await world();
    expect(normalize(w, "defaced decade abcdefa 1a2b3c4 deadbeef1")).toBe("defaced decade abcdefa <hash> <hash>");
  });
});

describe("hand edits", () => {
  test("refuse targets outside the temp root, including .. and symlinks", async () => {
    const w = await world();
    const env = realEnv(w);
    const name = w.projects[0].name;
    await expect(env.write(name, "../../../escape.txt", "x", false)).rejects.toThrow(GuardError);
    await symlink(tmpdir(), path.join(w.projects[0].paths.A, "link"));
    await expect(env.write(name, "link/escape.txt", "x", true)).rejects.toThrow(GuardError);
    await env.write(name, ".agents/ok.md", "x", false);
  });
});

describe("doctor classifier", () => {
  const fail = (p: string) => `FAIL  ${p}: parent repo (/x/${p}) does not ignore .agents\n`;
  const run = async (stdout: string, code = 1, stderr = "") => {
    const env = { ...dryEnv(NAMES, ["echo"]), async run() { return { seq: 0, code, stdout, stderr, ms: 1 }; } };
    const ex = new Executor(env, new Model(), 1, DEFAULT_PROFILE);
    await ex.exec({ type: "doctor", offsetSec: 0 }, 0);
    return ex;
  };
  test("accepts only the anchored line for a bare project at exit 1", async () => {
    expect((await run(fail("echo") + "doctor: FAIL (1 failure)\n")).expectedFailures.length).toBe(1);
    expect((await run(fail("alpha"))).unexpected.length).toBe(1);
    expect((await run(fail("echo") + "FAIL  vault is broken\n")).unexpected.length).toBe(1);
    expect((await run(fail("echo"), 2)).unexpected.length).toBe(1);
    expect((await run(fail("echo"), 1, "boom")).unexpected.length).toBe(1);
    expect((await run("note: FAIL echo: parent repo (x) does not ignore .agents\n")).unexpected.length).toBe(1);
  });
});

describe("activity (dry)", () => {
  test("a calendar-only run is deterministic and counts hand edits apart from calls", async () => {
    const a = await runCalendarOnly(1, 10);
    const b = await runCalendarOnly(1, 10);
    expect(b.threads).toEqual(a.threads);
    expect(a.handEdits.count).toBeGreaterThan(0);
    expect(a.unexpected).toEqual([]);
    expect(a.cliCalls["thread create"]).toBeGreaterThan(0);
  });
  test("a fixed scale gives the same calendar whatever the timings", () => {
    const fast = { "thread create": 10, "thread close": 10, "thread set": 10, "thread rename": 10, sync: 10, status: 10, doctor: 10, refresh: 10 };
    const slow = { ...fast, "thread create": 400 };
    const a = planCalendar(NAMES, DEFAULT_PROFILE, 1, 10, fast, 0.5);
    const b = planCalendar(NAMES, DEFAULT_PROFILE, 1, 10, slow, 0.5);
    expect(b.calendar).toEqual(a.calendar);
    expect(a.scale).toMatchObject({ factor: 0.5, source: "fixed" });
  });
  test("scales the rates down once, to within the budget, and fails when it cannot", () => {
    const at = (ms: number) => ({ "thread create": ms, "thread close": ms, "thread set": ms, "thread rename": ms, sync: ms, status: ms, doctor: ms, refresh: ms });
    const { scale } = planCalendar(NAMES, DEFAULT_PROFILE, 1, 30, at(1200));
    expect(scale.factor).toBeLessThan(1);
    expect(scale.scaledEstimateMs).toBeLessThanOrEqual(scale.budgetMs);
    expect(() => planCalendar(NAMES, DEFAULT_PROFILE, 1, 30, at(5000))).toThrow(/budget/);
    expect(() => planCalendar(NAMES, DEFAULT_PROFILE, 1, 30, at(1200), 1)).toThrow(/over the/);
  });
  test("a command without a measurement is estimated and recorded", () => {
    const { scale } = planCalendar(NAMES, DEFAULT_PROFILE, 1, 5, { "thread create": 50, "thread close": 50, sync: 50, status: 50, doctor: 50, refresh: 50 });
    expect(scale.estimatedCommands).toEqual(["thread rename", "thread set"]);
  });
});
