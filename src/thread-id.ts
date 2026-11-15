// Thread id generation. Format and rules: CONVENTION.md -> Threads -> File.
//
//   <LL><N><RR>-<phrase>   e.g. kt237-fleet-compaction
//
// LL and N spell the creation day as a day count within a ten-year cycle (LL = count / 10 in the
// 22 Crockford letters, N = count mod 10). RR is two random digits. The full id is the
// thread's identity; the five-character prefix is kept unique where possible but may be shared. The phrase is the first words of the title;
// it can be renamed later. `--slug` sets it directly.

const LETTERS = "abcdefghjkmnpqrstvwxyz";
const CYCLE_START_YEAR = 2001; // cycles start in 2001, 2011, 2021, ...; day 0 is January 1 of the start year
const CYCLE_YEARS = 10;
const DAY_MS = 86_400_000;
const FILLER = new Set(["a", "an", "the", "of", "to", "for", "in", "on", "and", "or", "with", "as"]);
const BASE = { words: 4, chars: 32 };
export const CODES_PER_DAY = 100; // RR runs 00 to 99

// The author's local day, so the id agrees with `created_at`.
export function dayPrefix(date: Date): string {
  const y = date.getFullYear();
  const start = CYCLE_START_YEAR + Math.floor((y - CYCLE_START_YEAR) / CYCLE_YEARS) * CYCLE_YEARS;
  const day = Math.round((Date.UTC(y, date.getMonth(), date.getDate()) - Date.UTC(start, 0, 1)) / DAY_MS);
  const hi = Math.floor(day / 10);
  return LETTERS[Math.floor(hi / 22)] + LETTERS[hi % 22] + String(day % 10);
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

// `--slug` (or a rename phrase) names the phrase directly. Returns an error message, or null when it is usable.
export function checkSlug(slug: string, label = "--slug"): string | null {
  return SLUG_RE.test(slug) && slug.length <= BASE.chars
    ? null
    : `${label} must be one to four lowercase words joined by hyphens, at most ${BASE.chars} characters`;
}

// The phrase a title gives, or null when it has no usable words.
export function phraseFor(title: string): string | null {
  const words = titleWords(title);
  return words.length === 0 ? null : phrase(words, BASE);
}

// Ids to try. Codes no thread has used for this day come first, in random order, so a prefix
// normally names one thread; then the used codes, also random. The full id is the identity, so a
// shared prefix is allowed and only an existing full id is refused. A given slug is the phrase.
export function candidateIds(title: string, existing: Iterable<string>, date = new Date(), slug?: string): string[] {
  const words = slug === undefined ? titleWords(title) : [slug];
  if (words.length === 0) return [];
  const day = dayPrefix(date);
  const used = new Set<string>();
  for (const id of existing) {
    const code = id.slice(day.length, day.length + 2);
    if (id.startsWith(day) && /^\d\d$/.test(code)) used.add(code);
  }
  const codes = Array.from({ length: CODES_PER_DAY }, (_, n) => String(n).padStart(2, "0"));
  const tail = slug ?? phrase(words, BASE);
  return [...shuffled(codes.filter((c) => !used.has(c))), ...shuffled(codes.filter((c) => used.has(c)))].map((c) => `${day}${c}-${tail}`);
}
