// What `marrow history` reads from one branch: its tip tree and what each commit changed.
// It reports commit facts and does not work out what a merge kept (spec/cli.md -> history).
// Read-only.

import { gitRaw } from "./git";

export interface Commit { hash: string; date: string; parents: number[] }
interface Rename { from: string; to: string; at: number }
export interface History {
  commits: Commit[]; // oldest first, every parent before its children
  tip: Map<string, string>; // the files at the branch tip: path -> blob
  paths: Map<string, Map<string, number>>; // path -> blob -> newest commit that wrote it
  renames: Rename[]; // made by a commit
  removals: { path: string; at: number }[]; // made by a commit
  pairs: Rename[]; // every rename in any diff, merge diffs against each parent included
  touched: Map<string, Set<number>>; // path -> commits with a diff that lists it
}

// User config must not reorder, hide or reinterpret what is parsed below. -z keeps paths
// unquoted whatever core.quotePath says; -l0 lifts diff.renameLimit.
const LOG = [
  "-c", "diff.orderFile=/dev/null", "log", "--reverse", "--date-order", "--root", "--raw", "-z",
  "-M", "-l0", "--no-rename-empty", "--diff-merges=separate", "--abbrev=12", "--no-relative",
  "--ignore-submodules=none", "--no-show-signature", "--encoding=UTF-8", "--format=%x01%H|%h|%cs|%P",
];

async function read(vault: string, args: string[]): Promise<string[]> {
  const res = await gitRaw(args, vault);
  if (res.code !== 0) throw new Error(`git ${args.includes("log") ? "log" : args[0]} failed: ${res.stderr}`);
  return res.stdout.split("\0");
}

// A submodule entry (160000) has no content to show.
const SUBMODULE = "160000";

async function readTip(vault: string, ref: string): Promise<Map<string, string>> {
  const tip = new Map<string, string>();
  for (const line of await read(vault, ["ls-tree", "-r", "-z", "--full-tree", "--abbrev=12", ref])) {
    const tab = line.indexOf("\t");
    const [mode, , blob] = line.slice(0, tab).split(" ");
    if (tab >= 0 && mode !== SUBMODULE) tip.set(line.slice(tab + 1), blob);
  }
  return tip;
}

type Kind = "wrote" | "removed" | "renamed";

export async function readHistory(vault: string, ref: string): Promise<History> {
  const commits: Commit[] = [];
  const index = new Map<string, number>();
  const touched = new Map<string, Set<number>>();
  const pairs: Rename[] = [];
  // How many of a commit's parent diffs show each change.
  const seen = new Map<string, number>();
  const note = (kind: Kind, at: number, name: string, other: string) => {
    const key = JSON.stringify([kind, at, name, other]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  };
  const touch = (name: string, at: number) => touched.set(name, (touched.get(name) ?? new Set()).add(at));

  const tokens = (await read(vault, [...LOG, ref, "--"])).values();
  let at = -1;
  for (const raw of tokens) {
    const token = raw.replace(/^\n+/, "");
    if (token.startsWith("\x01")) {
      // A merge repeats its header once per parent diff.
      const [full, hash, date, parents] = token.slice(1).split("|");
      if (!index.has(full)) {
        index.set(full, commits.length);
        commits.push({ hash, date, parents: parents.split(" ").filter(Boolean).map((p) => index.get(p)!) });
      }
      at = index.get(full)!;
    } else if (token.startsWith(":")) {
      const [, mode, , blob, status] = token.split(" ");
      const name = tokens.next().value!;
      const target = status.startsWith("R") ? tokens.next().value! : name;
      touch(name, at);
      touch(target, at);
      if (target !== name) {
        pairs.push({ from: name, to: target, at });
        note("renamed", at, name, target);
      }
      if (status === "D" || target !== name) note("removed", at, name, "");
      if (status !== "D" && mode !== SUBMODULE) note("wrote", at, target, blob);
    }
  }

  // A commit made a change only if its diff against every parent shows it.
  const paths: History["paths"] = new Map();
  const renames: Rename[] = [];
  const removals: History["removals"] = [];
  for (const [key, count] of seen) {
    const [kind, at, name, other] = JSON.parse(key) as [Kind, number, string, string];
    if (count < commits[at].parents.length) continue;
    if (kind === "wrote") paths.set(name, (paths.get(name) ?? new Map()).set(other, at));
    else if (kind === "renamed") renames.push({ from: name, to: other, at });
    else removals.push({ path: name, at });
  }
  return { commits, tip: await readTip(vault, ref), paths, renames, removals, pairs, touched };
}

// True when a merge diff lists the path, or the commits that changed it are not one chain
// of ancestors. Otherwise the order of its versions is exact.
export function crossesMerge({ commits, touched }: History, name: string): boolean {
  const changed = touched.get(name)!;
  if ([...changed].some((at) => commits[at].parents.length > 1)) return true;
  const rank: number[] = []; // changes among a commit and its ancestors, along one chain
  let count = 0;
  for (let i = 0; i < commits.length; i++) {
    const before = Math.max(0, ...commits[i].parents.map((p) => rank[p]));
    if (changed.has(i) && before !== count) return true;
    rank.push(changed.has(i) ? ++count : before);
  }
  return false;
}

// The tip content first, then newest writer first.
export function versions({ tip, paths }: History, name: string): { blob: string; at: number }[] {
  const current = tip.get(name);
  return [...paths.get(name)!]
    .map(([blob, at]) => ({ blob, at }))
    .sort((a, b) => Number(b.blob === current) - Number(a.blob === current) || b.at - a.at);
}
