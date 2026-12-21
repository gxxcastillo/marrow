// File and git access to the throwaway world for the scenarios. Every path and every spawn is
// checked against the temp root first, so a fault can only ever land inside it.
import { chmod, lstat, mkdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RunResult } from "./activity";
import { spawnEnv, type MachineName, type World } from "./cli";
import { assertInside, assertSafe } from "./guard";
import { vaultDir } from "../src/git";

export interface Fixture {
  parent(project: string, machine: MachineName): string; // the project directory
  memory(project: string, machine: MachineName): string; // its .agents checkout
  vault(machine: MachineName): string; // the machine's vault repository
  admin(project: string, machine: MachineName): Promise<string>; // the checkout's git admin dir in the vault
  read(file: string): Promise<string>;
  write(file: string, content: string): Promise<void>;
  chmod(file: string, mode: number): Promise<void>;
  remove(file: string): Promise<void>;
  exists(file: string): Promise<boolean>;
  branch(project: string, machine: MachineName, now: string): Promise<string | undefined>; // the project's vault branch
  git(machine: MachineName, cwd: string, args: string[], now: string): Promise<RunResult>;
  norm(text: string): string;
}

export function makeFixture(world: World, normalize: (text: string) => string): Fixture {
  const project = (name: string) => world.projects.find((p) => p.name === name)!;
  const inside = (file: string): string => { assertInside(world.root, file); return file; };
  const parent = (name: string, machine: MachineName) => project(name).paths[machine];
  // The file itself, not only its parent: realpath catches a symlink to somewhere else, and a
  // link whose target does not exist yet is followed by hand, since writing would create the target.
  const writable = async (file: string): Promise<string> => {
    let at = inside(file);
    for (let hops = 0; hops < 8; hops++) {
      const info = await lstat(at).catch(() => undefined);
      if (!info?.isSymbolicLink()) return file;
      at = inside(path.resolve(path.dirname(at), await readlink(at)));
    }
    throw new Error(`sim: too many symlinks at ${file}`);
  };
  return {
    parent,
    vault: (machine) => inside(vaultDir(world.machines[machine].home)),
    memory: (name, machine) => path.join(parent(name, machine), ".agents"),
    async admin(name, machine) {
      const link = inside(path.join(parent(name, machine), ".agents", ".git"));
      const dir = /^gitdir:\s*(.+)$/m.exec(await readFile(link, "utf8"))?.[1]?.trim();
      if (!dir) throw new Error(`sim: no gitdir in ${link}`);
      return inside(path.resolve(path.dirname(link), dir)); // a relative gitdir is relative to the checkout
    },
    read: (file) => readFile(inside(file), "utf8"),
    async write(file, content) {
      await mkdir(path.dirname(inside(file)), { recursive: true });
      await writeFile(await writable(file), content);
    },
    chmod: (file, mode) => chmod(inside(file), mode),
    remove: (file) => rm(inside(file), { recursive: true, force: true }),
    exists: (file) => stat(inside(file)).then(() => true, () => false),
    async branch(name, machine, now) {
      const r = await this.git(machine, path.join(parent(name, machine), ".agents"), ["rev-parse", "--abbrev-ref", "HEAD"], now);
      return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
    },
    async git(machine, cwd, args, now) {
      const env = spawnEnv(world, machine, now);
      assertSafe({ root: world.root, env, cwd, args, tool: "git", projectPaths: world.projects.flatMap((p) => Object.values(p.paths)) });
      const proc = Bun.spawn([path.join(world.binDir, "git"), ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { seq: -1, code, stdout, stderr, ms: 0 };
    },
    norm: normalize,
  };
}
