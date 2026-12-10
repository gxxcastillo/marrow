// `marrow links`: what in one project's memory points at a file or directory there, to check
// before deleting or moving it. Read-only: it lists worktrees and reads files.

import { readlinkSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { display } from "../format";
import { destinationPaths, markdownLinks } from "../markdown-links";
import { resolveReadProject } from "../thread-project";

const MARKDOWN = /\.(?:md|markdown|mdx)$/i;
// Case and Unicode form are ignored: a case-insensitive filesystem follows such links.
const fold = (text: string): string => text.normalize("NFC").toLowerCase();

// Resolves every symlink in a path, including dangling ones. The path need not exist.
function follow(file: string, hops = 0): string {
  try {
    return realpathSync(file);
  } catch {
    const parent = path.dirname(file);
    if (parent === file) return file;
    const here = path.join(follow(parent, hops), path.basename(file));
    try {
      return hops < 20 ? follow(path.resolve(path.dirname(here), readlinkSync(here)), hops + 1) : here;
    } catch {
      return here; // not a symlink
    }
  }
}

// Resolves symlinks in the directories of a path, but not in its last part.
const canonical = (file: string): string => path.join(follow(path.dirname(file)), path.basename(file));

// The path relative to `root` with `/` separators, or undefined when it is not strictly inside.
// The `root` prefix is compared ignoring case.
function inside(root: string, file: string): string | undefined {
  const prefix = root.split(path.sep);
  const parts = file.split(path.sep);
  if (parts.length <= prefix.length || prefix.some((part, i) => fold(part) !== fold(parts[i]))) return undefined;
  return parts.slice(prefix.length).join("/") || undefined;
}

const exists = async (file: string) => lstat(file).catch((error) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
});

interface Files { markdown: string[]; other: number; symlinks: string[] }

// Regular files under `dir`, skipping .git. Symlinks are listed, never read.
async function walk(dir: string, prefix: string, files: Files): Promise<Files> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const name = prefix + entry.name;
    if (entry.isSymbolicLink()) files.symlinks.push(name);
    else if (entry.isDirectory()) await walk(path.join(dir, entry.name), `${name}/`, files);
    else if (entry.isFile() && MARKDOWN.test(entry.name)) files.markdown.push(name);
    else files.other++;
  }
  return files;
}

// Finds the target's memory-relative path written as text. A bare word such as `history`
// is searched only as `history/`, to keep prose out.
function mentionPattern(target: string): RegExp {
  const needle = /[/.]/.test(target) ? target : `${target}/`;
  const escaped = fold(needle).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const end = needle.endsWith("/") ? "" : "(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])";
  // `_` is not a word character here: it may be emphasis around the path.
  return new RegExp(`(?<![\\p{L}\\p{N}-])${escaped}${end}`, "u");
}

const excerpt = (line: string): string => {
  const text = line.trim();
  return display(text.length > 100 ? `${text.slice(0, 100)}...` : text);
};

async function run(targetArg: string, projectArg: string | undefined, marrowHome: string, cwd: string): Promise<number> {
  const project = await resolveReadProject(marrowHome, projectArg, cwd, "links");
  if (typeof project === "string") {
    console.error(project);
    return 1;
  }

  const root = realpathSync(project.agentsPath);
  // `.agents/x` means `x`, so a path completed from the project directory works.
  const spelled = (await exists(path.join(root, ".agents"))) ? targetArg : targetArg.replace(/^(?:\.\/)*\.agents(?:\/+|$)/i, "");
  const target = targetArg === "" ? undefined : inside(root, canonical(path.resolve(root, spelled)));
  if (target === undefined) {
    console.error(`links: ${JSON.stringify(targetArg)} is not a file or directory inside ${root} (paths are relative to it)`);
    return 1;
  }
  const wanted = fold(target);
  const covered = (name: string | undefined) => name !== undefined && (fold(name) === wanted || fold(name).startsWith(`${wanted}/`));

  // Whether a destination written in `source` means the target or something inside it.
  const pointsAtTarget = (source: string, destination: string): boolean =>
    destinationPaths(destination).some((dest) => {
      const resolved = [path.resolve(root, path.dirname(source), dest)];
      // A leading `/` is a filesystem path or, on a forge, a path from the repository root.
      if (dest.startsWith("/")) resolved.push(path.join(root, dest));
      // As written, and through symlinks: either may be what the target names.
      return resolved
        .flatMap((file) => [file, canonical(file), follow(file)])
        .some((file) => covered(inside(root, file)) || covered(inside(project.agentsPath, file)));
    });

  const files = await walk(root, "", { markdown: [], other: 0, symlinks: [] });
  const sources = files.markdown.filter((name) => !covered(name)).sort();
  // The target as typed, too, when it went through a symlink.
  const typed = inside(root, path.resolve(root, spelled));
  const patterns = [...new Set([target, typed ?? target])].map(mentionPattern);
  const links: string[] = [];
  const mentions: string[] = [];
  for (const source of sources) {
    const text = await readFile(path.join(root, source), "utf8");
    const hits = markdownLinks(text).filter((link) => pointsAtTarget(source, link.destination));
    for (const hit of new Set(hits.map((h) => `  ${display(source)}:${h.line}  ${display(h.destination)}`))) links.push(hit);
    const linked = new Set(hits.map((h) => h.line));
    text.split("\n").forEach((line, i) => {
      if (!linked.has(i + 1) && patterns.some((pattern) => pattern.test(fold(line)))) mentions.push(`  ${display(source)}:${i + 1}  ${excerpt(line)}`);
    });
  }

  const present = await exists(path.join(root, target));
  const state = !present ? "does not exist" : present.isDirectory() ? "directory" : present.isSymbolicLink() ? "symlink" : "file";
  console.log(`target: ${display(target)}  (${state}) in ${project.key}`);
  console.log(links.length ? `Markdown links to it (${links.length}):` : "Markdown links to it: none found");
  for (const hit of links) console.log(hit);
  console.log(mentions.length ? `Other lines naming its path (${mentions.length}):` : "Other lines naming its path: none found");
  for (const hit of mentions) console.log(hit);

  const count = files.markdown.length - sources.length;
  console.log(
    `Checked ${sources.length} Markdown file(s) in ${display(root)}` +
      (count ? `, leaving out ${count} inside the target.` : "."),
  );
  console.log(
    `Not checked: ${files.other} non-Markdown file(s); the parent project; other projects; trackers and other external places; ` +
      "references by file name or id without this path.",
  );
  if (files.symlinks.length) console.log(`Symlinks not read: ${files.symlinks.sort().map(display).join(", ")}`);
  return links.length || mentions.length ? 0 : 1;
}

export async function linksCommand(target: string, projectArg: string | undefined, marrowHome: string, cwd: string): Promise<number> {
  try {
    return await run(target, projectArg, marrowHome, cwd);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`links: ${reason.replace(/\s*\n\s*/g, " ")}`);
    return 1;
  }
}
