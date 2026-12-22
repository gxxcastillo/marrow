import path from "node:path";
import { aheadBehind, dirtyCount, lastCommit } from "./git";
import { conflictedFiles } from "./conflicts";
import { countLabel, displayPath, shorten } from "./format";
import { memoryWeight, WEIGHT_THRESHOLD_BYTES } from "./memory-weight";
import { currentStateOverages, parentFreshness, readCurrentState } from "./current-state";
import { blockedOnYouLines } from "./memory-files";
import { threadHealth } from "./thread-graph";
import type { ParentChanges } from "./parent-status";

export interface ProjectCounts {
  dirty: number;
  unpushed: number;
  ahead: number;
  behind: number;
  stale: number;
  unstamped: number;
  oversized: number;
  heavy: number;
  ignored: number;
  unmeasured: number;
  conflicted: number;
  unchecked: number;
}

export interface Blocker {
  project: string;
  line: string;
}

export interface CollectedProject {
  row: string[];
  blockers: Blocker[];
  counts: ProjectCounts;
}

export function emptyCounts(): ProjectCounts {
  return { dirty: 0, unpushed: 0, ahead: 0, behind: 0, stale: 0, unstamped: 0, oversized: 0, heavy: 0, ignored: 0, unmeasured: 0, conflicted: 0, unchecked: 0 };
}

export function addCounts(total: ProjectCounts, part: ProjectCounts): void {
  for (const key of Object.keys(total) as Array<keyof ProjectCounts>) total[key] += part[key];
}

function syncLabel(ab: { ahead: number; behind: number } | null): string {
  if (!ab) return "not pushed";
  if (ab.ahead === 0 && ab.behind === 0) return "synced";

  const pending: string[] = [];
  if (ab.ahead > 0) pending.push(`${countLabel(ab.ahead, "commit")} to push`);
  if (ab.behind > 0) pending.push(`${countLabel(ab.behind, "commit")} to pull`);
  return pending.join(", ");
}

function displayCommit(commit: { date: string; subject: string } | null, projectKey: string): string {
  if (!commit) return "no commits";
  const prefix = `${projectKey}: `;
  const subject = commit.subject.startsWith(prefix) ? commit.subject.slice(prefix.length) : commit.subject;
  return `${commit.date} ${subject}`;
}

function staleLabel(commitsPast: number | null): string {
  if (commitsPast === null) return "stale (parent distance from stamp unmeasurable)";
  return `stale (parent ${countLabel(commitsPast, "commit")} past stamp)`;
}

// Only called above the 5MiB threshold: M or G, one decimal.
function formatWeight(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)}M`;
  return `${(mb / 1024).toFixed(1)}G`;
}

// Longest failure reason shown in the STATUS cell; the full line is cut earlier by failureReason.
export const REASON_WIDTH = 60;

// Runs every memory probe for one attached worktree. Nothing is shared with the
// caller until this returns, so a throw leaves no partial row, blocker or count.
export async function collectProject(wt: { path: string; branch: string }, parent?: ParentChanges): Promise<CollectedProject> {
  const counts = emptyCounts();
  const blockers: Blocker[] = [];
  const dirty = await dirtyCount(wt.path);
  const ab = await aheadBehind(wt.path, wt.branch);
  const commit = await lastCommit(wt.path);
  const state = await readCurrentState(wt.path);
  const signals: string[] = [];
  // Caught here so a failed check keeps the project's other signals and never reads as clean.
  try {
    const conflicted = await conflictedFiles(wt.path);
    if (conflicted.length > 0) {
      counts.conflicted++;
      signals.push(`conflicted (${countLabel(conflicted.length, "file")})`);
    }
  } catch (err) {
    counts.unchecked++;
    signals.push(`conflict check failed (${shorten(failureReason(err), REASON_WIDTH)})`);
  }
  if (state?.stamp) {
    const freshness = await parentFreshness(path.dirname(wt.path), state.stamp, parent);
    if (freshness.kind === "stale") {
      counts.stale++;
      signals.push(staleLabel(freshness.commitsPast));
    }
  }
  if (state && !state.stamp) {
    counts.unstamped++;
    signals.push("freshness unknown (missing or malformed As of stamp)");
  }
  const overages = state ? currentStateOverages(state) : [];
  if (overages.length > 0) {
    counts.oversized++;
    signals.push(`large current-state.md (${overages.map(({ size }) => size).join(", ")})`);
  }
  const weight = await memoryWeight(wt.path);
  if (!weight) {
    counts.unmeasured++;
    signals.push("size unavailable");
  }
  if (weight && weight.memory > WEIGHT_THRESHOLD_BYTES) {
    counts.heavy++;
    signals.push(`heavy memory (${formatWeight(weight.memory)})`);
  }
  if (weight && weight.ignored > WEIGHT_THRESHOLD_BYTES) {
    counts.ignored++;
    signals.push(`large ignored files (${formatWeight(weight.ignored)})`);
  }
  const threads = await threadHealth(wt.path);
  if (threads.invalid.length > 0) signals.push(countLabel(threads.invalid.length, "invalid thread record"));
  if (threads.stale.length > 0) signals.push(countLabel(threads.stale.length, "thread record") + " naming a renamed thread by its old phrase");
  for (const line of await blockedOnYouLines(wt.path)) blockers.push({ project: wt.branch, line });
  for (const b of threads.userBlockers) blockers.push({ project: `${wt.branch}#${b.id}`, line: b.text });
  if (dirty > 0) counts.dirty++;
  if (!ab) counts.unpushed++;
  if (ab) {
    counts.ahead += ab.ahead;
    counts.behind += ab.behind;
  }
  const row = [
    displayPath(path.dirname(wt.path)),
    wt.branch,
    [`${dirty > 0 ? countLabel(dirty, "uncommitted change") : "clean"}, ${syncLabel(ab)}`, ...signals].join(", "),
    displayCommit(commit, wt.branch),
  ];
  return { row, blockers, counts };
}

// One short line: the first non-empty line of the error, with a git "fatal:"/"error:" prefix kept.
export function failureReason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const line = text.split(/\r\n|\r|\n/).map((l) => l.trim()).find((l) => l !== "") ?? "unknown error";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}
