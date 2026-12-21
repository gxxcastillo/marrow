import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, stat, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { cli, normalize, randomSeed, spawnEnv, withoutWallTime, type World } from "./cli";
import { assertOutputPath, assertSafe, GuardError } from "./guard";
import { utcDayPrefix } from "./probe";
import { assignRoles, countOps, generateCalendar, weekdayOf } from "./calendar";
import { Executor } from "./activity";
import { addMachineB, addScenarios, scenarioDays, SCENARIOS } from "./calendar-b";
import { expectedFailure, rejectedBranches, syncDone } from "./classify";
import { prefixOf } from "./collision";
import { Fleet } from "./fleet";
import { makeFixture } from "./fixture";
import { follow, printedSteps } from "./reconcile";
import { keepBoth, verifyConflicts } from "./conflict";
import { judgeView } from "./view";
import { issueLines, noWorseThan, type Step } from "./scenario-ctx";
import { bucketOf, timingByDay } from "./timing";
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

// One world, built once, for tests that only read it. Tests that run commands or write build their own.
let shared: World;
beforeAll(async () => { shared = await buildWorld(1); }, 120_000);
afterAll(async () => { if (shared) await rm(shared.root, { recursive: true, force: true }); });

const SLOW = 120_000; // every world-building test: dozens of git spawns

async function world(seed = 1): Promise<World> {
  const w = await buildWorld(seed);
  worlds.push(w);
  return w;
}

const guardInput = (w: World) => ({
  root: w.root, args: ["status"], env: spawnEnv(w, "A", w.now), cwd: w.machines.A.projectsRoot, projectPaths: w.projects.flatMap((p) => Object.values(p.paths)),
});

