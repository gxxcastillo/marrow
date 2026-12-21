// Writes report.md from run logs. Alone: `bun sim/summarize.ts --out <dir> <log.json>...` reads the
// JSON logs `bun run sim` wrote (one per seed) and writes one report covering all of them.
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { assertOutputPath } from "./guard";
import { renderReport } from "./report-md";
import type { SimLog } from "./run";

export async function writeReport(dir: string, logs: SimLog[]): Promise<string> {
  assertOutputPath(dir);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "report.md");
  await Bun.write(file, renderReport(logs));
  return file;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2).filter((a) => a !== "--"), options: { out: { type: "string" } }, allowPositionals: true });
  if (!values.out || positionals.length === 0) {
    console.error("usage: bun sim/summarize.ts --out <dir> <log.json>...");
    process.exit(2);
  }
  try { assertOutputPath(values.out); } catch (e) { console.error((e as Error).message); process.exit(2); }
  const logs = await Promise.all(positionals.map(async (p) => (await Bun.file(p).json()) as SimLog));
  if (logs.some((l) => !l.activity)) { console.error("summarize: every log needs an activity section (no --no-activity or --calendar-only)"); process.exit(2); }
  console.log(`report: ${await writeReport(values.out, logs)}`);
}
