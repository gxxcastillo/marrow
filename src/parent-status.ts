// Uncommitted changes in a parent project directory, apart from its memory worktree.

import { existsSync } from "node:fs";
import { countLabel } from "./format";
import { gitIsolated } from "./git";

export type ParentChanges =
  | { kind: "measured"; tracked: number; untracked: number }
  | { kind: "no-repo" }
  | { kind: "ignored" }
  | { kind: "unknown"; reason: string };

// The pathspecs are relative to the project directory, so an enclosing repo's other
// files stay out. `--no-optional-locks` keeps the query from rewriting the index.
const STATUS_ARGS = [
  "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--renames",
  "--", ".", ":(exclude).agents",
];

function failed(stderr: string): ParentChanges {
  const lines = stderr.split("\n");
  const line = lines.find((text) => /^(fatal|error):/.test(text)) ?? lines[0];
  return { kind: "unknown", reason: `git status failed: ${line}` };
}

// A directory with no repository, or beside a bare one, has no work tree to measure. A
// broken `.git` pointer says "not a git repository: <path>" and is a failure instead.
function isNoRepoError(stderr: string): boolean {
  return stderr.includes("not a git repository (or any") || stderr.includes("must be run in a work tree");
}

function countEntries(porcelain: string): ParentChanges {
  let tracked = 0;
  let untracked = 0;
  const fields = porcelain.split("\0");
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    const code = fields[i].slice(0, 2);
    if (code === "??") untracked++;
    else tracked++;
    if (/[RC]/.test(code)) i++; // the next field is the source path of the same entry
  }
  return { kind: "measured", tracked, untracked };
}

export async function parentChanges(parentPath: string): Promise<ParentChanges> {
  if (!existsSync(parentPath)) return { kind: "unknown", reason: "parent directory missing" };
  try {
    const res = await gitIsolated(STATUS_ARGS, parentPath);
    if (res.code !== 0) {
      return isNoRepoError(res.stderr) ? { kind: "no-repo" } : failed(res.stderr);
    }
    // Git exits 0 after skipping a directory it cannot read. Any counts are then partial.
    if (res.stderr.includes("could not open directory")) return failed(res.stderr);
    const changes = countEntries(res.stdout);
    if (res.stdout !== "") return changes;
    // An enclosing repository that ignores this directory also reports nothing.
    const ignored = await gitIsolated(["check-ignore", "-q", "."], parentPath);
    if (ignored.code === 0) return { kind: "ignored" };
    return ignored.code === 1 ? changes : failed(ignored.stderr);
  } catch (error) {
    return { kind: "unknown", reason: `git status failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// The classification of `parentChanges` without running `git status`: "work-tree" stands for
// a parent that would be measured. A directory the enclosing repository ignores is told apart
// by `check-ignore` plus an empty index slice, which is when `parentChanges` reports it too.
export async function parentKind(parentPath: string): Promise<ParentChanges["kind"] | "work-tree"> {
  if (!existsSync(parentPath)) return "unknown";
  try {
    const inside = await gitIsolated(["rev-parse", "--is-inside-work-tree"], parentPath);
    if (inside.code !== 0) return isNoRepoError(inside.stderr) ? "no-repo" : "unknown";
    if (inside.stdout.trim() === "false") return "no-repo";
    const ignored = await gitIsolated(["check-ignore", "-q", "."], parentPath);
    if (ignored.code === 1) return "work-tree";
    if (ignored.code !== 0) return "unknown";
    const tracked = await gitIsolated(["ls-files", "-z", "--", ".", ":(exclude).agents"], parentPath);
    if (tracked.code !== 0) return "unknown";
    return tracked.stdout === "" ? "ignored" : "work-tree";
  } catch {
    return "unknown";
  }
}

// Empty when no parent has changes or failed to answer. A plain or ignored directory is a
// supported attachment, so it is named only beside other lines, where silence would read as
// clean.
export function parentStatusLines(parents: Array<{ project: string; changes: ParentChanges }>): string[] {
  const needsSection = parents.some(({ changes }) =>
    changes.kind === "unknown" || (changes.kind === "measured" && changes.tracked + changes.untracked > 0));
  if (!needsSection) return [];

  return parents.flatMap(({ project, changes }) => {
    if (changes.kind === "no-repo") return [`  ${project}: not a Git repository`];
    if (changes.kind === "ignored") return [`  ${project}: not tracked by Git (ignored by an enclosing repository)`];
    if (changes.kind === "unknown") return [`  ${project}: unknown (${changes.reason})`];
    const counts = [
      changes.tracked > 0 ? countLabel(changes.tracked, "tracked entry", "tracked entries") : "",
      changes.untracked > 0 ? countLabel(changes.untracked, "untracked entry", "untracked entries") : "",
    ].filter(Boolean);
    return counts.length > 0 ? [`  ${project}: ${counts.join(", ")}`] : [];
  });
}