describe("guard", () => {
  test("accepts the world it was built for", async () => {
    const input = guardInput(shared);
    expect(() => assertSafe(input)).not.toThrow();
  });

  test("refuses MARROW_HOME at the real vault", async () => {
    const w = shared;
    const input = guardInput(w);
    const realVault = path.join(userInfo().homedir, ".marrow");
    expect(() => assertSafe({ ...input, env: { ...input.env, MARROW_HOME: realVault } })).toThrow(GuardError);
    expect(() => assertSafe({ ...input, env: { ...input.env, MARROW_HOME: path.join(realVault, "vault.git") } })).toThrow(GuardError);
  });

  test("refuses an unset MARROW_HOME and a HOME outside the root", async () => {
    const input = guardInput(shared);
    const { MARROW_HOME: _unset, ...withoutHome } = input.env;
    expect(() => assertSafe({ ...input, env: withoutHome })).toThrow(/MARROW_HOME is unset/);
    expect(() => assertSafe({ ...input, env: { ...input.env, HOME: userInfo().homedir } })).toThrow(/HOME/);
  });

  test("refuses a project path outside the temp root", async () => {
    const input = guardInput(shared);
    const outside = path.join(userInfo().homedir, "dev", "somewhere");
    expect(() => assertSafe({ ...input, projectPaths: [...input.projectPaths, outside] })).toThrow(/outside the temp root/);
    expect(() => assertSafe({ ...input, projectPaths: [path.join(tmpdir(), "elsewhere")] })).toThrow(GuardError);
  });

  test("refuses an outside absolute path in args but allows option values", async () => {
    const w = shared;
    const input = guardInput(w);
    expect(() => assertSafe({ ...input, args: ["attach", path.join(userInfo().homedir, "real")] })).toThrow(/outside the temp root/);
    expect(() => assertSafe({ ...input, args: ["sync", "--project=/etc/passwd"] })).toThrow(GuardError);
    expect(() => assertSafe({ ...input, args: ["thread", "create", "--project", "alpha", "-m", "a message"] })).not.toThrow();
    expect(() => assertSafe({ ...input, args: ["attach", w.projects[0].paths.A] })).not.toThrow();
  });

  test("the command allowlist refuses publish, update and unknown thread subcommands, for marrow only", () => {
    const input = guardInput(shared);
    for (const args of [["publish", "o/r"], ["update"], ["thread", "delete", "x"], ["thread"], []]) {
      expect(() => assertSafe({ ...input, args })).toThrow(/allowlist/);
    }
    for (const args of [["--version"], ["attach", shared.projects[0].paths.A], ["thread", "show", "x", "--json"], ["refresh"], ["doctor"]]) {
      expect(() => assertSafe({ ...input, args })).not.toThrow();
    }
    expect(() => assertSafe({ ...input, tool: "git", args: ["stash"] })).not.toThrow();
  });

  test("output paths inside a real vault or a .agents directory are refused", () => {
    expect(() => assertOutputPath(path.join(userInfo().homedir, ".marrow", "out.json"))).toThrow(GuardError);
    expect(() => assertOutputPath(path.join(tmpdir(), "x", ".agents", "report"))).toThrow(GuardError);
    expect(() => assertOutputPath(path.join(tmpdir(), "marrow-sim-out", "ok.json"))).not.toThrow();
  });

  test("cli() refuses an outside path argument before spawn and logs nothing", async () => {
    const w = await world();
    await expect(cli(w, "A", ["attach", "/Users/x/real"])).rejects.toThrow(GuardError);
    expect(w.ops.length).toBe(0);
  }, SLOW);

  test("refuses a PATH where gh is reachable", async () => {
    const w = shared;
    const fake = await mkdtemp(path.join(tmpdir(), "sim-fake-bin-"));
    const input = guardInput(w);
    await Bun.write(path.join(fake, "gh"), "#!/bin/sh\n");
    await chmod(path.join(fake, "gh"), 0o755);
    expect(() => assertSafe({ ...input, env: { ...input.env, PATH: `${fake}:${input.env.PATH}` } })).toThrow(/gh is reachable/);
    expect(() => assertSafe({ ...input, env: { ...input.env, GH_TOKEN: "x" } })).toThrow(/GH_TOKEN/);
    await rm(fake, { recursive: true, force: true });
  });

  test("cli() re-checks before every spawn and records nothing when it refuses", async () => {
    const w = await world();
    const before = w.ops.length;
    w.projects[0].paths.A = path.join(userInfo().homedir, "dev", "not-in-the-world");
    await expect(cli(w, "A", ["--version"])).rejects.toThrow(GuardError);
    expect(w.ops.length).toBe(before);
  }, SLOW);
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

describe("determinism of activity", () => {
  test("a short activity with a fixed scale gives the same ops twice, ignoring wall time", async () => {
    const opts = { seed: 1, days: 2, probe: false, scale: 0.02, scenarios: { enabled: false, days: {} } };
    const a = await runSim(opts);
    const b = await runSim(opts);
    expect(a.ops.length).toBeGreaterThan(12);
    expect(withoutWallTime(a.ops)).toEqual(withoutWallTime(b.ops));
  }, 300_000);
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
  }, SLOW);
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
    const w = shared;
    expect(normalize(w, "defaced decade abcdefa 1a2b3c4 deadbeef1")).toBe("defaced decade abcdefa <hash> <hash>");
  });

  test("folds truncated temp roots and process ids in temp file names", async () => {
    const w = shared;
    expect(normalize(w, "...st-O1xBKk/machine-b/dev/alpha  alpha")).toBe("<root>/machine-b/dev/alpha  alpha");
    expect(normalize(w, "...-NDmkoS/dev/bravo")).toBe("<root>/dev/bravo");
    expect(normalize(w, "x/.tmp-ab123-slug-2-75133-a1b2c3d4 and 'x/.tmp-ab123-92348-a1b2c3d4'")).toContain("slug-2-<pid>-<hash>");
    expect(normalize(w, "record mar... next")).toBe("record mar... next");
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
  }, SLOW);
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

