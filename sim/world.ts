// Builds the throwaway world: a vault with a local bare origin, five projects in mixed
// gitignore states, and two machines. Machine A is the fixture vault; machine B is a bare clone
// of it, as test/multimachine.test.ts does.
import { chmod, mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { git, vaultDir } from "../src/git";
import { makeFixture, makeProjectRepo, setTestIdentity, type Fixture } from "../test/fixtures";
import { cli, type MachineName, type OpRecord, type Project, type ProjectKind, type World } from "./cli";
import { assertInside } from "./guard";
import { Rng } from "./rng";

export const NAMES = ["alpha", "bravo", "charlie", "delta", "echo"];
const KINDS: ProjectKind[] = ["ignored", "ignored", "ignored", "untracked", "bare"];
export const START = "2026-01-05T09:00:00Z";

// Runs `fn` with git's global and system config and the user identity out of reach, then restores
// process.env. The fixture helpers spawn git with process.env.
export async function withIsolatedGit<T>(fn: () => Promise<T>): Promise<T> {
  const set: Record<string, string> = {
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "sim", GIT_AUTHOR_EMAIL: "sim@example.invalid",
    GIT_COMMITTER_NAME: "sim", GIT_COMMITTER_EMAIL: "sim@example.invalid",
    GIT_AUTHOR_DATE: START, GIT_COMMITTER_DATE: START, GIT_ALLOW_PROTOCOL: "file",
  };
  const saved = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Setup git: src/git with the runner's process.env (made safe by withIsolatedGit), so the cwd is
// checked against the world root before every call.
export const setupGit = (root: string, args: string[], cwd: string) => {
  assertInside(root, cwd);
  return git(args, cwd);
};

async function wrapper(binDir: string, name: string): Promise<void> {
  const target = Bun.which(name);
  if (!target) throw new Error(`${name} not found on PATH`);
  const file = path.join(binDir, name);
  await Bun.write(file, `#!/bin/sh\nexec ${JSON.stringify(target)} "$@"\n`);
  await chmod(file, 0o755);
}

async function initWorkTree(root: string, dir: string, name: string, origin: boolean): Promise<void> {
  await mkdir(dir, { recursive: true });
  await setupGit(root, ["init", "-q", "-b", "main"], dir);
  await setTestIdentity(dir);
  if (origin) await setupGit(root, ["remote", "add", "origin", `https://github.com/test/${name}.git`], dir);
}

// The project's parent directory on one machine. `withAgents` is machine A, where `.agents/`
// already holds memory for `attach` to adopt (not for `bare`, which attach cannot adopt: it
// creates fresh memory there instead). `ignored` and `untracked` are ordinary repos
// whose `.gitignore` does or does not cover `.agents/` (attach appends the line in the second
// case). `bare` is a bare-repository container: `<project>/.bare` plus a `.git` file that
// points at it, so the project directory is not a work tree and attach needs `--id`.
async function makeParent(fx: Fixture, project: Project, withAgents: boolean, projectsRoot: string): Promise<string> {
  const { name, kind } = project;
  const dir = path.join(projectsRoot, name);
  if (withAgents && kind !== "bare") {
    return makeProjectRepo(fx, name, kind, projectsRoot);
  }
  if (kind === "bare") {
    await mkdir(dir, { recursive: true });
    await setupGit(fx.root, ["init", "-q", "--bare", "-b", "main", ".bare"], dir);
    await Bun.write(path.join(dir, ".git"), "gitdir: ./.bare\n");
    await setupGit(fx.root, ["remote", "add", "origin", `https://github.com/test/${name}.git`], dir);
  } else {
    await initWorkTree(fx.root, dir, name, true);
    if (kind === "ignored") await Bun.write(path.join(dir, ".gitignore"), ".agents/\n");
    await Bun.write(path.join(dir, "package.json"), "{}\n");
    await setupGit(fx.root, ["add", "-A"], dir);
    await setupGit(fx.root, ["commit", "-q", "-m", "init"], dir);
  }
  return dir;
}

export async function buildWorld(seed: number): Promise<World> {
  const fx = await makeFixture();
  try {
    return await buildIn(fx, seed);
  } catch (e) {
    await rm(fx.root, { recursive: true, force: true });
    throw e;
  }
}

async function buildIn(fx: Fixture, seed: number): Promise<World> {
  return withIsolatedGit(async () => {
    const root = await realpath(fx.root);
    const rng = new Rng(seed);
    const kinds = rng.shuffle(KINDS);
    const homeDir = path.join(root, "home");
    const binDir = path.join(root, "bin");
    await mkdir(homeDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(path.join(root, "tmp"), { recursive: true });
    // GNU tar runs gzip as a separate program, found on PATH; macOS tar compresses in-process.
    for (const tool of ["git", "tar", "gzip"]) await wrapper(binDir, tool);

    const machineB = { name: "B" as const, home: path.join(root, "machine-b", "marrow-home"), projectsRoot: path.join(root, "machine-b", "dev") };
    await mkdir(machineB.projectsRoot, { recursive: true });
    const world: World = {
      seed, root, homeDir, binDir, bareOrigin: path.join(root, "origin.git"),
      machines: { A: { name: "A", home: path.join(root, "marrow-home"), projectsRoot: path.join(root, "dev") }, B: machineB },
      projects: [], rng, ops: [], phase: "setup", now: START, labels: new Map(),
    };
    for (const [i, name] of NAMES.entries()) {
      const kind = kinds[i];
      const project: Project = { name, kind, paths: { A: "", B: "" }, ...(kind === "bare" ? { attachId: name } : {}) };
      project.paths.A = await makeParent(fx, project, true, world.machines.A.projectsRoot);
      project.paths.B = await makeParent(fx, project, false, machineB.projectsRoot);
      world.projects.push(project);
    }
    return world;
  });
}

export async function attachProject(world: World, machine: MachineName, project: Project): Promise<OpRecord> {
  const id = project.attachId ? ["--id", project.attachId] : [];
  return cli(world, machine, ["attach", project.paths[machine], ...id]);
}

// Machine B's vault: a bare clone of the shared origin, taken after A's attaches have pushed.
async function cloneVaultForB(world: World): Promise<void> {
  const home = world.machines.B.home;
  await mkdir(home, { recursive: true });
  await withIsolatedGit(async () => {
    const clone = await setupGit(world.root, ["clone", "-q", "--bare", world.bareOrigin, vaultDir(home)], home);
    if (clone.code !== 0) throw new Error(`clone failed: ${clone.stderr}`);
    await setTestIdentity(vaultDir(home));
    await setupGit(world.root, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], vaultDir(home));
    const fetch = await setupGit(world.root, ["fetch", "-q", "--prune", "origin"], vaultDir(home));
    if (fetch.code !== 0) throw new Error(`fetch failed: ${fetch.stderr}`);
  });
}

// Five attaches per machine in a seeded order, then one sync each.
export async function setupWorld(world: World, days: number): Promise<void> {
  for (const project of world.rng.shuffle(world.projects)) await attachProject(world, "A", project);
  await cloneVaultForB(world);
  for (const project of world.rng.shuffle(world.projects)) await attachProject(world, "B", project);
  const end = new Date(Date.parse(START) + days * 86_400_000).toISOString().replace(".000Z", "Z");
  await cli(world, "A", ["sync"], { now: end });
  await cli(world, "B", ["sync"], { now: end });
}
