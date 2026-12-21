// The two environments the executor runs in: the real world (spawns bin/marrow) and a dry one that
// answers every call from a fixed cost table, for tuning rates and for tests.
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Env, RunResult } from "./activity";
import { cli, normalize, spawnEnv, type MachineName, type World } from "./cli";
import { makeFixture } from "./fixture";
import { assertInside, assertSafe } from "./guard";
import { START } from "./world";

export function realEnv(world: World): Env {
  const project = (name: string) => world.projects.find((p) => p.name === name)!;
  return {
    projects: world.projects.map((p) => p.name),
    bare: world.projects.filter((p) => p.kind === "bare").map((p) => p.name),
    start: START,
    fx: makeFixture(world, (text) => normalize(world, text)),
    norm: (text) => normalize(world, text),
    async run(args, now, phase, machine: MachineName = "A"): Promise<RunResult> {
      world.phase = phase;
      const r = await cli(world, machine, args, { now, cwd: world.machines[machine].projectsRoot });
      return { seq: r.seq, code: r.code, stdout: r.stdout, stderr: r.stderr, ms: r.ms };
    },
    async write(name, rel, content, append, machine: MachineName = "A") {
      const file = path.join(project(name).paths[machine], rel);
      assertInside(world.root, file);
      await mkdir(path.dirname(file), { recursive: true });
      if (append) await appendFile(file, content);
      else await Bun.write(file, content);
    },
    async stampSha(name, machine: MachineName = "A") {
      const p = project(name);
      if (p.kind === "bare") return "no-HEAD";
      // The same isolated environment and PATH as cli(): no global git config, the wrapper git only.
      const env = spawnEnv(world, machine, world.now);
      const args = ["rev-parse", "--short", "HEAD"];
      assertSafe({ root: world.root, env, cwd: p.paths[machine], args, tool: "git", projectPaths: world.projects.flatMap((q) => Object.values(q.paths)) });
      const proc = Bun.spawn([path.join(world.binDir, "git"), ...args], { cwd: p.paths[machine], env, stdout: "pipe", stderr: "pipe" });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return code === 0 ? out.trim() : "no-HEAD";
    },
  };
}

// Typical median cost of each command in the real world, in ms.
export const DRY_COST_MS: Record<string, number> = {
  "thread create": 69, "thread close": 70, "thread set": 70, "thread rename": 70, "thread list": 34,
  sync: 133, status: 148, doctor: 172, refresh: 150,
};

export function dryEnv(names: string[], bare: string[] = []): Env & { calls: string[][] } {
  let n = 0;
  const calls: string[][] = [];
  return {
    calls, projects: names, bare, start: START,
    async run(args): Promise<RunResult> {
      calls.push(args);
      const key = args[0] === "thread" ? `thread ${args[1]}` : args[0];
      const ms = DRY_COST_MS[key] ?? 50;
      const id = `zz${String(++n).padStart(3, "0")}-${(args[2] ?? "x").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
      const stdout = key === "thread create" ? `created p#${id}\n` : key === "thread rename" ? `renamed p#${args[2]} to p#${id}\n` : "";
      return { seq: calls.length - 1, code: 0, stdout, stderr: "", ms };
    },
    dry: true,
    async write() {},
    async stampSha() { return "abc1234"; },
  };
}
