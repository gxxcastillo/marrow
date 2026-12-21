import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { gitIsolated, type SpawnResult } from "./git";
import { parentKind, type ParentChanges } from "./parent-status";

// Revision probes run against the parent's own repository; `gitIsolated` keeps its output
// untrimmed, so trim it here.
async function revGit(args: string[], cwd: string): Promise<SpawnResult> {
  const res = await gitIsolated(args, cwd);
  return { ...res, stdout: res.stdout.trim() };
}

const CURRENT_STATE_LINE_THRESHOLD = 300;
const CURRENT_STATE_BYTE_THRESHOLD = 32 * 1024;

export interface CurrentStateStamp {
  date: string;
  revision: string;
}

export interface CurrentStateInfo {
  content: string;
  lineCount: number;
  byteCount: number;
  stamp: CurrentStateStamp | null;
}

export type ParentFreshness =
  | { kind: "current" }
  | { kind: "stale"; commitsPast: number | null }
  | { kind: "unavailable" };

const CURRENT_STATE_STAMP_RE = /^As of (\d{4}-\d{2}-\d{2}) \([^\r\n]*?@([0-9a-fA-F]+|no-HEAD)(?=[,;)\s])/m;

function validDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function parseCurrentStateStamp(content: string): CurrentStateStamp | null {
  const match = content.match(CURRENT_STATE_STAMP_RE);
  if (!match || !validDate(match[1])) return null;
  return { date: match[1], revision: match[2] };
}

function physicalLineCount(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split(/\r\n|\r|\n/).length;
  return /(?:\r\n|\r|\n)$/.test(content) ? lines - 1 : lines;
}

export async function readCurrentState(agentsPath: string): Promise<CurrentStateInfo | null> {
  const statePath = path.join(agentsPath, "current-state.md");
  if (!existsSync(statePath)) return null;
  const bytes = await readFile(statePath);
  const content = bytes.toString("utf8");
  return { content, lineCount: physicalLineCount(content), byteCount: bytes.length, stamp: parseCurrentStateStamp(content) };
}

export function currentStateOverages(state: CurrentStateInfo): { size: string; limit: number }[] {
  const overages: { size: string; limit: number }[] = [];
  if (state.lineCount > CURRENT_STATE_LINE_THRESHOLD) {
    overages.push({ size: `${state.lineCount} lines`, limit: CURRENT_STATE_LINE_THRESHOLD });
  }
  if (state.byteCount > CURRENT_STATE_BYTE_THRESHOLD) {
    overages.push({ size: `${state.byteCount} bytes`, limit: CURRENT_STATE_BYTE_THRESHOLD });
  }
  return overages;
}

// Compares the stamp with the parent's HEAD. The parent classification decides whether
// there is a measured work tree: bare and ignored parents are neutral, and a failed
// measurement skips the comparison (status reports it in the parent section). Pass
// `changes` when the caller already classified the parent; without it only the cheap
// classification runs, never `git status`.
export async function parentFreshness(parentPath: string, stamp: CurrentStateStamp, changes?: ParentChanges): Promise<ParentFreshness> {
  if (stamp.revision === "no-HEAD") return { kind: "current" };

  const kind = changes?.kind ?? await parentKind(parentPath);
  if (kind === "no-repo" || kind === "ignored") return { kind: "current" };
  if (kind === "unknown") return { kind: "unavailable" };
  const inside = await revGit(["rev-parse", "--is-inside-work-tree"], parentPath);
  if (inside.code !== 0 || inside.stdout !== "true") return { kind: "unavailable" };
  const head = await revGit(["rev-parse", "--verify", "HEAD^{commit}"], parentPath);
  if (head.code !== 0) return { kind: "unavailable" };
  const stamped = await revGit(["rev-parse", "--verify", `${stamp.revision}^{commit}`], parentPath);
  if (stamped.code !== 0) return { kind: "stale", commitsPast: null };
  if (stamped.stdout === head.stdout) return { kind: "current" };

  const ancestor = await revGit(["merge-base", "--is-ancestor", stamped.stdout, head.stdout], parentPath);
  if (ancestor.code !== 0) return { kind: "stale", commitsPast: null };
  const count = await revGit(["rev-list", "--count", `${stamped.stdout}..${head.stdout}`], parentPath);
  const commitsPast = count.code === 0 && /^\d+$/.test(count.stdout) ? Number(count.stdout) : null;
  return { kind: "stale", commitsPast };
}
