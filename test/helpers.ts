import { readdir } from "node:fs/promises";
import path from "node:path";

export interface CapturedLogs {
  code: number;
  outLines: string[];
  errLines: string[];
}

export async function captureLogs(fn: () => Promise<number>): Promise<CapturedLogs> {
  const originalLog = console.log;
  const originalError = console.error;
  const outLines: string[] = [];
  const errLines: string[] = [];
  console.log = (...args: unknown[]) => {
    outLines.push(args.join(" "));
  };
  console.error = (...args: unknown[]) => {
    errLines.push(args.join(" "));
  };
  try {
    const code = await fn();
    return { code, outLines, errLines };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

// Overrides one or more environment variables and returns a restorer that puts every touched
// variable back (deleting it if it was unset). Pass `undefined` to unset a key. Use this when
// the override must outlive a single call, such as across beforeEach/afterEach.
export function setEnv(overrides: Record<string, string | undefined>): () => void {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

// Temporarily overrides environment variables for the duration of fn, restoring them
// afterward. For tests (marrow update, install/uninstall lifecycle) that read
// HOME/GIT_CONFIG_GLOBAL directly from the environment rather than through an explicit param.
export async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const restore = setEnv(overrides);
  try {
    return await fn();
  } finally {
    restore();
  }
}

export async function listFilesRecursive(dir: string, exclude: string[] = [".git"]): Promise<string[]> {
  const results: string[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (exclude.includes(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), rel);
      } else {
        results.push(rel);
      }
    }
  }
  await walk(dir, "");
  return results.sort();
}
