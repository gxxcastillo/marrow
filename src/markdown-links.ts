// Link destinations in Markdown text, with line numbers. Not a Markdown parser: matching is
// lenient, and links inside code, comments or front matter are reported like any other.

export interface Link {
  line: number; // 1-based, the line the destination is on
  destination: string; // as written, without <>
}

// Reads a destination at `from`: <...>, or a run without spaces with balanced parentheses.
// An unbracketed destination with spaces is not a link, but is returned as well, in case one was meant.
function inlineDestinations(text: string, from: number): { at: number; destination: string }[] {
  const at = from + /^[ \t]*(?:\n[ \t>]*)?/.exec(text.slice(from, from + 200))![0].length;
  const angled = /^<((?:\\.|[^<>\n\\])*)>/.exec(text.slice(at));
  if (angled) return [{ at, destination: angled[1] }];
  let depth = 0;
  let space = -1;
  let i = at;
  for (; i < text.length && text[i] !== "\n"; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "(") depth++;
    else if (text[i] === ")" && depth-- === 0) break;
    else if (space === -1 && /[ \t]/.test(text[i])) space = i;
  }
  const first = text.slice(at, space === -1 ? i : space);
  const found = [{ at, destination: first }];
  const whole = text.slice(at, i).replace(/[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\))?[ \t]*$/, "");
  if (space !== -1 && whole !== first) found.push({ at, destination: whole });
  return found;
}

// Inline links and images, reference definitions, and HTML href/src attributes. A definition is
// any `]:`, and an attribute any `href=` or `src=`, wherever they stand.
export function markdownLinks(source: string): Link[] {
  const text = source.replace(/\r\n/g, "\n");
  const found: { at: number; destination: string }[] = [];
  for (const m of text.matchAll(/\]\(/g)) found.push(...inlineDestinations(text, m.index + 2));
  const definition = /\]:[ \t]*(?:\n[ \t>]*)?(?:<([^<>\n]*)>|(\S+))/g;
  const attribute = /(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`<>]+))/gi;
  for (const m of [...text.matchAll(definition), ...text.matchAll(attribute)]) {
    const destination = m[1] ?? m[2] ?? m[3];
    found.push({ at: m.index + m[0].lastIndexOf(destination), destination });
  }
  return found
    .filter((f) => f.destination !== "")
    .sort((a, b) => a.at - b.at)
    .map(({ at, destination }) => ({ line: text.slice(0, at).split("\n").length, destination }));
}

// `&amp;` and numeric character references.
const unescapeEntities = (text: string): string =>
  text.replace(/&(?:amp|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi, (whole, dec, hex) => {
    if (!dec && !hex) return "&";
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

const decode = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

// The file paths a destination may mean. Empty for external URLs and same-file anchors.
export function destinationPaths(destination: string): string[] {
  let text = unescapeEntities(destination.replace(/\\([!-/:-@[-`{-~])/g, "$1")).trim();
  if (/^file:/i.test(text)) text = text.replace(/^file:(?:\/\/(?:localhost)?)?/i, "");
  else if (/^(?:[a-z][a-z0-9+.-]+:|\/\/)/i.test(text)) return [];
  // `#` and `?` usually start an anchor or query, but may be part of a file name.
  const forms = [text.replace(/[#?].*$/, ""), text.replace(/#[^#]*$/, ""), text];
  return [...new Set(forms.flatMap((form) => [form, decode(form)]))].filter((form) => form !== "" && !form.startsWith("#"));
}
