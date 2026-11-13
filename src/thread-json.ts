// Strict JSON parsing for thread metadata blocks. JSON.parse silently keeps the last
// of two equal keys; a thread record must reject that instead.

// Returns the first repeated object key in already-valid JSON text, or null.
function findDuplicateKey(text: string): string | null {
  const stack: Array<Set<string> | null> = []; // one entry per open container; null for arrays
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (ch === "[") {
      stack.push(null);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === ",") {
      expectKey = stack[stack.length - 1] instanceof Set;
    } else if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top instanceof Set) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.has(key)) return key;
        top.add(key);
        expectKey = false;
      }
      i = j;
    }
  }
  return null;
}

export type JsonResult = { ok: true; value: unknown } | { ok: false; error: string };

export function parseStrictJson(text: string): JsonResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `metadata block is not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  const duplicate = findDuplicateKey(text);
  if (duplicate !== null) return { ok: false, error: `metadata block repeats the key "${duplicate}"` };
  return { ok: true, value };
}
