// What a person does when `sync` refuses because the checkout has local changes and the origin has
// moved: the git commands the refusal prints, in order. A conflict is settled by keeping both
// sides of every file (conflict.ts). A stash is popped only if this run created it, and dropped
// only if a conflicted pop left it behind and the conflicts are resolved.
import path from "node:path";
import { resolveFile, verifyConflicts, type Conflict, type ContentLoss } from "./conflict";
import type { MachineName } from "./cli";
import type { Fixture } from "./fixture";

export interface GitOut { code: number; stdout: string; stderr: string }
export type GitRun = (args: string[], label: string) => Promise<GitOut>;
export interface Io { git: GitRun; fx: Fixture; cwd: string }

// Words as a shell reads what `sync` prints: bare, single-quoted, or `\'` between quoted parts.
export const words = (line: string): string[] =>
  [...line.matchAll(/(?:'[^']*'|\\.|[^\s'\\])+/g)].map((m) => m[0].replace(/'([^']*)'|\\(.)/g, (_, quoted, escaped) => quoted ?? escaped));

// The `git ...` lines under "reconcile manually:" in a refusal, as argument lists, and the branch named.
export function printedSteps(text: string): { branch: string; steps: string[][] } | undefined {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /reconcile manually:/.test(l));
  const branch = /origin\/([^\s;`'"]+)/.exec(lines[at] ?? "")?.[1];
  if (at < 0 || !branch) return undefined;
  const steps: string[][] = [];
  for (const l of lines.slice(at + 1)) {
    const m = /^\s+git\s+(.+?)\s*$/.exec(l);
    if (m) steps.push(words(m[1]));
    else if (!/^\s+cd\s/.test(l)) break;
  }
  return steps.length > 0 ? { branch, steps } : undefined;
}

export interface Followed {
  steps: { args: string[]; code: number }[];
  events: string[]; // what a careful person would note: a skipped pop
  failures: string[]; // anything that did not go as the printed steps promise
  conflicts: Conflict[];
  stash?: string; // sha of the stash this run created and still holds
  next: number; // index of the next printed step
  pending?: string[]; // the step that left unmerged paths, not yet settled
}
export const fresh = (): Followed => ({ steps: [], events: [], failures: [], conflicts: [], next: 0 });

const one = (r: GitOut): string => (r.stderr || r.stdout).trim().split("\n")[0] ?? "";
// Subcommands the sim runs from a refusal's printed steps or for its own settling. The refusal prints
// stash, pull, merge and stash pop; the rest settle conflicts. Anything else is not run.
export const ALLOWED_GIT = ["stash", "merge", "pull", "add", "rm", "commit", "diff", "rev-parse", "status"];
const isStash = (a: string[]) => a[0] === "stash" && (a.length === 1 || a[1] === "push");

async function run(io: Io, f: Followed, args: string[], label: string): Promise<GitOut> {
  const r = await io.git(args, label);
  if (!label.startsWith("check:")) f.steps.push({ args, code: r.code }); // lookups are not steps
  return r;
}
const top = async (io: Io, f: Followed): Promise<string | undefined> => {
  const r = await run(io, f, ["rev-parse", "-q", "--verify", "refs/stash"], "check: stash top");
  return r.code === 0 ? r.stdout.trim() : undefined;
};
const unmerged = async (io: Io, f: Followed): Promise<string[]> =>
  (await run(io, f, ["diff", "--name-only", "--diff-filter=U"], "check: unmerged paths")).stdout.split("\n").filter(Boolean);

// Resolves the unmerged paths a failed step left (both sides kept), finishes a merge in progress
// and drops the stash of a conflicted pop. Returns false when it could not leave a clean index.
export async function settle(io: Io, f: Followed, step: string[]): Promise<boolean> {
  for (const file of await unmerged(io, f)) {
    const c = await resolveFile(io.fx, io.cwd, file);
    f.conflicts.push(c);
    const staged = await run(io, f, (await io.fx.exists(path.join(io.cwd, file))) ? ["add", "--", file] : ["rm", "--quiet", "--", file], `reconcile: keep both sides of ${file}`);
    if (staged.code !== 0) f.failures.push(`could not stage ${file}: ${one(staged)}`);
  }
  if ((await unmerged(io, f)).length > 0) { f.failures.push("unresolved paths remain after resolving"); return false; }
  if ((await run(io, f, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], "check: merge in progress")).code === 0) {
    const c = await run(io, f, ["commit", "--no-edit"], "reconcile: finish the merge");
    if (c.code !== 0) { f.failures.push(`merge commit failed: ${one(c)}`); return false; }
  }
  if (step[0] === "stash" && step[1] === "pop" && f.stash && (await top(io, f)) === f.stash) {
    const d = await run(io, f, ["stash", "drop"], "reconcile: drop the stash this run created");
    if (d.code === 0) f.stash = undefined;
    else f.failures.push(`stash drop failed: ${one(d)}`);
  }
  return true;
}

// Runs the printed steps from `f.next`. With `stop`, a step that leaves unmerged paths is left
// pending for the caller to look at, then `settle` and call again.
export async function follow(io: Io, steps: string[][], stop = false, f: Followed = fresh()): Promise<Followed> {
  if (f.pending) { if (!(await settle(io, f, f.pending))) return f; f.pending = undefined; }
  while (f.next < steps.length) {
    const args = steps[f.next++];
    if (!ALLOWED_GIT.includes(args[0])) { f.failures.push(`printed step not run, git ${args[0]} is not on the allowlist: git ${args.join(" ")}`); break; }
    const label = `reconcile: git ${args.join(" ")}`;
    if (isStash(args)) {
      const before = await top(io, f);
      const r = await run(io, f, args, label);
      const after = await top(io, f);
      if (r.code === 0 && after && after !== before) f.stash = after;
      // `sync` prints a stash only for a dirty checkout, with untracked files included.
      else if (r.code === 0) f.failures.push(`git stash saved nothing (${one(r)})`);
      else { f.failures.push(`git stash exit ${r.code}: ${one(r)}`); break; }
      continue;
    }
    if (args[0] === "stash" && args[1] === "pop") {
      if (!f.stash) { f.events.push("skipped the printed git stash pop: this run stashed nothing"); continue; }
      if ((await top(io, f)) !== f.stash) { f.failures.push("the stash this run created is no longer on top; not popped"); break; }
    }
    const r = await run(io, f, args, label);
    if (r.code === 0) { if (args[0] === "stash" && args[1] === "pop") f.stash = undefined; continue; }
    if ((await unmerged(io, f)).length === 0) { f.failures.push(`git ${args.join(" ")} exit ${r.code}: ${one(r)}`); break; }
    if (stop) { f.pending = args; return f; }
    if (!(await settle(io, f, args))) break;
  }
  if (f.stash && !f.pending && f.failures.length === 0) f.failures.push("the stash this run created was kept and not applied");
  return f;
}

export interface Reconcile {
  day: number; machine: MachineName; project: string; branch: string;
  steps: { args: string[]; code: number }[]; events: string[]; failures: string[];
  conflicts: Conflict[]; lost: ContentLoss[]; // lost: filled after the next sync, by `verify`
  blocked: boolean; // unmerged paths or a merge are still there, so `sync` must not run again
}

export type At = { day: number; machine: MachineName; project: string };

// The record of a followed refusal; `blocked` is read from the checkout, so it is true when a
// conflict or a merge is still open.
export async function record(io: Io, f: Followed, branch: string, at: At): Promise<Reconcile> {
  const blocked = (await unmerged(io, f)).length > 0 || (await run(io, f, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], "check: merge in progress")).code === 0;
  return { ...at, branch, steps: f.steps, events: f.events, failures: f.failures, conflicts: f.conflicts, lost: [], blocked };
}

export async function reconcile(io: Io, refusal: string, at: At): Promise<Reconcile | undefined> {
  const printed = printedSteps(refusal);
  return printed ? record(io, await follow(io, printed.steps), printed.branch, at) : undefined;
}

// After the next sync: each side's added lines are still in each conflicted file.
export async function verify(io: Io, rec: Reconcile): Promise<void> {
  rec.lost = await verifyConflicts(io.fx, io.cwd, rec.conflicts);
}