describe("two machines", () => {
  const cal = generateCalendar(NAMES, DEFAULT_PROFILE, 1, 30);
  test("machine B is deterministic, alternates working days and leaves machine A's ops alone", () => {
    const withB = addMachineB(cal, NAMES, DEFAULT_PROFILE, 1);
    expect(addMachineB(cal, NAMES, DEFAULT_PROFILE, 1)).toEqual(withB);
    expect(addMachineB(cal, NAMES, DEFAULT_PROFILE, 2)).not.toEqual(withB);
    const aOps = (c: typeof cal) => c.map((d) => d.ops.filter((o) => o.machine !== "B"));
    expect(aOps(withB)).toEqual(aOps(cal));
    const bDays = withB.filter((d) => d.ops.some((o) => o.machine === "B"));
    expect(bDays.length).toBeGreaterThan(5);
    expect(bDays.length).toBeLessThan(withB.filter((d) => DEFAULT_PROFILE.workingWeekdays.includes(d.weekday)).length);
    const projects = new Set(withB.flatMap((d) => d.ops.filter((o) => o.machine === "B" && o.project).map((o) => o.project)));
    expect(projects.size).toBeGreaterThanOrEqual(DEFAULT_PROFILE.machineB.projectsMin);
    expect(projects.size).toBeLessThanOrEqual(DEFAULT_PROFILE.machineB.projectsMax);
  });
  test("scenario days are working days, pinned days win, and every scenario is scheduled once", () => {
    const days = scenarioDays(30, DEFAULT_PROFILE.workingWeekdays, 1, { collision: 7 });
    expect(days.collision).toBe(7);
    for (const s of SCENARIOS) expect(DEFAULT_PROFILE.workingWeekdays).toContain(weekdayOf(days[s]));
    expect(scenarioDays(30, DEFAULT_PROFILE.workingWeekdays, 1, { collision: 7 })).toEqual(days);
    const planned = addScenarios(cal, days).flatMap((d) => d.ops.filter((o) => o.type === "scenario").map((o) => o.scenario));
    expect([...planned].sort()).toEqual([...SCENARIOS].sort());
  });
  test("the preload random stream is seeded per spawn", () => {
    const w = { seed: 1 } as World;
    expect(randomSeed(w, 5)).toBe(randomSeed(w, 5));
    expect(randomSeed(w, 5)).not.toBe(randomSeed(w, 6));
    expect(randomSeed({ seed: 2 } as World, 5)).not.toBe(randomSeed(w, 5));
  });
  test("the fleet tracks which machine is behind", () => {
    const f = new Fleet();
    expect(f.isBehind("B", "p")).toBe(false);
    f.pushed("A", "p");
    expect(f.isBehind("B", "p")).toBe(true);
    expect(f.isBehind("A", "p")).toBe(false);
    expect(f.isBehind("B", "q")).toBe(false);
    f.pulled("B", "p");
    expect(f.isBehind("B", "p")).toBe(false);
  });
  test("the model shows a thread to the other machine only after the first has synced and the second has", () => {
    const m = new Model();
    m.add("p", { id: "a1", title: "t", parent: null, blockers: [], createdDay: 1 }, "A");
    m.add("p", { id: "s1", title: "s", parent: null, blockers: [], createdDay: 1 }, "A", "collision");
    expect(m.visible("p", "B")).toHaveLength(0);
    m.markSynced("p", "B");
    expect(m.visible("p", "B")).toHaveLength(0);
    m.markSynced("p", "A");
    m.markSynced("p", "B");
    expect(m.visible("p", "B").map((t) => t.id)).toEqual(["a1", "s1"]);
    expect(m.counts("p").total).toBe(1);
    expect(m.countsAll("p").total).toBe(2);
  });
});

