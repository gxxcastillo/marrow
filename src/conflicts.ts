// Conflicted files in an `.agents/` worktree: unmerged index entries, or Markdown still
// holding conflict marker lines. Definition and scope: spec/cli.md -> sync -> Conflicted files.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { gitIsolated } from "./git";

const MARKDOWN = /\.(?:md|markdown|mdx)$/i;
// Matched in this order. A lone `=======` is a setext heading underline and matches nothing.
const MARKERS = [/^<<<<<<< /gm, /^=======/gm, /^>>>>>>> /gm];

export function hasConflictMarkers(content: string | Uint8Array): boolean {
  const text = typeof content === "string" ? content : new TextDecoder().decode(content);
  let from = 0;
  return MARKERS.every((marker) => {
    marker.lastIndex = from;
    const found = marker.test(text);
    from = marker.lastIndex;
    return found;
  });
}

// A failed or short listing would read as "not conflicted", so both throw.
async function listing(agentsPath: string, args: string[]): Promise<string[]> {
  const res = await gitIsolated(["--no-optional-locks", ...args], agentsPath);
  if (res.code !== 0 || /could not open/.test(res.stderr)) throw new Error(`git ${args[0]} failed: ${res.stderr}`);
  return res.stdout.split("\0").filter(Boolean);
}

// Regular files only: git commits a symlink's target path, not the content behind it.
function fileHasMarkers(file: string): boolean {
  try {
    return lstatSync(file).isFile() && hasConflictMarkers(readFileSync(file));
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    // A name holding U+FFFD did not decode, so "not found" says nothing about that file.
    if ((code === "ENOENT" || code === "ENOTDIR") && !file.includes("\uFFFD")) return false;
    throw err;
  }
}

// An unmerged or resolve-undo record is `<mode> <sha> <stage>\t<path>`.
const recordPath = (record: string) => record.slice(record.indexOf("\t") + 1);

interface Staged {
  name: string;
  sha: string;
}

// Markdown files whose index entry differs from HEAD.
async function stagedMarkdown(agentsPath: string): Promise<Staged[]> {
  const raw = await listing(agentsPath, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev"]);
  const staged: Staged[] = [];
  // Records alternate: `:<old mode> <new mode> <old sha> <new sha> <status>`, then the path.
  for (let i = 0; i < raw.length; i += 2) {
    const [, mode, , sha] = raw[i].split(" ");
    if (mode.startsWith("100") && MARKDOWN.test(raw[i + 1])) staged.push({ name: raw[i + 1], sha });
  }
  return staged;
}

async function markedBlobs(agentsPath: string, staged: Staged[]): Promise<string[]> {
  const found: string[] = [];
  for (const { name, sha } of staged) {
    const blob = await gitIsolated(["cat-file", "blob", sha], agentsPath);
    if (blob.code !== 0) throw new Error(`git cat-file failed: ${blob.stderr}`);
    if (hasConflictMarkers(blob.stdout)) found.push(name);
  }
  return found;
}

// Staged content that the file on disk no longer shows.
async function stagedWithMarkers(agentsPath: string): Promise<string[]> {
  const staged = await stagedMarkdown(agentsPath);
  if (staged.length === 0) return [];
  // A file that matches its index entry is covered by the scan of the files on disk.
  const changed = new Set(await listing(agentsPath, ["diff-files", "--name-only", "-z"]));
  return markedBlobs(agentsPath, staged.filter((s) => changed.has(s.name)));
}

// Sorted paths relative to `agentsPath`; empty when nothing is conflicted. Read-only, and
// throws when it cannot tell.
export async function conflictedFiles(agentsPath: string): Promise<string[]> {
  const [unmerged, files, staged] = await Promise.all([
    listing(agentsPath, ["ls-files", "-z", "--unmerged"]),
    listing(agentsPath, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
    stagedWithMarkers(agentsPath),
  ]);
  const marked = [...new Set(files)].filter((name) => MARKDOWN.test(name) && fileHasMarkers(path.join(agentsPath, name)));
  return [...new Set([...unmerged.map(recordPath), ...marked, ...staged])].sort();
}

// The same for a directory that is not a worktree yet: Markdown that `git add -A` would commit
// there. The vault supplies the repository-wide ignore rules; nothing is written to it.
export async function conflictedPlainFiles(agentsPath: string, vault: string): Promise<string[]> {
  const files = await listing(agentsPath, [`--git-dir=${vault}`, `--work-tree=${agentsPath}`, "ls-files", "-z", "--others", "--exclude-standard"]);
  return files.filter((name) => MARKDOWN.test(name) && fileHasMarkers(path.join(agentsPath, name))).sort();
}

// Whether marrow must leave `README.md` alone: rewriting its managed parts can remove some of
// its marker lines, and the rest then pass the check above. Follows a symlink, as the writers
// do. A directory without `.git` is not a worktree yet, so it has no index to ask.
export async function readmeConflicted(agentsPath: string): Promise<boolean> {
  const readme = path.join(agentsPath, "README.md");
  if (existsSync(readme) && hasConflictMarkers(readFileSync(readme))) return true;
  if (!existsSync(path.join(agentsPath, ".git"))) return false;
  return (await listing(agentsPath, ["ls-files", "-z", "--unmerged", "--", "README.md"])).length > 0;
}

// `git add` keeps the stages of each conflict it resolves, as resolve-undo records.
export function resolveUndoRecords(agentsPath: string): Promise<string[]> {
  return listing(agentsPath, ["ls-files", "-z", "--resolve-undo"]);
}

// For after `git add -A`: what is staged holding marker lines, and any conflict that arose
// since `before` was read. A conflict the add resolved is made unmerged again, so that the
// next check still reports it.
export async function conflictsAfterAdd(agentsPath: string, before: string[]): Promise<string[]> {
  const marked = await markedBlobs(agentsPath, await stagedMarkdown(agentsPath));
  const known = new Set(before);
  const resolved = (await resolveUndoRecords(agentsPath)).filter((record) => !known.has(record)).map(recordPath);
  if (resolved.length > 0) {
    const res = await gitIsolated(["update-index", "--unresolve", "--", ...new Set(resolved)], agentsPath);
    if (res.code !== 0) throw new Error(`git update-index --unresolve failed: ${res.stderr}`);
  }
  const unmerged = (await listing(agentsPath, ["ls-files", "-z", "--unmerged"])).map(recordPath);
  return [...new Set([...marked, ...unmerged])].sort();
}
