// `marrow history`: path lookup over one project branch's commits. Read-only: it runs
// worktree/ref listing, `git log` and `git ls-tree` against the vault, nothing that writes.

import { realpathSync } from "node:fs";
import path from "node:path";
import { display } from "../format";
import { gitRaw, vaultDir } from "../git";
import { crossesMerge, readHistory, versions, type History } from "../history-log";
import { canonical, dropAgentsPrefix, fold, inside } from "../memory-path";
import { resolveReadProject } from "../thread-project";

// A fragment written as a path to the memory becomes memory-relative. Any other stays as typed.
function relative(fragment: string, agentsPath: string, { paths }: History): string {
  if (path.isAbsolute(fragment)) {
    const root = realpathSync(agentsPath);
    const file = path.resolve(fragment);
    const found = inside(agentsPath, file) ?? inside(root, file) ?? inside(root, canonical(file));
    return found === undefined ? fragment : found + (fragment.endsWith("/") ? "/" : "");
  }
  const bare = fragment.replace(/^(?:\.\/+)+/, "");
  // Without a slash, `.agents` is an ordinary fragment. So is the prefix when history has such a directory.
  const nested = [...paths.keys()].some((name) => fold(name).startsWith(".agents/"));
  return !nested && /^\.agents\//i.test(bare) ? dropAgentsPrefix(bare) : bare;
}

// Paths containing the fragment, plus every earlier name of those paths.
function matching({ paths, pairs }: History, fragment: string): string[] {
  const needle = fold(fragment);
  const found = new Set([...paths.keys()].filter((name) => fold(name).includes(needle)));
  // A Set iterates entries added during the loop, so this follows whole rename chains.
  for (const name of found) for (const pair of pairs) if (pair.to === name) found.add(pair.from);
  // A path that only ever held a submodule has no versions to show.
  return [...found].filter((name) => paths.has(name)).sort();
}

const shellQuote = (word: string): string => (/^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

function header(name: string, history: History): string {
  const { commits, tip, renames, removals, pairs } = history;
  const inCommit = (at: number) => `in ${commits[at].date} ${commits[at].hash}`;
  const current = tip.has(name);
  const notes = [current ? "current" : "not in the current tip"];
  const named = new Set<string>(); // other names a note already mentions
  const renamed = (other: string, words: string, at: number) => {
    named.add(other);
    notes.push(`renamed ${words} ${display(other)} ${inCommit(at)}`);
  };
  if (!current) {
    const away = renames.filter((r) => r.from === name);
    for (const r of away) renamed(r.to, "to", r.at);
    for (const { path, at } of removals) {
      if (path === name && !away.some((r) => r.at === at)) notes.push(`removed ${inCommit(at)}`);
    }
  }
  for (const r of renames) if (r.to === name) renamed(r.from, "from", r.at);
  // Pairs that only a merge diff shows: related names, with no claim about direction.
  for (const { from, to } of pairs) {
    const other = from === name ? to : to === name ? from : undefined;
    if (other === undefined || named.has(other) || renames.some((r) => r.from === from && r.to === to)) continue;
    named.add(other);
    notes.push(`a merge diff pairs it with ${display(other)}`);
  }
  return `${display(name)}  (${notes.join("; ")})`;
}

async function run(fragment: string, projectArg: string | undefined, marrowHome: string, cwd: string): Promise<number> {
  // Absolute, so the printed commands work from any directory.
  const vault = path.resolve(vaultDir(marrowHome));
  const project = await resolveReadProject(marrowHome, projectArg, cwd, "history");
  if (typeof project === "string") {
    console.error(project);
    return 1;
  }

  const ref = `refs/heads/${project.key}`;
  if ((await gitRaw(["rev-parse", "--verify", "--quiet", ref], vault)).code !== 0) {
    console.error(`history: ${project.key} has no committed history`);
    return 1;
  }
  const history = await readHistory(vault, ref);
  const found = matching(history, relative(fragment, project.agentsPath, history));
  if (found.length === 0) {
    console.error(`history: no path matching ${JSON.stringify(fragment)} in the history of ${project.key}`);
    return 1;
  }

  const open = `git --git-dir=${shellQuote(vault)} cat-file blob`;
  for (const name of found) {
    console.log(header(name, history));
    if (crossesMerge(history, name)) console.log("  history crosses a merge: order and dates do not show which content was kept");
    for (const { blob, at } of versions(history, name)) {
      console.log(`  ${history.commits[at].date}  ${history.commits[at].hash}  ${open} ${blob}`);
    }
  }
  return 0;
}

export async function historyCommand(fragment: string, projectArg: string | undefined, marrowHome: string, cwd: string): Promise<number> {
  try {
    return await run(fragment, projectArg, marrowHome, cwd);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`history: ${reason.replace(/\s*\n\s*/g, " ")}`);
    return 1;
  }
}
