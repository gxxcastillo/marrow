import path from "node:path";
import { needsClaudeRedirect } from "./claude-redirect";
import { conflictedFiles } from "./conflicts";
import { gitIsolated, type ProjectWorktree } from "./git";
import { countLabel, displayPath } from "./format";
import { hasWorkTree } from "./parent-status";
import { misplacedPlanFiles, unrecognizedRootFiles } from "./layout";
import { readCurrentState } from "./current-state";
import { persistenceBlockStatus } from "./memory-files";
import { PARENT_INSTRUCTION_FILENAMES, agentsBlockStatus, duplicateNoteWarning, updateLabel } from "./project";
import { failureReason } from "./status-collect";
import { threadHealth } from "./thread-graph";

type Reporter = (msg: string) => void;

// Independent per-project health checks in one pass over presentWorktrees:
// gitignore state, the marrow .agents note, the working-memory persistence block,
// the Claude Code redirect, plan-file placement, unrecognized root files,
// current-state.md, thread records and conflicted files. None depends on another, so they
// share a single traversal. Extracted out of `doctor.ts` to keep that file under the ~250-line budget
// (`AGENTS.md` → Build discipline).
export async function checkProjectWorktrees(
  toolRoot: string,
  presentWorktrees: ProjectWorktree[],
  ok: Reporter,
  warn: Reporter,
  fail: Reporter,
): Promise<void> {
  let ignoredParents = 0;
  let currentAgentsBlocks = 0;
  let currentPersistenceBlocks = 0;
  let claudeRedirectsPresent = 0;
  let wellPlacedPlans = 0;
  let recognizedRootFiles = 0;
  let wellformedCurrentStates = 0;
  let healthyThreads = 0;
  let unconflicted = 0;
  for (const wt of presentWorktrees) {
    const projectDir = path.dirname(wt.path);

    // `attach` supports creating a fresh worktree in a plain directory; a parent
    // with no work tree (no git repo, or a bare container) has nothing to ignore .agents into.
    const inRepo = await gitIsolated(["rev-parse", "--is-inside-work-tree"], projectDir);
    if (!hasWorkTree(inRepo)) {
      ignoredParents++;
    } else {
      const ignored = await gitIsolated(["check-ignore", "-q", "--", ".agents"], projectDir);
      if (ignored.code === 0) ignoredParents++;
      else fail(`${wt.branch}: parent repo (${projectDir}) does not ignore .agents`);
    }

    // `attach` plants this note on every attach and re-verifies it on every re-run, but
    // nothing catches drift (a manual edit, a merge) between runs short of re-running
    // `attach`. WARN, not FAIL — a missing or stale note doesn't break marrow, it just
    // leaves agents in that project without the pointer.
    const status = await agentsBlockStatus(toolRoot, projectDir, wt.path, path.basename(projectDir));
    for (const dup of status.duplicates) warn(`${wt.branch}: ${duplicateNoteWarning(dup)}`);
    if (status.kind === "current") {
      if (status.duplicates.length === 0) currentAgentsBlocks++;
    } else if (status.kind === "missing") {
      warn(`${wt.branch}: no marrow .agents note in ${PARENT_INSTRUCTION_FILENAMES.join(" or ")}; run \`marrow refresh ${displayPath(projectDir)}\` to add it`);
    } else {
      const versions = status.files.map((f) => `${path.basename(f.path)} ${updateLabel(f.fromVersion, status.currentVersion)}`).join(", ");
      warn(`${wt.branch}: stale marrow .agents note (${versions}); run \`marrow refresh ${displayPath(projectDir)}\` to update it`);
    }

    // One listing of threads/ feeds both the persistence preview below and the thread checks at the end.
    // A listing error must surface where it always did: persistenceBlockStatus falls back to its own
    // probe, and the error is rethrown at the thread checks below.
    let threads: Awaited<ReturnType<typeof threadHealth>> | undefined;
    let threadsError: unknown;
    try {
      threads = await threadHealth(wt.path);
    } catch (err) {
      threadsError = err;
    }
    // The working-memory persistence block gets the same staleness detection and
    // `refresh` remediation as the note above — tracking a version in the ledger only
    // means something once something reads and acts on it.
    const blockStatus = await persistenceBlockStatus(toolRoot, wt.path, path.basename(projectDir), wt.branch, threads?.hasRecordFiles);
    if (blockStatus.kind === "current") {
      currentPersistenceBlocks++;
    } else if (blockStatus.kind === "missing") {
      warn(`${wt.branch}: no marrow working-memory block in .agents/README.md; run \`marrow refresh ${displayPath(projectDir)}\` to add it`);
    } else {
      warn(`${wt.branch}: stale marrow working-memory block; run \`marrow refresh ${displayPath(projectDir)}\` to update it`);
    }

    // Claude Code only auto-loads CLAUDE.md, never AGENTS.md directly — a project
    // carrying the note in AGENTS.md alone silently strands Claude Code agents.
    if (needsClaudeRedirect(projectDir)) {
      warn(`${wt.branch}: AGENTS.md has no CLAUDE.md redirect; Claude Code will not auto-load it; run \`marrow refresh ${displayPath(projectDir)}\` to add one`);
    } else {
      claudeRedirectsPresent++;
    }

    // `status`'s blocked-on-you scan reads only a direct `plans/*.md` child; a
    // root-level `*-plan.md` file is structurally invisible to it regardless of
    // content. WARN, not FAIL — it degrades one status signal, nothing more.
    const misplaced = await misplacedPlanFiles(wt.path);
    if (misplaced.length > 0) {
      warn(`${wt.branch}: ${countLabel(misplaced.length, "plan file")} at .agents root, not plans/; move them into plans/`);
    } else {
      wellPlacedPlans++;
    }

    // `../CONVENTION.md` → Files recognizes exactly four root filenames; anything else
    // sitting as a `.md` file at the root (other than a root `*-plan.md`, which gets its
    // own WARN above) has no defined home and is invisible to `status` and `doctor` alike
    // regardless of content. WARN, not FAIL — marrow can't say from a name alone where a
    // file belongs, only that it doesn't belong at the root.
    const unrecognized = await unrecognizedRootFiles(wt.path);
    if (unrecognized.length > 0) {
      warn(
        `${wt.branch}: ${countLabel(unrecognized.length, "unrecognized file")} at .agents root (${unrecognized.join(", ")}); recast into plans/, research/, or analysis/, canonize it, or delete it`,
      );
    } else {
      recognizedRootFiles++;
    }

    const currentState = await readCurrentState(wt.path);
    if (!currentState) {
      warn(
        `${wt.branch}: missing required .agents/current-state.md; create it with an honest As of stamp, then run \`marrow sync ${wt.branch}\``,
      );
    } else if (!currentState.stamp) {
      warn(
        `${wt.branch}: malformed As of stamp in .agents/current-state.md; use ` +
          `As of YYYY-MM-DD (@<short-sha> + <parent commit subject>) or @no-HEAD, then run \`marrow sync ${wt.branch}\``,
      );
    } else {
      wellformedCurrentStates++;
    }

    // FAIL: a conflicted file is corrupt memory. A check that cannot tell fails too.
    try {
      const conflicted = await conflictedFiles(wt.path);
      if (conflicted.length === 0) unconflicted++;
      else {
        fail(`${wt.branch}: ${countLabel(conflicted.length, "conflicted file")} in .agents (${conflicted.join(", ")}); \`marrow sync ${wt.branch}\` refuses the project and prints the next step`);
      }
    } catch (err) {
      fail(`${wt.branch}: could not check .agents for conflicted files (${failureReason(err)})`);
    }

    // Threads are optional: a project with no threads/ directory passes. Only record
    // structure, references to renamed threads, and leftover reserved temp files are checked (`cli.md` → `thread`).
    if (!threads) throw threadsError;
    const found = [
      threads.invalid.length > 0 ? `${countLabel(threads.invalid.length, "invalid thread record")} (${threads.invalid.join(", ")})` : "",
      threads.temps.length > 0 ? `${countLabel(threads.temps.length, "leftover temp file")} (${threads.temps.join(", ")})` : "",
    ].filter(Boolean);
    if (found.length > 0) warn(`${wt.branch}: threads/ has ${found.join(" and ")}; edit or delete them by hand`);
    if (threads.stale.length > 0) {
      warn(`${wt.branch}: threads/ has ${countLabel(threads.stale.length, "record")} naming a renamed thread by its old phrase (${threads.stale.join(", ")}); run \`marrow thread tidy\``);
    }
    if (found.length === 0 && threads.stale.length === 0) healthyThreads++;
    // Valid records, so not counted against the line above; only the prefix shortcut is lost.
    for (const shared of threads.sharedPrefixes) {
      warn(`${wt.branch}: threads ${shared.ids.join(", ")} share the prefix ${shared.prefix}; refer to them by full id`);
    }
  }
  if (ignoredParents === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`.agents ignored for ${countLabel(presentWorktrees.length, "project parent")}`);
  }
  if (currentAgentsBlocks === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`marrow .agents note current for ${countLabel(presentWorktrees.length, "project parent")}`);
  }
  if (currentPersistenceBlocks === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`working-memory block current for ${countLabel(presentWorktrees.length, "project worktree")}`);
  }
  if (claudeRedirectsPresent === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`CLAUDE.md redirect present for ${countLabel(presentWorktrees.length, "project parent")}`);
  }
  if (wellPlacedPlans === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`no misplaced plan files for ${countLabel(presentWorktrees.length, "project worktree")}`);
  }
  if (recognizedRootFiles === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`no unrecognized root files for ${countLabel(presentWorktrees.length, "project worktree")}`);
  }
  if (wellformedCurrentStates === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`current-state.md stamps well formed for ${countLabel(presentWorktrees.length, "project worktree")}`);
  }
  if (healthyThreads === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`thread records valid for ${countLabel(presentWorktrees.length, "project worktree")}`);
  }
  if (unconflicted === presentWorktrees.length && presentWorktrees.length > 0) {
    ok(`no conflicted files for ${countLabel(presentWorktrees.length, "project worktree")}`);
  }
}