describe("failure classification", () => {
  const push = "push: ERROR To /x/origin.git\n   1..2  alpha -> alpha\n ! [rejected]        bravo -> bravo (non-fast-forward)\nerror: failed to push some refs to '/x/origin.git'\n";
  const r = (stdout: string, stderr = "", code = 1) => ({ code, stdout, stderr });
  test("a sync that only failed to push other branches is expected, not a failure of the project", () => {
    expect(rejectedBranches(push, "alpha")).toEqual(["bravo"]);
    expect(expectedFailure(["sync", "alpha"], r("alpha: committed (1 change(s))\n", push), [], "alpha")).toMatch(/bravo/);
    expect(syncDone("alpha", r("alpha: committed (1 change(s))\n", push), "alpha")).toBe(true);
  });
  test("a rejected push of the project itself is not expected", () => {
    expect(rejectedBranches(push, "bravo")).toBeUndefined();
    expect(syncDone("bravo", r("", push), "bravo")).toBe(false);
  });
  test("a fetch warning, another warning or error, or a stray line is not expected", () => {
    expect(rejectedBranches(`fetch: WARN could not reach origin\n${push}`, "alpha")).toBeUndefined();
    expect(rejectedBranches(`alpha: WARN something\n${push}`, "alpha")).toBeUndefined();
    expect(rejectedBranches(`alpha: ERROR git status failed: x\n${push}`, "alpha")).toBeUndefined();
    expect(rejectedBranches(`${push} ! [remote rejected] bravo -> bravo (hook declined)\n`, "alpha")).toBeUndefined();
    expect(rejectedBranches("push: ERROR fatal: unable to access\n", "alpha")).toBeUndefined();
    expect(rejectedBranches("", "alpha")).toBeUndefined();
    expect(syncDone("alpha", r("alpha: ERROR local changes", "", 1), "alpha")).toBe(false);
    expect(syncDone("alpha", r("alpha: fast-forwarded\n", "", 0))).toBe(true);
  });
  test("a sync failure is not judged without the project's branch", () => {
    expect(syncDone("alpha", r("", push))).toBe(false);
  });
  test("a doctor failure is expected only for the bare project", () => {
    const fail = "FAIL  alpha: parent repo (/p) does not ignore .agents\n";
    expect(expectedFailure(["doctor"], r(fail), ["alpha"])).toBeDefined();
    expect(expectedFailure(["doctor"], r(fail), ["bravo"])).toBeUndefined();
    expect(expectedFailure(["doctor"], r(`${fail}FAIL  other thing\n`), ["alpha"])).toBeUndefined();
  });
});

