// What a machine's `thread list --all --json` shows, judged against the model.
export interface ViewMismatch { day: number; machine: string; project: string; expected: number; listed: number }
export interface ViewFailure { day: number; machine: string; project: string; kind: "exit" | "parse" | "no-rows"; detail: string; expected: number }

const first = (r: { stdout: string; stderr: string }): string => (r.stderr || r.stdout).trim().split("\n").slice(0, 3).join(" | ").slice(0, 200);

// The number of threads listed, or why the listing cannot be compared with the model.
export function judgeView(r: { code: number; stdout: string; stderr: string }, expected: number): { listed: number } | { kind: ViewFailure["kind"]; detail: string } {
  if (r.code !== 0) return { kind: "exit", detail: `exit ${r.code}: ${first(r)}` };
  let rows: unknown;
  try { rows = JSON.parse(r.stdout); } catch { return { kind: "parse", detail: `not JSON: ${first(r)}` }; }
  if (!Array.isArray(rows) || rows.some((x) => typeof x?.id !== "string")) return { kind: "parse", detail: `not a list of threads: ${first(r)}` };
  if (rows.length === 0 && expected > 0) return { kind: "no-rows", detail: `no rows; the model has ${expected}` };
  return { listed: rows.length };
}
