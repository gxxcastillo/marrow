import path from "node:path";
import { aheadBehind, dirtyCount, lastCommit, listProjectWorktrees, vaultDir } from "../git";
import { clearProgress, countLabel, displayPath, shorten, showProgress } from "../format";
import { memoryWeight, WEIGHT_THRESHOLD_BYTES } from "../memory-weight";
import { currentStateOverages, parentFreshness, readCurrentState } from "../current-state";
import { blockedOnYouLines } from "../memory-files";
import { unattachedBranches } from "../vault";
import { parentChanges, parentStatusLines, type ParentChanges } from "../parent-status";
import { threadHealth } from "../thread-graph";

const PROGRESS_LINE = "checking project status...";
// A floor, not a target: below this, LAST COMMIT (the most diagnostic column —
// what actually happened) degenerates into a bare truncated date with zero of the
// actual subject, in exactly the cases (long paths/keys, many pending commits)
// where a reader most needs to skim it. Taking the row past the target width is
// an acceptable trade for that.
const MIN_LAST_COMMIT_WIDTH = 24;

function syncLabel(aheadBehind: { ahead: number; behind: number } | null): string {
  if (!aheadBehind) return "not pushed";
  if (aheadBehind.ahead === 0 && aheadBehind.behind === 0) return "synced";

  const pending: string[] = [];
  if (aheadBehind.ahead > 0) pending.push(`${countLabel(aheadBehind.ahead, "commit")} to push`);
  if (aheadBehind.behind > 0) pending.push(`${countLabel(aheadBehind.behind, "commit")} to pull`);
  return pending.join(", ");
}

function shortenProject(value: string, width: number): string {
  if (value.length <= width) return value;
  if (width <= 3) return ".".repeat(width);
  return `...${value.slice(value.length - width + 3)}`;
}

// No upper cap on terminal width: PROJECT and LAST COMMIT are still clamped to
// their own natural content width below, so a wide terminal doesn't pad columns
// wider than needed — it just stops truncating them prematurely.
function tableTargetWidth(): number {
  return Math.max(50, process.stdout.columns ?? 100);
}

function printBranchList(header: string, branches: string[]): void {
  console.log(`${header}:`);
  for (const branch of branches) console.log(`  ${branch}`);
}

function printRows(rows: string[][]): void {
  const headers = ["PROJECT", "KEY", "STATUS", "LAST COMMIT"];
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index].length)));
  const target = tableTargetWidth();
  const projectMax = Math.max(headers[0].length, Math.min(widths[0], Math.floor(target * 0.32)));
  const fixedWidth = projectMax + widths[1] + widths[2] + 2 * (headers.length - 1);
  widths[0] = projectMax;
  widths[3] = Math.min(widths[3], Math.max(MIN_LAST_COMMIT_WIDTH, target - fixedWidth));
  const format = (row: string[]) =>
    row.map((cell, index) => (index === 0 ? shortenProject(cell, widths[index]) : shorten(cell, widths[index])).padEnd(widths[index])).join("  ").trimEnd();

  console.log(format(headers));
  console.log(format(widths.map((width) => "-".repeat(width))));
  for (const row of rows) console.log(format(row));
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

