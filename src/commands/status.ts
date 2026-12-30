import path from "node:path";
import { detachedMessage, detachedWorktrees, withBranch } from "../detached";
import { listProjectWorktrees, vaultDir } from "../git";
import { clearProgress, countLabel, displayPath, shorten, showProgress } from "../format";
import { unattachedBranches } from "../vault";
import { parentChanges, parentStatusLines, type ParentChanges } from "../parent-status";
import { addCounts, collectProject, emptyCounts, failureReason, REASON_WIDTH, type Blocker } from "../status-collect";

const PROGRESS_LINE = "checking project status...";
// A floor, not a target: below this, LAST COMMIT (the most diagnostic column —
// what actually happened) degenerates into a bare truncated date with zero of the
// actual subject, in exactly the cases (long paths/keys, many pending commits)
// where a reader most needs to skim it. Taking the row past the target width is
// an acceptable trade for that.
const MIN_LAST_COMMIT_WIDTH = 24;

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

export async function statusCommand(marrowHome: string): Promise<number> {
  const progressShown = showProgress(PROGRESS_LINE);
  const vault = vaultDir(marrowHome);
  const worktrees = await listProjectWorktrees(vault);
  const detached = await detachedWorktrees(vault);
  // The table covers attached worktrees only. Naming what it leaves out keeps
  // a partially attached machine from reading as an empty or complete vault.
  const unattached = await unattachedBranches(vault, [...worktrees, ...withBranch(detached)]);
  const unattachedNote = unattached.length === 0
    ? ""
    : `${countLabel(unattached.length, "project branch", "project branches")} not attached on this machine ` +
      "(normal — each machine can attach a different subset)";

  if (worktrees.length === 0 && detached.length === 0) {
    clearProgress(progressShown, PROGRESS_LINE);
    console.log("No projects attached on this machine. Run `marrow attach <project-path>` to get started.");
    if (unattachedNote) printBranchList(`The vault has ${unattachedNote}`, unattached);
    return 0;
  }

  const totals = emptyCounts();
  const rows: string[][] = [];
  const missingBranches: string[] = [];
  const unavailable: Array<{ branch: string; reason: string }> = [];
  const blockers: Blocker[] = [];
  const parents: Array<{ project: string; changes: ParentChanges }> = [];
  for (const wt of worktrees) {
    const parent = await parentChanges(path.dirname(wt.path));
    parents.push({ project: wt.branch, changes: parent });
    if (wt.missing) {
      missingBranches.push(wt.branch);
      rows.push([displayPath(path.dirname(wt.path)), wt.branch, "missing", "-"]);
      continue;
    }
    try {
      const collected = await collectProject(wt, parent);
      rows.push(collected.row);
      blockers.push(...collected.blockers);
      addCounts(totals, collected.counts);
    } catch (err) {
      const reason = failureReason(err);
      unavailable.push({ branch: wt.branch, reason });
      rows.push([displayPath(path.dirname(wt.path)), wt.branch, `unavailable (${shorten(reason, REASON_WIDTH)})`, "-"]);
    }
  }
  for (const wt of detached) {
    rows.push([displayPath(path.dirname(wt.path)), wt.branch ?? "-", "no branch checked out", "-"]);
  }

  clearProgress(progressShown, PROGRESS_LINE);
  // An unavailable project has no measured changes or sync state, and one with no
  // branch checked out is skipped, so the whole-report "all clean" and "all synced" claims are withheld. A conflicted or
  // unchecked project withholds "all clean" too.
  const changeSummary = [
    missingBranches.length > 0 ? `${missingBranches.length} missing` : "",
    unavailable.length > 0 ? `${unavailable.length} unavailable (blockers not counted)` : "",
    detached.length > 0 ? `${detached.length} with no branch checked out` : "",
    totals.conflicted > 0 ? `${totals.conflicted} with conflicted files` : "",
    totals.unchecked > 0 ? `${totals.unchecked} with conflict check failed` : "",
    totals.dirty > 0 ? `${totals.dirty} with uncommitted changes` : "",
  ].filter(Boolean);
  const changes = changeSummary.join(", ") || "all clean";
  const sync = [
    totals.unpushed > 0 ? `${totals.unpushed} not pushed` : "",
    totals.ahead > 0 ? `${countLabel(totals.ahead, "commit")} to push` : "",
    totals.behind > 0 ? `${countLabel(totals.behind, "commit")} to pull` : "",
  ].filter(Boolean);
  const syncText = sync.join(", ") || (unavailable.length + detached.length > 0 ? "" : "all synced");
  const memory = [
    totals.stale > 0 ? countLabel(totals.stale, "stale project") : "",
    totals.unstamped > 0 ? `${totals.unstamped} with freshness unknown` : "",
    totals.oversized > 0 ? countLabel(totals.oversized, "oversized current-state.md", "oversized current-state.md files") : "",
    totals.heavy > 0 ? `${totals.heavy} with heavy memory` : "",
    totals.ignored > 0 ? `${totals.ignored} with large ignored files` : "",
    totals.unmeasured > 0 ? `${totals.unmeasured} with size unavailable` : "",
    blockers.length > 0 ? `${blockers.length} blocked on you` : "",
  ].filter(Boolean);
  const summaryParts = [changes, syncText, ...memory].filter(Boolean);
  console.log(`${countLabel(worktrees.length + detached.length, "project")}: ${summaryParts.join(", ")}`);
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
  if (detached.length > 0) {
    console.log("");
    console.log("No branch checked out:");
    for (const wt of detached) console.log(`  ${wt.name}: ${detachedMessage(wt)}`);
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
