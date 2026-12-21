// `cli()` spawns the real bin/marrow under a throwaway environment and records the call.
import path from "node:path";
import { assertSafe } from "./guard";
import type { Rng } from "./rng";

const SIM_DIR = import.meta.dir;
const MARROW_BIN = path.join(SIM_DIR, "..", "bin", "marrow");
const CLOCK = path.join(SIM_DIR, "clock.ts");

export type MachineName = "A" | "B";
export type ProjectKind = "ignored" | "untracked" | "bare";

export interface Machine {
  name: MachineName;
  home: string; // MARROW_HOME
  projectsRoot: string;
}

export interface Project {
  name: string;
  kind: ProjectKind;
  attachId?: string; // passed as --id when the project has no GitHub origin
  paths: Record<MachineName, string>;
}

export interface OpRecord {
  seq: number;
  phase: string;
  machine: MachineName;
  args: string[];
  cwd: string;
  now: string;
  code: number;
  ms: number;
  stdout: string;
  stderr: string;
}

export interface World {
  seed: number;
  root: string;
  homeDir: string; // HOME for every spawn
  binDir: string; // PATH for every spawn: wrappers for git and tar only
  bareOrigin: string;
  machines: Record<MachineName, Machine>;
  projects: Project[];
  rng: Rng;
  ops: OpRecord[];
  phase: string;
  now: string; // the default preloaded date
  labels: Map<string, string>; // thread id -> stable label, so logs compare across runs (ids carry random digits)
}

export interface CliOptions {
  now?: string;
  cwd?: string;
  stdin?: string;
}

// The seed for one spawn: the world seed mixed with the op number, so every op draws its own stream.
export const randomSeed = (world: World, seq: number): number => (Math.imul(world.seed ^ 0x9e3779b9, 0x85ebca6b) + Math.imul(seq + 1, 0xc2b2ae35)) >>> 0;

export function spawnEnv(world: World, machine: MachineName, now: string, seq = world.ops.length): Record<string, string> {
  return {
    SIM_RANDOM: String(randomSeed(world, seq)),
    PATH: world.binDir,
    HOME: world.homeDir,
    MARROW_HOME: world.machines[machine].home,
    TMPDIR: path.join(world.root, "tmp"),
    TZ: "UTC",
    LC_ALL: "C",
    SIM_NOW: now,
    GIT_AUTHOR_NAME: "sim", GIT_AUTHOR_EMAIL: "sim@example.invalid", GIT_AUTHOR_DATE: now,
    GIT_COMMITTER_NAME: "sim", GIT_COMMITTER_EMAIL: "sim@example.invalid", GIT_COMMITTER_DATE: now,
    // Project origins are github.com URLs (attach derives ids from them). Only local transports
    // are allowed, so no git command can reach the network.
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  };
}

// Strips the temp root, random ids and commit hashes so two runs of one seed compare equal.
// Thread ids created through cli() are replaced by labels (`<t1>`); a thread id left over is `<tid>`.
export function normalize(world: World, text: string): string {
  let out = text;
  for (const id of [...world.labels.keys()].sort((a, b) => b.length - a.length)) out = out.replaceAll(id, world.labels.get(id)!);
  return out
    .replace(/\b[a-z]{2}\d{3}(?=-|\b)/g, "<tid>")
    .replaceAll(world.root, "<root>")
    // `status` truncates long paths, which leaves only a piece of the random temp directory name.
    .replace(/(?:\.{3})?\S*?arrow-test-\w+/g, "<root>")
    .replace(/\.{3}[\w-]+(?=\/(?:machine-b\/)?dev\/)/g, "<root>")
    // Temp file names carry the process id of the command.
    .replace(/(\.tmp-[^\s']*?)-\d+-[0-9a-f]{8}\b/g, "$1-<pid>-<hash>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    // A hash has at least one digit, so words such as "defaced" stay.
    .replace(/\b(?=[0-9a-f]*[0-9])[0-9a-f]{7,40}\b/g, "<hash>");
}

// `thread create` prints `created <project>#<id>`; `thread rename` prints `renamed <p>#<old> to <p>#<new>`.
function registerLabels(world: World, args: string[], stdout: string): void {
  if (args[0] !== "thread") return;
  if (args[1] === "create") {
    const id = /created \S*?#(\S+)/.exec(stdout)?.[1];
    if (id) world.labels.set(id, `<t${world.labels.size + 1}>`);
  } else if (args[1] === "rename") {
    const id = / to \S*?#(\S+)/.exec(stdout)?.[1];
    const label = world.labels.get(args[2]);
    if (id && label) world.labels.set(id, label);
  }
}

export async function cli(world: World, machine: MachineName, args: string[], opts: CliOptions = {}): Promise<OpRecord> {
  const now = opts.now ?? world.now;
  const cwd = opts.cwd ?? world.machines[machine].projectsRoot;
  const env = spawnEnv(world, machine, now);
  // Before every spawn, not just at startup: project paths and env are re-checked here.
  assertSafe({ root: world.root, env, cwd, args, projectPaths: world.projects.flatMap((p) => Object.values(p.paths)) });

  const started = performance.now();
  const proc = Bun.spawn([process.execPath, "--preload", CLOCK, MARROW_BIN, ...args], {
    cwd, env, stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  const ms = Math.round((performance.now() - started) * 100) / 100;

  registerLabels(world, args, stdout);
  const norm = (text: string): string => {
    const t = normalize(world, text);
    // Listing order ties break on the random id digits, so list output is logged sorted.
    return args[0] === "thread" && args[1] === "list" ? t.split("\n").sort().join("\n") : t;
  };
  const rec: OpRecord = {
    seq: world.ops.length, phase: world.phase, machine, args: args.map((a) => normalize(world, a)),
    cwd: normalize(world, cwd), now, code, ms, stdout: norm(stdout), stderr: norm(stderr),
  };
  world.ops.push(rec);
  // The caller gets the raw output (real thread ids, real paths); the log gets the normalized one.
  return { ...rec, stdout, stderr };
}

// Operation key used for per-command statistics: `thread create`, `sync`, ...
export const commandKey = (args: string[]): string => (args[0] === "thread" ? args.slice(0, 2).join(" ") : (args[0] ?? ""));

// The log with wall time removed, for determinism comparisons.
export const withoutWallTime = (ops: OpRecord[]): Omit<OpRecord, "ms">[] => ops.map(({ ms: _ms, ...rest }) => rest);
