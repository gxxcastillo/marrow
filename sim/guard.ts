// Safety guard. `assertSafe` runs before every spawn made by `cli()` and refuses anything that
// could reach the real vault, real project paths, the real remote, or `gh`.
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";

export class GuardError extends Error {
  constructor(message: string) {
    super(`sim guard: ${message}`);
  }
}

export interface GuardInput {
  root: string; // the temp root every path must live under
  env: Record<string, string | undefined>; // the exact environment about to be spawned
  cwd: string;
  projectPaths: string[];
  args?: string[]; // the arguments about to be passed
  tool?: "marrow" | "git"; // what is spawned; the command allowlist applies to marrow only (default)
}

// The marrow commands the sim runs. Anything else, `publish` and `update` included, is refused.
export const MARROW_COMMANDS: readonly string[] = ["attach", "sync", "status", "doctor", "refresh", "thread", "--version"];
export const THREAD_COMMANDS: readonly string[] = ["create", "close", "set", "rename", "list", "show"];

function assertAllowedCommand(args: string[]): void {
  if (!MARROW_COMMANDS.includes(args[0] ?? "")) throw new GuardError(`marrow command "${args[0] ?? ""}" is not on the allowlist (${MARROW_COMMANDS.join(", ")})`);
  if (args[0] === "thread" && !THREAD_COMMANDS.includes(args[1] ?? "")) throw new GuardError(`marrow thread subcommand "${args[1] ?? ""}" is not on the allowlist (${THREAD_COMMANDS.join(", ")})`);
}

// Refuses an operator-chosen output path inside a real vault or under a directory named `.agents`.
export function assertOutputPath(file: string): void {
  const abs = path.resolve(file);
  for (const r of realVaultPaths()) {
    if (isWithin(abs, r)) throw new GuardError(`output path ${file} is inside the real vault ${r}`);
  }
  if (realish(abs).split(path.sep).includes(".agents")) throw new GuardError(`output path ${file} is inside a .agents directory`);
}

// realpath of the longest existing prefix of `p`, with the missing tail re-appended.
export function realish(p: string): string {
  const abs = path.resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(head), ...tail.reverse());
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return abs;
      tail.push(path.basename(head));
      head = parent;
    }
  }
}

export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(realish(parent), realish(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

// Refuses a file outside the temp root. `..` segments and symlinks are resolved first.
export function assertInside(root: string, file: string): void {
  if (!isWithin(file, root)) throw new GuardError(`path outside the temp root: ${file}`);
}

// Every place the real vault could be: the account home, $HOME, os.homedir(), and a MARROW_HOME
// exported in the runner's own environment.
export function realVaultPaths(): string[] {
  const homes = [userInfo().homedir, homedir(), process.env.HOME].filter((h): h is string => !!h);
  const paths = homes.map((h) => path.join(h, ".marrow"));
  if (process.env.MARROW_HOME) paths.push(process.env.MARROW_HOME);
  return [...new Set(paths)];
}

export function assertSafe(input: GuardInput): void {
  const { root, env, cwd, projectPaths, args = [], tool = "marrow" } = input;
  if (tool === "marrow") assertAllowedCommand(args);
  const real = realVaultPaths();
  const rootReal = realish(root);

  if (!root || !isWithin(root, tmpdir())) throw new GuardError(`root ${root} is not under the system temp directory`);
  for (const r of real) {
    if (isWithin(root, r) || isWithin(r, root)) throw new GuardError(`root ${root} overlaps the real vault ${r}`);
  }

  const home = env.MARROW_HOME;
  if (!home) throw new GuardError("MARROW_HOME is unset; the CLI would fall back to $HOME/.marrow");
  for (const r of real) {
    if (isWithin(home, r) || isWithin(r, home)) throw new GuardError(`MARROW_HOME ${home} resolves to the real vault ${r}`);
  }
  if (!isWithin(home, rootReal)) throw new GuardError(`MARROW_HOME ${home} is outside the temp root`);

  if (!env.HOME || !isWithin(env.HOME, rootReal)) throw new GuardError(`HOME ${env.HOME} is outside the temp root`);
  if (!isWithin(path.join(env.HOME, ".marrow"), rootReal)) throw new GuardError("HOME/.marrow is outside the temp root");

  if (!isWithin(cwd, rootReal)) throw new GuardError(`cwd ${cwd} is outside the temp root`);
  for (const p of projectPaths) {
    if (!isWithin(p, rootReal)) throw new GuardError(`project path ${p} is outside the temp root`);
  }

  // Option values (`--project name`, `-m msg`) pass; a path argument must stay inside the root.
  for (const arg of args) {
    for (const value of [arg, arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg]) {
      if (!value || (value.startsWith("-") && !path.isAbsolute(value))) continue;
      const abs = path.isAbsolute(value) ? value : path.resolve(cwd, value);
      if (!path.isAbsolute(value) && !existsSync(abs)) continue;
      if (!isWithin(abs, rootReal)) throw new GuardError(`argument ${arg} points outside the temp root`);
    }
  }

  if (env.GIT_ALLOW_PROTOCOL !== "file") throw new GuardError("GIT_ALLOW_PROTOCOL is not \"file\"; project remotes could reach the network");

  for (const key of Object.keys(env)) {
    if (/^(GH_|GITHUB_)/.test(key)) throw new GuardError(`${key} is set in the spawn environment`);
  }
  if (Bun.which("gh", { PATH: env.PATH ?? "" }) !== null) throw new GuardError("gh is reachable on the spawn PATH");
}
