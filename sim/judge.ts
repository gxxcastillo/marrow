// Pure judgments of what `doctor`, `status` and `thread list --ready` print, for the daily
// invariant checks. Nothing here spawns anything.

// The two warnings every run in the sim world prints: gh is unreachable and bin/marrow is not on PATH.
export const ENV_WARNINGS = ["WARN  gh not available; skipped origin visibility check", "WARN  bin/marrow is not on PATH"];

// The one warning `doctor` owes each id prefix that two or more of `ids` share. Closed threads
// count: their ids still make the prefix ambiguous.
export function prefixWarns(project: string, ids: string[]): string[] {
  const groups = Map.groupBy([...ids].sort(), (id) => id.slice(0, 5));
  return [...groups].filter(([, shared]) => shared.length > 1)
    .map(([prefix, shared]) => `WARN  ${project}: threads ${shared.join(", ")} share the prefix ${prefix}; refer to them by full id`);
}

// A prefix warning of a project in `stale` with each id cut to its prefix: this machine may still
// know a thread by the name it had before a rename on the other machine.
const loosen = (line: string, stale: ReadonlySet<string>): string =>
  line.replace(/^(WARN  (.+?): threads )(.+)( share the prefix .*)$/, (all, head: string, project: string, ids: string, tail: string) =>
    (stale.has(project) ? `${head}${ids.split(", ").map((id) => id.slice(0, 5)).join(", ")}${tail}` : all));

// Lines that break "doctor reports only what it should on this fleet": any warning or failure but
// the environment's two (each at most once) and `expected`, and every expected warning it did not
// print. For a project in `stale`, ids in prefix warnings are compared by prefix and number only.
export function judgeDoctor(r: { code: number; stdout: string; stderr: string }, expected: string[], stale: ReadonlySet<string> = new Set()): string[] {
  const issues: string[] = [];
  const lines = r.stdout.split("\n");
  const owed = [...expected];
  const environment = [...ENV_WARNINGS];
  for (const l of lines.filter((x) => /^(WARN|FAIL)\b/.test(x))) {
    const at = owed.findIndex((o) => loosen(o, stale) === loosen(l, stale));
    if (at >= 0) { owed.splice(at, 1); continue; } // printed once per prefix
    const env = environment.indexOf(l);
    if (env >= 0) environment.splice(env, 1);
    else issues.push(l);
  }
  issues.push(...owed.map((l) => `missing expected line: ${l}`));
  if (r.stderr.trim() !== "") issues.push(`stderr: ${r.stderr.trim().split("\n")[0]}`);
  if (!lines.some((l) => /^doctor: (OK|FAIL)/.test(l))) issues.push("no `doctor:` summary line");
  if (r.code !== 0 && !lines.some((l) => l.startsWith("FAIL"))) issues.push(`exit ${r.code} without a FAIL line`);
  return issues;
}

export interface StatusRow { key: string; status: string }
export interface StatusView { summary: string; rows: StatusRow[] }

// The summary line and the table rows of `marrow status`.
export function parseStatus(stdout: string): StatusView | undefined {
  const lines = stdout.split("\n");
  const head = /^\d+ projects?: (.*)$/.exec(lines[0] ?? "");
  const dash = lines.findIndex((l) => /^-{3,}\s/.test(l));
  if (!head || dash < 0) return undefined;
  const rows: StatusRow[] = [];
  for (const l of lines.slice(dash + 1)) {
    if (l.trim() === "") break;
    const cells = l.trim().split(/\s{2,}/);
    if (cells.length >= 3) rows.push({ key: cells[1], status: cells[2] });
  }
  return { summary: head[1], rows };
}

const sumOf = (rows: StatusRow[], word: string): number =>
  rows.reduce((n, r) => n + Number(new RegExp(`(\\d+) commits? to ${word}`).exec(r.status)?.[1] ?? 0), 0);
const summaryNumber = (summary: string, pattern: RegExp): number => Number(pattern.exec(summary)?.[1] ?? 0);

// Problems in one status report: an unavailable or missing project, or a summary claim ("all
// clean", "all synced", the counts) that the rows do not back.
export function statusIssues(v: StatusView): string[] {
  const issues: string[] = [];
  for (const r of v.rows) if (/^(unavailable|missing)\b/.test(r.status)) issues.push(`${r.key}: ${r.status}`);
  if (/\b(unavailable|missing)\b/.test(v.summary)) issues.push(`summary: ${v.summary}`);
  const measured = v.rows.filter((r) => !/^(unavailable|missing)\b/.test(r.status));
  const dirty = measured.filter((r) => !r.status.startsWith("clean")).length;
  const claimsClean = /\ball clean\b/.test(v.summary);
  const claimedDirty = summaryNumber(v.summary, /(\d+) with uncommitted changes/);
  if (claimsClean && dirty > 0) issues.push(`summary says all clean; ${dirty} row(s) are not`);
  if (!claimsClean && claimedDirty !== dirty) issues.push(`summary counts ${claimedDirty} with uncommitted changes; rows show ${dirty}`);
  for (const word of ["push", "pull"]) {
    const rowsSum = sumOf(measured, word);
    const said = summaryNumber(v.summary, new RegExp(`(\\d+) commits? to ${word}`));
    if (rowsSum !== said) issues.push(`summary counts ${said} commits to ${word}; rows sum to ${rowsSum}`);
  }
  const pending = sumOf(measured, "push") + sumOf(measured, "pull");
  if (/\ball synced\b/.test(v.summary) && pending > 0) issues.push(`summary says all synced; rows show ${pending} commits pending`);
  if (!/\ball synced\b/.test(v.summary) && pending === 0 && !/unavailable|missing/.test(v.summary)) issues.push("summary withholds all synced though no row has commits pending");
  return issues;
}

// Ids in a `thread list --json` array, or why it cannot be read.
export function listedIds(r: { code: number; stdout: string; stderr: string }): string[] | string {
  if (r.code !== 0) return `exit ${r.code}: ${(r.stderr || r.stdout).trim().split("\n")[0]}`;
  try {
    const rows = JSON.parse(r.stdout);
    if (!Array.isArray(rows) || rows.some((x) => typeof x?.id !== "string")) return "not a list of threads";
    return rows.map((x: { id: string }) => x.id).sort();
  } catch { return "not JSON"; }
}

export const diffIds = (expected: string[], listed: string[]): { missing: string[]; extra: string[] } => ({
  missing: expected.filter((x) => !listed.includes(x)),
  extra: listed.filter((x) => !expected.includes(x)),
});
