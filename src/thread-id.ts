// Thread id generation. Format and rules: CONVENTION.md -> Threads -> File.
//
//   <LL><NN><R>-<phrase>   e.g. eg473-fleet-compaction
//
// LL and NN spell the creation day as a day count within the century (LL = count / 100 in the
// 22 Crockford letters, NN = count mod 100). R is a random digit. The phrase is the first words
// of the title, fixed at creation. A title with no usable words gets the six-character random id.

import { newId } from "./thread-record";

const LETTERS = "abcdefghjkmnpqrstvwxyz";
const CENTURY_START_YEAR = 2001; // day 0 is 2001-01-01; the count restarts on 2101-01-01
const DAY_MS = 86_400_000;
const FILLER = new Set(["a", "an", "the", "of", "to", "for", "in", "on", "and", "or", "with", "as"]);
const BASE = { words: 4, chars: 32 };
const LONGER = [{ words: 5, chars: 40 }, { words: 6, chars: 40 }]; // tried when the base phrase is taken

// The author's local day, so the id agrees with `created_at`.
export function dayPrefix(date: Date): string {
  const y = date.getFullYear();
  const start = CENTURY_START_YEAR + Math.floor((y - CENTURY_START_YEAR) / 100) * 100;
  const day = Math.round((Date.UTC(y, date.getMonth(), date.getDate()) - Date.UTC(start, 0, 1)) / DAY_MS);
  const hi = Math.floor(day / 100);
  return LETTERS[Math.floor(hi / 22)] + LETTERS[hi % 22] + String(day % 100).padStart(2, "0");
}

// Lowercase ASCII words of the title, minus filler words and possessive 's.
export function titleWords(title: string): string[] {
  const words = title.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/['’]s\b/g, "").replace(/['’]/g, "").match(/[a-z0-9]+/g) ?? [];
  return words.filter((w) => !FILLER.has(w));
}

function phrase(words: string[], limit: { words: number; chars: number }): string {
  const out: string[] = [];
  for (const w of words.slice(0, limit.words)) {
    if ([...out, w].join("-").length > limit.chars) break;
    out.push(w);
  }
  return out.length > 0 ? out.join("-") : words[0].slice(0, limit.chars);
}

const shuffled = <T>(list: T[]): T[] =>
  list.map((v) => [crypto.getRandomValues(new Uint32Array(1))[0], v] as const).sort((a, b) => a[0] - b[0]).map(([, v]) => v);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+){0,3}$/;

// `--slug` names the phrase directly. Returns an error message, or null when the slug is usable.
export function checkSlug(slug: string): string | null {
  return SLUG_RE.test(slug) && slug.length <= BASE.chars
    ? null
    : `--slug must be one to four lowercase words joined by hyphens, at most ${BASE.chars} characters`;
}

// Ids to try, in order. Digits no thread has used for this day come first, so the prefix
// identifies one thread until ten are created in a day; then every digit is tried. If the
// phrase is taken for all ten, longer phrases follow. A given slug is the phrase and has no
// longer forms.
export function candidateIds(title: string, existing: Iterable<string>, date = new Date(), slug?: string): string[] {
  const words = slug === undefined ? titleWords(title) : [slug];
  if (words.length === 0) return Array.from({ length: 10 }, newId);
  const day = dayPrefix(date);
  const used = new Set<string>();
  for (const id of existing) if (id.startsWith(day) && /^\d-/.test(id.slice(day.length))) used.add(id[day.length]);
  const digits = [...shuffled("0123456789".split("").filter((d) => !used.has(d))), ...shuffled([...used])];
  const phrases = slug !== undefined ? [slug] : [...new Set([BASE, ...LONGER].map((l) => phrase(words, l)))];
  return phrases.flatMap((p) => digits.map((d) => `${day}${d}-${p}`));
}
