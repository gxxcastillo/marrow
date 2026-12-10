// Uncommitted changes in a parent project directory, apart from its memory worktree.

import { existsSync } from "node:fs";
import { countLabel } from "./format";
import { gitRaw } from "./git";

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

// Inherited from a hook or a shell, these point Git at another repository or change how
// pathspecs are read: `git rev-parse --local-env-vars`, then the pathspec switches.
const INHERITED_GIT_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX",
  "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
  "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS",
];

function parentGit(args: string[], cwd: string) {
  // LC_ALL=C: the messages matched below are translated in other locales.
  const removed = Object.fromEntries(INHERITED_GIT_VARS.map((name) => [name, undefined]));
  return gitRaw(args, cwd, { ...removed, LC_ALL: "C" });
}

function failed(stderr: string): ParentChanges {
  const lines = stderr.split("\n");
  const line = lines.find((text) => /^(fatal|error):/.test(text)) ?? lines[0];
  return { kind: "unknown", reason: `git status failed: ${line}` };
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
    const res = await parentGit(STATUS_ARGS, parentPath);
    if (res.code !== 0) {
      // A broken `.git` pointer says "not a git repository: <path>" and is a failure.
      // A directory beside its bare repository has no work tree to measure.
      const noRepo = res.stderr.includes("not a git repository (or any") ||
        res.stderr.includes("must be run in a work tree");
      return noRepo ? { kind: "no-repo" } : failed(res.stderr);
    }
    // Git exits 0 after skipping a directory it cannot read. Any counts are then partial.
    if (res.stderr.includes("could not open directory")) return failed(res.stderr);
    const changes = countEntries(res.stdout);
    if (res.stdout !== "") return changes;
    // An enclosing repository that ignores this directory also reports nothing.
    const ignored = await parentGit(["check-ignore", "-q", "."], parentPath);
    if (ignored.code === 0) return { kind: "ignored" };
    return ignored.code === 1 ? changes : failed(ignored.stderr);
  } catch (error) {
    return { kind: "unknown", reason: `git status failed: ${error instanceof Error ? error.message : String(error)}` };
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
