import path from "node:path";

export function countLabel(count: number, noun: string, plural = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : plural}`;
}

// One POSIX shell word, for commands that are printed to be pasted.
export const shellQuote = (word: string): string => (/^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

export function shorten(value: string, width: number): string {
  if (value.length <= width) return value;
  if (width <= 3) return ".".repeat(width);
  return `${value.slice(0, width - 3)}...`;
}

export function displayPath(filePath: string, home = process.env.HOME): string {
  if (!home) return filePath;
  const resolvedHome = path.resolve(home);
  const resolvedPath = path.resolve(filePath);
  if (resolvedPath === resolvedHome) return "~";
  if (resolvedPath.startsWith(`${resolvedHome}${path.sep}`)) {
    return `~${path.sep}${path.relative(resolvedHome, resolvedPath)}`;
  }
  return filePath;
}

// Shared by `doctor` and `status`: both walk every attached worktree with a handful
// of git shell-outs each, which is slow enough on a large vault to look hung without
// some feedback. TTY-only so piped/redirected output stays clean.
export function showProgress(message: string): boolean {
  if (!process.stdout.isTTY) return false;
  process.stdout.write(message);
  return true;
}

export function clearProgress(shown: boolean, message: string): void {
  if (!shown) return;
  process.stdout.write(`\r${" ".repeat(message.length)}\r`);
}

// A name or line for one line of output: quoted when it holds control characters.
export const display = (text: string): string => (/[\x00-\x1f\x7f]/.test(text) ? JSON.stringify(text) : text);