describe("reconciliation", () => {
  const moved = "echo: ERROR echo has local changes and origin/echo has moved; reconcile manually:\n  cd /x\n  git stash\n  git merge --ff-only origin/echo\n  git stash pop\nThen re-run: marrow sync echo\n";
  const diverged = "echo: ERROR echo has diverged from origin/echo \u2014 both sides have commits the other lacks; reconcile manually:\n  cd /x\n  git pull --no-rebase origin echo\nThen re-run: marrow sync echo\n";
  test("the steps are the git lines the refusal printed, in order", () => {
    expect(printedSteps(moved)).toEqual({ branch: "echo", steps: [["stash"], ["merge", "--ff-only", "origin/echo"], ["stash", "pop"]] });
    expect(printedSteps(diverged)).toEqual({ branch: "echo", steps: [["pull", "--no-rebase", "origin", "echo"]] });
    expect(printedSteps("echo: ERROR echo has diverged from origin/echo")).toBeUndefined();
    expect(printedSteps("push: ERROR To /x\n ! [rejected] a -> a (non-fast-forward)\n")).toBeUndefined();
  });
  const marked = "keep\n<<<<<<< Updated upstream\nB line\n=======\nA line\n>>>>>>> Stashed changes\nend\n";
  test("keeping both sides drops only the marker lines", () => {
    const k = keepBoth(marked);
    expect(k).toMatchObject({ ours: ["B line"], theirs: ["A line"], markers: true });
    expect(k.merged).toBe("keep\nB line\nA line\nend\n");
    expect(keepBoth("plain\n").markers).toBe(false);
  });
  // A scripted fake: `script` answers git calls by their first words; the stash list is a stack of shas.
  function fake(script: Record<string, (args: string[]) => { code?: number; stdout?: string; stderr?: string }>, files: Record<string, string> = {}) {
    const calls: string[] = [];
    const fx = {
      exists: async (f: string) => f in files,
      read: async (f: string) => files[f],
      write: async (f: string, t: string) => { files[f] = t; },
    } as never;
    const git = async (args: string[]) => {
      calls.push(args.join(" "));
      const h = script[args.slice(0, 2).join(" ")] ?? script[args[0]];
      const o = h ? h(args) : {};
      return { code: o.code ?? 0, stdout: o.stdout ?? "", stderr: o.stderr ?? "" };
    };
    return { io: { git, fx, cwd: "/c" }, calls, files };
  }
  test("a stash that saved nothing is recorded and the printed pop is skipped", async () => {
    const f = fake({ "rev-parse -q": () => ({ code: 1 }), stash: () => ({ stdout: "No local changes to save\n" }) });
    const done = await follow(f.io, printedSteps(moved)!.steps);
    expect(done.events.join("|")).toMatch(/saved nothing/);
    expect(done.events.join("|")).toMatch(/skipped the printed git stash pop/);
    expect(done.failures).toEqual([]);
    expect(f.calls.filter((c) => c.startsWith("stash drop"))).toEqual([]);
  });
  test("a pop that fails without unmerged paths is a failure and drops nothing", async () => {
    let n = 0;
    const f = fake({
      "rev-parse -q": () => ({ stdout: `sha${n}\n` }),
      "stash pop": () => ({ code: 1, stderr: "error: untracked working tree files would be overwritten\n" }),
      stash: () => { n++; return { stdout: "Saved\n" }; },
    });
    const done = await follow(f.io, printedSteps(moved)!.steps);
    expect(done.failures.join("|")).toMatch(/stash pop exit 1/);
    expect(f.calls.some((c) => c.startsWith("stash drop"))).toBe(false);
  });
  test("a conflicted pop keeps both sides and drops only the stash this run created", async () => {
    let n = 0;
    let unmerged = false;
    const f = fake({
      "rev-parse -q": (a) => (a.includes("MERGE_HEAD") ? { code: 1 } : { stdout: `sha${n}\n` }),
      "diff --name-only": () => ({ stdout: unmerged ? "t.md\n" : "" }),
      "stash pop": () => { unmerged = true; return { code: 1, stderr: "CONFLICT\n" }; },
      add: () => { unmerged = false; return {}; },
      stash: () => { n++; return { stdout: "Saved\n" }; },
    }, { "/c/t.md": marked });
    const done = await follow(f.io, printedSteps(moved)!.steps);
    expect(done.failures).toEqual([]);
    expect(done.conflicts).toMatchObject([{ file: "t.md", ours: ["B line"], theirs: ["A line"] }]);
    expect(f.files["/c/t.md"]).toBe("keep\nB line\nA line\nend\n");
    expect(f.calls.filter((c) => c.startsWith("stash drop")).length).toBe(1);
    expect(await verifyConflicts(f.io.fx, "/c", done.conflicts)).toEqual([]);
    f.files["/c/t.md"] = "keep\nA line\n";
    expect((await verifyConflicts(f.io.fx, "/c", done.conflicts)).map((l) => `${l.side}:${l.line}`)).toEqual(["ours:B line"]);
  });
});

