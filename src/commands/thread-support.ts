// Helpers shared by the `marrow thread` verb handlers (thread.ts).

import type { Context, Parsed } from "../cli-core";
import { graphProblems, loadThreads, resolveRef, type Problem, type Records, type Resolved } from "../thread-graph";
import { resolveThreadProject, type ThreadProject } from "../thread-project";
import type { WriteResult } from "../thread-store";

export type Values = Parsed["values"];
export const str = (v: Values, key: string): string | undefined => v[key] as string | undefined;
export const many = (v: Values, key: string): string[] => (v[key] as string[] | undefined) ?? [];

export interface Opened { p: ThreadProject; records: Records; problems: Problem[] }

export async function open(v: Values, ctx: Context): Promise<Opened | number> {
  const p = await resolveThreadProject(ctx.marrowHome, str(v, "project"), ctx.cwd);
  if (typeof p === "string") {
    console.error(p);
    return 1;
  }
  const { records, problems } = await loadThreads(p.agentsPath);
  return { p, records, problems: [...problems, ...graphProblems(records)] };
}

// Reads that skipped or doubted a record say so and exit 1 (spec/cli.md -> Incomplete reads).
export function incomplete(problems: Problem[]): number {
  for (const p of problems) console.error(`${p.file}: ${p.message}`);
  console.error(`thread: incomplete — ${new Set(problems.map((p) => p.file)).size} invalid records`);
  return 1;
}

// A ref that matched by prefix after its phrase changed says so, so the old spelling gets fixed.
export function noteRenamed(r: Resolved): void {
  if ("id" in r && r.renamedFrom) console.error(`thread: ${r.renamedFrom} is now ${r.id}`);
}

export function resolveAll(refs: string[], o: Opened): string[] | string {
  const ids: string[] = [];
  for (const ref of refs) {
    const r = resolveRef(ref, o.records, o.p.names);
    if ("error" in r) return `thread: ${r.error}`;
    noteRenamed(r);
    ids.push(r.id);
  }
  return ids;
}

// Resolves refs by field name, so handlers never recover meaning from list positions.
// A supplied empty string is a ref like any other and fails as an unknown thread.
export function resolveNamed<K extends string>(refs: Record<K, string[]>, o: Opened): Record<K, string[]> | string {
  const out = {} as Record<K, string[]>;
  for (const key of Object.keys(refs) as K[]) {
    const ids = resolveAll(refs[key], o);
    if (typeof ids === "string") return ids;
    out[key] = ids;
  }
  return out;
}

export const one = (s: string | undefined): string[] => (s === undefined ? [] : [s]);

export function finish(result: WriteResult, success: string): number {
  if (!result.ok) {
    for (const m of result.messages) console.error(m);
    return result.code;
  }
  for (const w of result.warnings) console.error(w);
  console.log(success);
  return 0;
}

export const priorityOf = (s: string | undefined): number | undefined | null => (s === undefined ? undefined : /^[0-4]$/.test(s) ? Number(s) : null);
export const checkExpect = (s: string | undefined): boolean => s === undefined || /^[0-9a-f]{64}$/.test(s);
