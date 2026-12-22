// Thin Bun.spawn git wrapper and worktree discovery. No git library.

import path from "node:path";

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(cmd: string, args: string[], cwd: string): Promise<SpawnResult> {
  const proc = Bun.spawn([cmd, ...args], { cwd, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

export async function git(args: string[], cwd: string): Promise<SpawnResult> {
  return run("git", args, cwd);
}

// Reads file content from git without trimming it. `run` deliberately normalizes
// command-oriented output, but callers reconstructing a committed file need its exact
// leading and trailing bytes. An `undefined` value in `env` removes an inherited variable.
export async function gitRaw(args: string[], cwd: string, env: Record<string, string | undefined> = {}): Promise<SpawnResult> {
  const merged: Record<string, string | undefined> = { ...process.env, ...env };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete merged[key];
  const proc = Bun.spawn(["git", ...args], { cwd, env: merged, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr: stderr.trim() };
}

// Inherited from a hook or a shell, these point Git at another repository or change how
// pathspecs are read: `git rev-parse --local-env-vars`, then the pathspec switches.
// GIT_CONFIG_COUNT (with its KEY_n/VALUE_n) and GIT_CONFIG_PARAMETERS are on that list but
// kept: `git add` honours config passed that way, such as core.excludesFile or
// safe.directory, so read-only queries must too.
const INHERITED_GIT_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX",
  "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
  "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS",
];

// `gitRaw` against the repository that holds `cwd`, with untranslated messages for callers
// that match them.
export function gitIsolated(args: string[], cwd: string): Promise<SpawnResult> {
  const removed = Object.fromEntries(INHERITED_GIT_VARS.map((name) => [name, undefined]));
  return gitRaw(args, cwd, { ...removed, LC_ALL: "C" });
}

// <MARROW_HOME>/vault.git is the bare repo every git-invoking command
// actually targets; MARROW_HOME itself is just its parent (also holding
// backups/ as a plain sibling directory).
export function vaultDir(marrowHome: string): string {
  return path.join(marrowHome, "vault.git");
}

export interface ProjectWorktree {
  path: string;
  branch: string;
  // Set when git reports this worktree `prunable` — its directory no longer
  // exists on disk (deleted out from under the registration) while the vault
  // still carries the branch and the worktree administrative data. Every git
  // command that would use `path` as `cwd` (status, ahead/behind, ignore
  // checks) throws ENOENT against a missing directory, so callers must skip
  // those for a missing worktree rather than crash.
  missing: boolean;
}

// Discovers project worktrees registered against the vault. Zero config:
// worktrees are the registry. The vault is bare, so it has no main-checkout
// entry of its own — every entry `git worktree list` reports is a real
// project by construction.
export async function listProjectWorktrees(vaultPath: string): Promise<ProjectWorktree[]> {
  const res = await git(["worktree", "list", "--porcelain"], vaultPath);
  if (res.code !== 0) throw new Error(`git worktree list failed: ${res.stderr}`);

  // --porcelain emits one blank-line-separated block per worktree. A block
  // without a branch line (detached HEAD) is not a project worktree.
  return res.stdout.split("\n\n").flatMap((block) => {
    const wtPath = block.match(/^worktree (.+)$/m)?.[1];
    const branch = block.match(/^branch (?:refs\/heads\/)?(.+)$/m)?.[1];
    const missing = /^prunable /m.test(block);
    return wtPath && branch ? [{ path: wtPath, branch, missing }] : [];
  });
}

// Vault worktrees with a detached HEAD. They name no branch, so any branch may belong to one.
export async function detachedWorktrees(vaultPath: string): Promise<string[]> {
  const res = await git(["worktree", "list", "--porcelain"], vaultPath);
  if (res.code !== 0) throw new Error(`git worktree list failed: ${res.stderr}`);
  return res.stdout.split("\n\n").flatMap((block) => {
    const wtPath = block.match(/^worktree (.+)$/m)?.[1];
    return wtPath && /^detached$/m.test(block) ? [wtPath] : [];
  });
}

// Shared by `status`, `doctor`, and `grep`, each of which needs to skip the
// filesystem-touching checks for a missing worktree while still reporting it.
export function splitByMissing(worktrees: ProjectWorktree[]): { present: ProjectWorktree[]; missing: ProjectWorktree[] } {
  return { present: worktrees.filter((wt) => !wt.missing), missing: worktrees.filter((wt) => wt.missing) };
}

// Shared by `sync` and `detach` (`cli.md` → `detach`: "resolved like a sync
// target") — a name matches by exact branch or by the local checkout's
// directory basename.
export function matchWorktrees(worktrees: ProjectWorktree[], target: string): ProjectWorktree[] {
  return worktrees.filter((w) => w.branch === target || path.basename(path.dirname(w.path)) === target);
}

// PATH passed explicitly (rather than bare `Bun.which(name)`) so this reads
// the live environment on every call, not a value cached at process start —
// load-bearing for tests that hide a command by mutating process.env.PATH.
export function commandOnPath(name: string): boolean {
  return Bun.which(name, { PATH: process.env.PATH ?? "" }) !== null;
}

export async function dirtyCount(cwd: string): Promise<number> {
  const res = await git(["--no-optional-locks", "status", "--porcelain"], cwd);
  if (res.code !== 0) throw new Error(`git status failed: ${res.stderr}`);
  return res.stdout.length === 0 ? 0 : res.stdout.split("\n").length;
}

// Untracked files that an ignore rule (repository, `.gitignore`, or `core.excludesFile`)
// hides from `git status`. Output is NUL-separated so names are never unquoted or split on
// newlines. Throws when Git fails, so callers treat an unknown answer as a refusal.
export async function ignoredUntrackedPaths(cwd: string): Promise<string[]> {
  const res = await gitIsolated(["--no-optional-locks", "ls-files", "-z", "--others", "--ignored", "--exclude-standard"], cwd);
  if (res.code !== 0) throw new Error(`git ls-files failed: ${res.stderr}`);
  return res.stdout.split("\0").filter((p) => p !== "");
}

// null when there is no origin/<branch> to compare against (never pushed / no origin).
export async function aheadBehind(cwd: string, branch: string): Promise<{ ahead: number; behind: number } | null> {
  const check = await git(["rev-parse", "--verify", "--quiet", `origin/${branch}`], cwd);
  if (check.code !== 0) return null;
  const res = await git(["rev-list", "--left-right", "--count", `HEAD...origin/${branch}`], cwd);
  if (res.code !== 0) return null;
  const [ahead, behind] = res.stdout.split(/\s+/).map(Number);
  return { ahead, behind };
}

// True only when origin has exactly one push URL and it is the fetch URL, so that what a
// tracking ref records as received also holds for the push destination. A failed query is false.
export async function pushesToFetchUrl(cwd: string): Promise<boolean> {
  const fetchUrl = await git(["remote", "get-url", "origin"], cwd);
  const pushUrls = await git(["remote", "get-url", "--push", "--all", "origin"], cwd);
  // `get-url origin` prints one URL, so equal output means exactly one push URL.
  return fetchUrl.code === 0 && pushUrls.code === 0 && pushUrls.stdout === fetchUrl.stdout;
}

// True only when origin/<branch> exists and already contains the local tip, so a push of the
// branch has nothing to send. A missing ref or a failed query is false.
export async function containedInOrigin(cwd: string, branch: string): Promise<boolean> {
  const res = await git(["merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/remotes/origin/${branch}`], cwd);
  return res.code === 0;
}

export async function lastCommit(cwd: string): Promise<{ date: string; subject: string } | null> {
  const res = await git(["log", "-1", "--format=%ad|%s", "--date=short"], cwd);
  if (res.code !== 0 || res.stdout === "") return null;
  const [date, ...rest] = res.stdout.split("|");
  return { date, subject: rest.join("|") };
}

export async function hasOrigin(cwd: string): Promise<boolean> {
  const res = await git(["remote"], cwd);
  return res.stdout.split("\n").includes("origin");
}

// `git worktree add --orphan` — the mechanism behind every attached project
// (`commands/attach.ts`, `vault.ts`) — landed in git 2.42. Older git runs `init`
// fine and then fails on the first `attach`, so this is checked up front by
// `bin/setup` and re-checked by `doctor`.
export const MIN_GIT_MAJOR = 2;
export const MIN_GIT_MINOR = 42;

export interface GitVersion {
  major: number;
  minor: number;
}

// null when `git --version` fails or prints something unparseable — an exotic
// build is warned about, never blocked.
export async function gitVersion(): Promise<GitVersion | null> {
  const res = await run("git", ["--version"], process.cwd());
  const parsed = res.code === 0 ? res.stdout.match(/^git version (\d+)\.(\d+)/) : null;
  return parsed ? { major: Number(parsed[1]), minor: Number(parsed[2]) } : null;
}

export function gitTooOld({ major, minor }: GitVersion): boolean {
  return major < MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor < MIN_GIT_MINOR);
}