describe("fixture guard", () => {
  test("a write through a symlink to outside the root is refused, and nothing is written", async () => {
    const w = await world();
    const outside = await mkdtemp(path.join(tmpdir(), "sim-outside-"));
    try {
      const fx = makeFixture(w, (t) => t);
      const dir = fx.parent("alpha", "A");
      await symlink(path.join(outside, "target.txt"), path.join(dir, "dangling"));
      await expect(fx.write(path.join(dir, "dangling"), "x")).rejects.toThrow();
      await writeFile(path.join(outside, "real.txt"), "keep");
      await symlink(path.join(outside, "real.txt"), path.join(dir, "file-link"));
      await expect(fx.write(path.join(dir, "file-link"), "x")).rejects.toThrow();
      expect(await readFile(path.join(outside, "real.txt"), "utf8")).toBe("keep");
      expect(await stat(path.join(outside, "target.txt")).then(() => true, () => false)).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, SLOW);
  test("a relative gitdir that leaves the root is refused", async () => {
    const w = await world();
    const fx = makeFixture(w, (t) => t);
    const link = path.join(fx.memory("alpha", "A"), ".git");
    await mkdir(path.dirname(link), { recursive: true });
    await writeFile(link, "gitdir: ../../../../../../../../../../../etc\n");
    await expect(fx.admin("alpha", "A")).rejects.toThrow();
  }, SLOW);
});

describe("thread list view", () => {
  const r = (stdout: string, code = 0) => ({ code, stdout, stderr: "" });
  test("rows are counted from the JSON listing", () => {
    expect(judgeView(r('[{"id":"a","status":"open"},{"id":"b","status":"open"}]'), 2)).toEqual({ listed: 2 });
    expect(judgeView(r("[]"), 0)).toEqual({ listed: 0 });
  });
  test("a failed listing, unreadable output or no rows for a non-empty project is a failure", () => {
    expect(judgeView(r("", 1), 2)).toMatchObject({ kind: "exit" });
    expect(judgeView(r("not json"), 2)).toMatchObject({ kind: "parse" });
    expect(judgeView(r('[{"x":1}]'), 1)).toMatchObject({ kind: "parse" });
    expect(judgeView(r("[]"), 3)).toMatchObject({ kind: "no-rows" });
  });
});

describe("scenario helpers", () => {
  const step = (code: number, stdout: string): Step => ({ label: "", machine: "A", command: "", seq: 0, code, stdout, stderr: "" });
  test("a prefix is the first five characters", () => expect(prefixOf("jh257abcdef")).toBe("jh257"));
  test("doctor is no worse when it has the same exit and no new warning", () => {
    const base = step(1, "FAIL  a: x\nWARN  b: y\n");
    expect(issueLines(base.stdout)).toEqual(["FAIL  a: x", "WARN  b: y"]);
    expect(noWorseThan(base, step(1, "FAIL  a: x\n"))).toBe(true);
    expect(noWorseThan(base, step(1, "FAIL  a: x\nWARN  c: z\n"))).toBe(false);
    expect(noWorseThan(base, step(0, "FAIL  a: x\n"))).toBe(false);
  });
  test("timing groups the activity by day bucket and the scenarios apart", () => {
    const start = "2026-01-05T09:00:00Z";
    const op = (day: number, phase: string, ms: number) => ({ phase, args: ["sync", "p"], now: new Date(Date.parse(start) + day * 86_400_000).toISOString(), ms }) as never;
    expect(bucketOf(0)).toBe("days 1-5");
    expect(bucketOf(5)).toBe("days 6-10");
    expect(bucketOf(25)).toBe("days 21-30");
    const t = timingByDay([op(0, "activity", 10), op(1, "activity", 30), op(7, "activity", 5), op(2, "scenario:x", 8), op(2, "setup", 1)], start);
    expect(t["days 1-5"].sync).toEqual({ n: 2, medianMs: 20, maxMs: 30 });
    expect(t["days 6-10"].sync.n).toBe(1);
    expect(t.scenarios.sync.n).toBe(1);
    expect(Object.keys(t)).toHaveLength(3);
  });
});