export async function statusCommand(marrowHome: string): Promise<number> {
  const progressShown = showProgress(PROGRESS_LINE);
  const vault = vaultDir(marrowHome);
  const worktrees = await listProjectWorktrees(vault);
  // The table covers attached worktrees only. Naming what it leaves out keeps
  // a partially attached machine from reading as an empty or complete vault.
  const unattached = await unattachedBranches(vault, worktrees);
  const unattachedNote = unattached.length === 0
    ? ""
    : `${countLabel(unattached.length, "project branch", "project branches")} not attached on this machine ` +
      "(normal — each machine can attach a different subset)";

  if (worktrees.length === 0) {
    clearProgress(progressShown, PROGRESS_LINE);
    console.log("No projects attached on this machine. Run `marrow attach <project-path>` to get started.");
    if (unattachedNote) printBranchList(`The vault has ${unattachedNote}`, unattached);
    return 0;
  }

  let dirtyTotal = 0;
  let unpushedTotal = 0;
  let aheadTotal = 0;
  let behindTotal = 0;
  let staleTotal = 0;
  let unstampedTotal = 0;
  let oversizedTotal = 0;
  let heavyTotal = 0;
  let ignoredTotal = 0;
  let unmeasuredTotal = 0;
  const rows: string[][] = [];
  const missingBranches: string[] = [];
  const blockers: Array<{ project: string; line: string }> = [];
  const parents: Array<{ project: string; changes: ParentChanges }> = [];
  for (const wt of worktrees) {
    parents.push({ project: wt.branch, changes: await parentChanges(path.dirname(wt.path)) });
    if (wt.missing) {
      missingBranches.push(wt.branch);
      rows.push([displayPath(path.dirname(wt.path)), wt.branch, "missing", "-"]);
      continue;
    }
    const dirty = await dirtyCount(wt.path);
    const ab = await aheadBehind(wt.path, wt.branch);
    const commit = await lastCommit(wt.path);
    const state = await readCurrentState(wt.path);
    const signals: string[] = [];
    if (state?.stamp) {
      const freshness = await parentFreshness(path.dirname(wt.path), state.stamp);
      if (freshness.kind === "stale") {
        staleTotal++;
        signals.push(staleLabel(freshness.commitsPast));
      }
    }
    if (state && !state.stamp) {
      unstampedTotal++;
      signals.push("freshness unknown (missing or malformed As of stamp)");
    }
    const overages = state ? currentStateOverages(state) : [];
    if (overages.length > 0) {
      oversizedTotal++;
      signals.push(`large current-state.md (${overages.map(({ size }) => size).join(", ")})`);
    }
    const weight = await memoryWeight(wt.path);
    if (!weight) {
      unmeasuredTotal++;
      signals.push("size unavailable");
    }
    if (weight && weight.memory > WEIGHT_THRESHOLD_BYTES) {
      heavyTotal++;
      signals.push(`heavy memory (${formatWeight(weight.memory)})`);
    }
    if (weight && weight.ignored > WEIGHT_THRESHOLD_BYTES) {
      ignoredTotal++;
      signals.push(`large ignored files (${formatWeight(weight.ignored)})`);
    }
    const threads = await threadHealth(wt.path);
    if (threads.invalid.length > 0) signals.push(countLabel(threads.invalid.length, "invalid thread record"));
    if (threads.stale.length > 0) signals.push(countLabel(threads.stale.length, "thread record") + " naming a renamed thread by its old phrase");
    for (const line of await blockedOnYouLines(wt.path)) blockers.push({ project: wt.branch, line });
    for (const b of threads.userBlockers) blockers.push({ project: `${wt.branch}#${b.id}`, line: b.text });
    if (dirty > 0) dirtyTotal++;
    if (!ab) unpushedTotal++;
    if (ab) {
      aheadTotal += ab.ahead;
      behindTotal += ab.behind;
    }

    rows.push([
      displayPath(path.dirname(wt.path)),
      wt.branch,
      [`${dirty > 0 ? countLabel(dirty, "uncommitted change") : "clean"}, ${syncLabel(ab)}`, ...signals].join(", "),
      displayCommit(commit, wt.branch),
    ]);
  }

  clearProgress(progressShown, PROGRESS_LINE);
  const changeSummary = [
    missingBranches.length > 0 ? `${missingBranches.length} missing` : "",
    dirtyTotal > 0 ? `${dirtyTotal} with uncommitted changes` : "",
  ].filter(Boolean);
  const changes = changeSummary.join(", ") || "all clean";
  const sync = [
    unpushedTotal > 0 ? `${unpushedTotal} not pushed` : "",
    aheadTotal > 0 ? `${countLabel(aheadTotal, "commit")} to push` : "",
    behindTotal > 0 ? `${countLabel(behindTotal, "commit")} to pull` : "",
  ].filter(Boolean);
  const memory = [
    staleTotal > 0 ? countLabel(staleTotal, "stale project") : "",
    unstampedTotal > 0 ? `${unstampedTotal} with freshness unknown` : "",
    oversizedTotal > 0 ? countLabel(oversizedTotal, "oversized current-state.md", "oversized current-state.md files") : "",
    heavyTotal > 0 ? `${heavyTotal} with heavy memory` : "",
    ignoredTotal > 0 ? `${ignoredTotal} with large ignored files` : "",
    unmeasuredTotal > 0 ? `${unmeasuredTotal} with size unavailable` : "",
    blockers.length > 0 ? `${blockers.length} blocked on you` : "",
  ].filter(Boolean);
  const memorySummary = memory.length > 0 ? `, ${memory.join(", ")}` : "";
  console.log(`${countLabel(worktrees.length, "project")}: ${changes}, ${sync.join(", ") || "all synced"}${memorySummary}`);
  console.log("");
  printRows(rows);
  const parentLines = parentStatusLines(parents);
  if (parentLines.length > 0) {
    console.log("");
    console.log("Parent worktrees:");
    for (const line of parentLines) console.log(line);
  }
  if (blockers.length > 0) {
    console.log("");
    console.log("Blocked on you:");
    for (const blocker of blockers) console.log(`  ${blocker.project}: ${blocker.line}`);
  }
  if (unattachedNote) {
    console.log("");
    printBranchList(unattachedNote, unattached);
  }
  if (missingBranches.length > 0) {
    console.log("");
    const subject = missingBranches.length === 1 ? "its worktree directory" : "their worktree directories";
    // Singular case interpolates the real branch name into a copy-pasteable command
    // (mirrors `doctor`'s per-branch line); plural keeps one generic command plus
    // the name list, since `detach` only takes one project per invocation.
    const remediation = missingBranches.length === 1
      ? `run \`marrow detach ${missingBranches[0]}\` to clear the registration`
      : `run \`marrow detach <project>\` to clear the registration: ${missingBranches.join(", ")}`;
    console.log(`${countLabel(missingBranches.length, "project")} missing ${subject}; ${remediation}`);
  }
  return 0;
}
