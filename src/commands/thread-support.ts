// Helpers shared by the `marrow thread` verb handlers (thread.ts).

import type { Context, Parsed } from "../cli-core";
import { graphProblems, loadThreads, type Problem, type Records } from "../thread-graph";
import { resolveOne } from "../thread-resolve";
import { resolveThreadProject, type ThreadProject } from "../thread-project";
import type { StoreEnv, WriteResult } from "../thread-store";

export type Values = Parsed["values"];
export const str = (v: Values, key: string): string | undefined => v[key] as string | undefined;
export const many = (v: Values, key: string): string[] => (v[key] as string[] | undefined) ?? [];

export interface Opened { p: ThreadProject; records: Records; problems: Problem[] }

// Selects the project. Mutation handlers stop here: they hand raw refs to the store, which
// loads and resolves under the writer lock. A number is an exit code.
export async function openProject(v: Values, ctx: Context): Promise<ThreadProject | number> {
  const p = await resolveThreadProject(ctx.marrowHome, str(v, "project"), ctx.cwd);
  if (typeof p === "string") {
    console.error(p);
    return 1;
  }
  return p;
}

// The store environment for a project: where to write and which project names a ref may carry.
export const storeEnv = (p: ThreadProject): StoreEnv => ({ agentsPath: p.agentsPath, names: p.names });

// Reads load without the writer lock.
export async function open(v: Values, ctx: Context): Promise<Opened | number> {
  const p = await openProject(v, ctx);
  if (typeof p === "number") return p;
  const { records, problems, marked } = await loadThreads(p.agentsPath);
  // A marked record can still parse, so this is separate from the problems of an incomplete read.
  for (const file of marked) console.error(`thread: WARN ${file} has conflict markers; resolve them by hand`);
  return { p, records, problems: [...problems, ...graphProblems(records)] };
}

// Reads that skipped or doubted a record say so and exit 1 (spec/cli.md -> Incomplete reads).
export function incomplete(problems: Problem[]): number {
  for (const p of problems) console.error(`${p.file}: ${p.message}`);
  console.error(`thread: incomplete — ${new Set(problems.map((p) => p.file)).size} invalid records`);
  return 1;
}

// Resolves one ref for a read through the shared resolver and prints any renamed notice.
// A string result is the error line to print.
export function resolveRead(o: Opened, ref: string): string | { id: string } {
  const notices: string[] = [];
  const r = resolveOne(ref, o.records, o.p.names, notices);
  for (const n of notices) console.error(n);
  return r;
}

export const one = (s: string | undefined): string[] => (s === undefined ? [] : [s]);

export function printNotices(result: WriteResult): void {
  for (const n of result.notices ?? []) console.error(n);
}

export function finish(result: WriteResult, success: string): number {
  printNotices(result);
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

// `create --body`: the value is the text, and `-` reads stdin to its end. Nothing else reads stdin.
// CRs before a LF are dropped, as are leading blank lines and all trailing whitespace. A record
// must be UTF-8, so other input is refused here; the runtime has already decoded an argument.
// `usage` marks a refused body, as opposed to a stdin that could not be read.
export async function readBody(value: string): Promise<{ body: string } | { error: string; usage: boolean }> {
  let text = value;
  if (value === "-") {
    let bytes: Uint8Array;
    try {
      bytes = await Bun.stdin.bytes();
    } catch (err) {
      return { error: `thread: cannot read the body from stdin: ${err instanceof Error ? err.message : String(err)}`, usage: false };
    }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
      return { error: "the body on stdin is not valid UTF-8", usage: true };
    }
  }
  const body = text.replace(/\r+\n/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  return body === "" ? { error: "the body is empty; omit --body for an empty Context section", usage: true } : { body };
}
