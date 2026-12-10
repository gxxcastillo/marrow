// How `history` and `links` read a path argument naming something in a project's `.agents/`.

import { readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

// Case and Unicode form are ignored: a case-insensitive filesystem follows such links.
export const fold = (text: string): string => text.normalize("NFC").toLowerCase();

// Resolves every symlink in a path, including dangling ones. The path need not exist.
export function follow(file: string, hops = 0): string {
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
export const canonical = (file: string): string => path.join(follow(path.dirname(file)), path.basename(file));

// The path relative to `root` with `/` separators, or undefined when it is not strictly inside.
// The `root` prefix is compared ignoring case.
export function inside(root: string, file: string): string | undefined {
  const prefix = root.split(path.sep);
  const parts = file.split(path.sep);
  if (parts.length <= prefix.length || prefix.some((part, i) => fold(part) !== fold(parts[i]))) return undefined;
  return parts.slice(prefix.length).join("/") || undefined;
}

// `.agents/x` means `x`, so a path completed from the project directory works.
export const dropAgentsPrefix = (spelled: string): string => spelled.replace(/^(?:\.\/+)*\.agents(?:\/+|$)/i, "");
