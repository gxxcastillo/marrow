import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readmeConflicted } from "./conflicts";
import { shorten } from "./format";
import { git, lastCommit } from "./git";
import { hasThreadFiles } from "./thread-graph";
import { readLedgerEntry, stripLedger, upsertLedgerEntry } from "./version-ledger";

// Keeps the stamp itself scannable as one line; the parent's own commit still names
// the full subject for anyone who needs it.
const PARENT_SUBJECT_WIDTH = 72;

export async function blockedOnYouLines(agentsPath: string): Promise<string[]> {
  const plansPath = path.join(agentsPath, "plans");
  if (!existsSync(plansPath)) return [];
  const files = (await readdir(plansPath, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
  const lines: string[] = [];
  for (const file of files) {
    const content = await readFile(path.join(plansPath, file), "utf8");
    const line = content.split(/\r\n|\r|\n/).find((item) => item.startsWith("Blocked on you:"));
    if (line) lines.push(line);
  }
  return lines;
}

// A leading `<!-- marrow:template-version N -->` line marks marrow's own bundled
// template source; it is never written into a real project's file, only read by
// marrow's own tooling to know what version a template currently is.
const TEMPLATE_VERSION_RE = /^<!-- marrow:template-version (\d+(?:\.\d+)*) -->\r?\n/;

export async function renderTemplate(
  toolRoot: string,
  name: string,
  substitutions: Record<string, string>,
): Promise<string> {
  let content = await readFile(path.join(toolRoot, "templates", name), "utf8");
  content = content.replace(TEMPLATE_VERSION_RE, "");
  for (const [key, value] of Object.entries(substitutions)) content = content.replaceAll(`{{${key}}}`, value);
  return content;
}

// marrow's own bundled template failing to parse is a marrow bug, not a project
// problem — throwing here mirrors `agentsBlockStatus`'s same precedent.
export async function templateVersion(toolRoot: string, name: string): Promise<string> {
  const raw = await readFile(path.join(toolRoot, "templates", name), "utf8");
  const match = TEMPLATE_VERSION_RE.exec(raw);
  if (!match) throw new Error(`marrow's bundled template ${name} has no recognizable template-version tag`);
  return match[1];
}

// The persistence block is recognized by its heading plus the identifying sentence
// beneath it — never by heading text alone, since a user's own unrelated `## Persistence`
// section must not be treated as managed content. `LEGACY_PERSISTENCE_SECTION_RE` covers
// both older headings (`## Persistence` and `## Working memory via marrow`) so an
// already-attached project still carrying it is fully matched and replaced, not stranded,
// on its next `refresh`. These bound the search at the next heading (or true end-of-string);
// `persistenceSection` then finds where the block itself ends.
const CURRENT_PERSISTENCE_SECTION_RE = /^## Marrow\r?\n[\s\S]*?(?=\r?\n#{1,6}[ \t]|(?![\s\S]))/m;
const LEGACY_PERSISTENCE_SECTION_RE = /^## (?:Persistence|Working memory via marrow)\r?\n[\s\S]*?(?=\r?\n#{1,6}[ \t]|(?![\s\S]))/m;
const MARROW_PERSISTENCE_SENTENCE_RE = /^This directory is a git worktree of the private (?:`marrow` repo|marrow vault) \(branch: `[^`\r\n]+`\)\.\r?$/m;

// Every version of the block ends with its `marrow status` bullet, then the thread hint or the
// old closing fence where there is one. Text after that is the user's. `\s+` allows rewrapping.
const PERSISTENCE_END_RE =
  /^- `marrow status` shows (?:(?!^[-#])[\s\S])*?(?:`marrow\s+doctor`\s+checks\s+the\s+setup\.|marrow's\s+setup\s+and\s+safety\.)[ \t]*(?:\r?\n- Find the next ready thread with\s+`marrow\s+thread\s+list\s+--ready`\.[ \t]*)?(?:\r?\n<!-- \/marrow:persistence-block -->)?$/m;
// With that bullet edited or gone, the block's first list is taken as its end.
const FIRST_LIST_RE = /^- .*(?:\r?\n(?:- |[ \t]+\S).*)*/m;

interface Section { index: number; text: string }

function persistenceSection(existing: string): Section | null {
  for (const re of [CURRENT_PERSISTENCE_SECTION_RE, LEGACY_PERSISTENCE_SECTION_RE]) {
    const match = re.exec(existing);
    if (!match || !MARROW_PERSISTENCE_SENTENCE_RE.test(match[0])) continue;
    const end = PERSISTENCE_END_RE.exec(match[0]) ?? FIRST_LIST_RE.exec(match[0]);
    return { index: match.index, text: end ? match[0].slice(0, end.index + end[0].length) : match[0] };
  }
  return null;
}

function normalized(content: string): string {
  return content.replaceAll("\r\n", "\n").trim();
}

function replacePersistenceSection(existing: string, match: Section, block: string): string {
  const before = existing.slice(0, match.index).replace(/(?:\r?\n)+$/, "");
  const after = existing.slice(match.index + match.text.length).replace(/^(?:\r?\n)+/, "");
  return after.length > 0 ? `${before}\n\n${block}\n\n${after}${after.endsWith("\n") ? "" : "\n"}` : `${before}\n\n${block}\n`;
}

export function withoutPersistenceSection(existing: string): string | null {
  const match = persistenceSection(existing);
  if (!match) return null;
  const before = existing.slice(0, match.index).replace(/(?:\r?\n)+$/, "");
  const after = existing.slice(match.index + match.text.length).replace(/^(?:\r?\n)+/, "");
  if (before && after) return `${before}\n\n${after}`;
  if (before) return `${before}\n`;
  return after;
}

// `hasThreads` lets a caller that already listed threads/ skip a second listing.
async function renderPersistenceBlock(toolRoot: string, agentsPath: string, project: string, branch: string, hasThreads?: boolean): Promise<string> {
  const block = await renderTemplate(toolRoot, "persistence-block.md", { project, branch });
  if (!(hasThreads ?? await hasThreadFiles(agentsPath))) return block;
  return `${block.trimEnd()}\n- Find the next ready thread with \`marrow thread list --ready\`.\n`;
}

// `existing` with its recognized persistence block replaced and the ledger entry updated, or null
// when it holds no recognized block.
function replacedReadme(existing: string, rawBlock: string, blockVersion: string): string | null {
  const match = persistenceSection(existing);
  if (!match) return null;
  const replaced = replacePersistenceSection(existing, match, normalized(rawBlock));
  return upsertLedgerEntry(replaced, "persistence-block", blockVersion);
}

// The README change a first thread makes. Only an exact copy of the current block without the hint
// is replaced. Lines added under the block are not part of it, and stay.
// It never seeds or appends a block: null leaves the file alone.
export async function firstThreadReadme(toolRoot: string, agentsPath: string, existing: string, project: string, branch: string): Promise<string | null> {
  const match = persistenceSection(existing);
  const unedited = await renderPersistenceBlock(toolRoot, agentsPath, project, branch, false);
  if (!match || normalized(match.text) !== normalized(unedited)) return null;
  const rawBlock = await renderPersistenceBlock(toolRoot, agentsPath, project, branch, true);
  return replacedReadme(existing, rawBlock, await templateVersion(toolRoot, "persistence-block.md"));
}

// Leaves a conflicted README as it is. Callers say so.
export async function writeReadme(toolRoot: string, agentsPath: string, project: string, branch: string): Promise<void> {
  if (await readmeConflicted(agentsPath)) return;
  const substitutions = { project, branch };
  const rawBlock = await renderPersistenceBlock(toolRoot, agentsPath, project, branch);
  const readmePath = path.join(agentsPath, "README.md");
  const blockVersion = await templateVersion(toolRoot, "persistence-block.md");

  const existing = existsSync(readmePath) ? await readFile(readmePath, "utf8") : "";
  const replaced = replacedReadme(existing, rawBlock, blockVersion);
  if (replaced !== null) {
    await writeFile(readmePath, replaced);
    return;
  }

  // Nothing but a ledger stub (or no file at all) — e.g. `recordAgentsNoteVersion`
  // may already have created the file with just its `agents-note` frontmatter entry
  // before this runs. `stripLedger` strips the ledger block and, when that's all the
  // frontmatter held, returns whatever followed it — empty here — so this is the
  // right signal for "needs the routing-guide seed," not `!existsSync`, which would
  // wrongly skip seeding once that stub file exists.
  if (stripLedger(existing).trim().length === 0) {
    const seedText = await renderTemplate(toolRoot, "readme-seed.md", substitutions);
    const withSeed = existing.length > 0 ? `${existing}${existing.endsWith("\n") ? "" : "\n"}${seedText}` : seedText;
    const seeded = `${withSeed}\n${rawBlock}`;
    await writeFile(readmePath, upsertLedgerEntry(seeded, "persistence-block", blockVersion));
    return;
  }

  const sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  const appended = `${existing}${sep}${rawBlock}`;
  await writeFile(readmePath, upsertLedgerEntry(appended, "persistence-block", blockVersion));
}

export type PersistenceBlockStatus =
  | { kind: "current" }
  | { kind: "stale"; currentVersion: string; installedVersion: string | undefined }
  | { kind: "missing" };

// Mirrors `agentsBlockStatus`'s exact-content comparison: current means the freshly
// rendered block text appears verbatim in the README, regardless of what the ledger
// claims. A recognized section that doesn't match exactly is stale; no README, or one
// with no recognizable section at all, is missing.
export async function persistenceBlockStatus(
  toolRoot: string,
  agentsPath: string,
  project: string,
  branch: string,
  hasThreads?: boolean,
): Promise<PersistenceBlockStatus> {
  const currentVersion = await templateVersion(toolRoot, "persistence-block.md");
  const readmePath = path.join(agentsPath, "README.md");
  if (!existsSync(readmePath)) return { kind: "missing" };

  const existing = await readFile(readmePath, "utf8");
  const currentBlock = normalized(await renderPersistenceBlock(toolRoot, agentsPath, project, branch, hasThreads));
  const match = persistenceSection(existing);
  if (!match) return { kind: "missing" };
  // Exact match against the extracted section, not a substring search over the whole
  // file — see the identical fix and rationale in `agentsBlockStatus`.
  if (normalized(match.text) === currentBlock) return { kind: "current" };
  return { kind: "stale", currentVersion, installedVersion: readLedgerEntry(existing, "persistence-block") };
}

export function hasCurrentState(agentsPath: string): boolean {
  return existsSync(path.join(agentsPath, "current-state.md"));
}

export async function ensureCurrentState(toolRoot: string, agentsPath: string, project: string): Promise<boolean> {
  if (hasCurrentState(agentsPath)) return false;
  const statePath = path.join(agentsPath, "current-state.md");
  const parent = path.dirname(agentsPath);
  const head = await git(["rev-parse", "--short", "HEAD"], parent);
  const parentRevision = head.code === 0 ? head.stdout : "no-HEAD";
  // No commit to summarize when the parent has no HEAD yet — say so explicitly rather
  // than leaving the template's unconditional " + {{commitSummary}}" trailing on nothing.
  const commit = head.code === 0 ? await lastCommit(parent) : null;
  const commitSummary = commit ? shorten(commit.subject, PARENT_SUBJECT_WIDTH) : "no commits yet";
  const date = new Date().toISOString().slice(0, 10);
  const content = await renderTemplate(toolRoot, "current-state.md", { project, date, parentRevision, commitSummary });
  await writeFile(statePath, content);
  return true;
}

export async function writeMemoryFiles(
  toolRoot: string,
  agentsPath: string,
  project: string,
  branch: string,
): Promise<void> {
  await writeReadme(toolRoot, agentsPath, project, branch);
  await ensureCurrentState(toolRoot, agentsPath, project);
}
