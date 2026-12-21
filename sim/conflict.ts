// A content conflict settled the way a person who wants to keep everything does: the marker lines
// go, both sides stay. Each side's lines are recorded so a later read can prove they survived.
import path from "node:path";
import type { Fixture } from "./fixture";

export interface Conflict { file: string; ours: string[]; theirs: string[]; markers: boolean }
export interface ContentLoss { file: string; side: "ours" | "theirs"; line: string }

const OPEN = /^<{7}( .*)?$/;
const MID = /^={7}$/;
const CLOSE = /^>{7}( .*)?$/;
export const isMarker = (line: string): boolean => OPEN.test(line) || MID.test(line) || CLOSE.test(line);

// The two sides of every marked hunk and the text without the marker lines.
export function keepBoth(text: string): { ours: string[]; theirs: string[]; merged: string; markers: boolean } {
  const ours: string[] = [];
  const theirs: string[] = [];
  const kept: string[] = [];
  let side: "none" | "ours" | "theirs" = "none";
  let markers = false;
  for (const line of text.split("\n")) {
    if (side === "none" && OPEN.test(line)) { side = "ours"; markers = true; continue; }
    if (side === "ours" && MID.test(line)) { side = "theirs"; continue; }
    if (side === "theirs" && CLOSE.test(line)) { side = "none"; continue; }
    if (side === "ours") ours.push(line);
    if (side === "theirs") theirs.push(line);
    kept.push(line);
  }
  const real = (xs: string[]) => xs.filter((l) => l.trim() !== "");
  return { ours: real(ours), theirs: real(theirs), merged: kept.join("\n"), markers };
}

// Rewrites `file` (relative to the checkout) with both sides and returns what each side held.
export async function resolveFile(fx: Fixture, cwd: string, file: string): Promise<Conflict> {
  const full = path.join(cwd, file);
  if (!(await fx.exists(full))) return { file, ours: [], theirs: [], markers: false };
  const { ours, theirs, merged, markers } = keepBoth(await fx.read(full));
  if (markers) await fx.write(full, merged);
  return { file, ours, theirs, markers };
}

// Every line either side added that the file no longer holds.
export async function verifyConflicts(fx: Fixture, cwd: string, conflicts: Conflict[]): Promise<ContentLoss[]> {
  const lost: ContentLoss[] = [];
  for (const c of conflicts) {
    const full = path.join(cwd, c.file);
    const has = new Set((await fx.exists(full) ? await fx.read(full) : "").split("\n"));
    for (const [side, lines] of [["ours", c.ours], ["theirs", c.theirs]] as const) {
      for (const line of lines) if (!has.has(line)) lost.push({ file: c.file, side, line });
    }
    if (!(await fx.exists(full))) lost.push({ file: c.file, side: "ours", line: "(the file is gone)" });
  }
  return lost;
}
