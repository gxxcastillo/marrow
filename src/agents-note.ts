// Anchored on the `[!NOTE]` opener and the link to `.agents/README.md`, not on a trailing
// version tag (the version lives in the `.agents/README.md` ledger). The match extends
// across every consecutive `>`-prefixed line starting at the opener, so an old note's
// trailing `> <p align="right">v3</p>` line is captured and replaced, not left as debris.
// The opener may also be the formatter-folded form, where the managed lead was joined
// onto the `[!NOTE]` line. No other text on that line is accepted, apart from trailing blanks.
const NOTE_BLOCKQUOTE_RE = /^> \[![Nn][Oo][Tt][Ee]\](?: > \*\*Agent (?:working )?memory:\*\*.*|[ \t]*)(?:\r?\n>.*)*/gm;
// The lead where a template puts it, with or without the empty `>` line above it:
// v2+ "Agent working memory", v1 "Agent memory".
const MANAGED_LEAD_RE = /^> \[![Nn][Oo][Tt][Ee]\](?:[ \t]*(?:\r?\n>[ \t]*)?\r?\n> | > )\*\*Agent (?:working )?memory:\*\*/;
const AGENTS_NOTE_LINK = "[`.agents/README.md`](.agents/README.md)";

export type NoteSpan = { index: number; length: number };

// Whether the line at `index` sits in a ``` or ~~~ fence. An unclosed fence runs to the end.
function inFence(content: string, index: number): boolean {
  let fence = "";
  for (const line of content.slice(0, index).split("\n")) {
    const [, run, rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*?)\r?$/.exec(line) ?? [];
    if (!run) continue;
    if (fence) {
      if (run.startsWith(fence) && !rest.trim()) fence = "";
    } else if (run.startsWith("~") || !rest.includes("`")) fence = run;
  }
  return fence !== "";
}

// A later block may be the user's own note that merely links the README, and replacing it
// would lose their text. So the link alone qualifies only the file's first `[!NOTE]` block;
// any other block also needs the managed lead, and a block with the lead wins. Fenced blocks are
// examples: skipped, except that a linked first block still counts when nothing outside does.
function selectNote(content: string): { primary?: RegExpExecArray; unfenced: RegExpExecArray[] } {
  const blocks = [...content.matchAll(NOTE_BLOCKQUOTE_RE)];
  const linked = (block: RegExpExecArray) => block[0].includes(AGENTS_NOTE_LINK);
  const unfenced = blocks.filter((block) => !inFence(content, block.index));
  const primary =
    unfenced.find((block) => linked(block) && MANAGED_LEAD_RE.test(block[0])) ??
    unfenced.slice(0, 1).find(linked) ??
    blocks.slice(0, 1).find(linked);
  return { primary, unfenced };
}

export function findAgentsNote(content: string): NoteSpan | undefined {
  const { primary } = selectNote(content);
  return primary && { index: primary.index, length: primary[0].length };
}

// Unfenced blocks other than the primary that carry the managed lead and the exact README
// link. Reported only: which copy to keep is the user's call, so nothing reads these to write.
export function findExtraAgentsNotes(content: string): NoteSpan[] {
  const { primary, unfenced } = selectNote(content);
  return unfenced
    .filter((block) => block !== primary && block[0].includes(AGENTS_NOTE_LINK) && MANAGED_LEAD_RE.test(block[0]))
    .map((block) => ({ index: block.index, length: block[0].length }));
}

export function withoutAgentsNote(content: string): string {
  const note = findAgentsNote(content);
  return note ? content.slice(0, note.index) + content.slice(note.index + note.length) : content;
}

// Content with the primary note and any extra managed copies cut out. For counting only.
export function withoutManagedNotes(content: string): string {
  const primary = findAgentsNote(content);
  const spans = [...(primary ? [primary] : []), ...findExtraAgentsNotes(content)].sort((a, b) => b.index - a.index);
  return spans.reduce((text, span) => text.slice(0, span.index) + text.slice(span.index + span.length), content);
}

// The predominant ending, so one stray CRLF does not flip an LF file.
function lineEnding(text: string): "\r\n" | "\n" {
  const crlf = text.split("\r\n").length - 1;
  const total = text.split("\n").length - 1;
  return crlf * 2 > total ? "\r\n" : "\n";
}

// Joins the block with whatever follows using exactly one blank line, regardless of
// how much (if any) whitespace already separated them.
function joinWithBlankLine(head: string, tail: string, eol = "\n"): string {
  const trimmedTail = tail.replace(/^(?:\r?\n)+/, "");
  return trimmedTail.length === 0 ? `${head}${eol}` : `${head}${eol}${eol}${trimmedTail}`;
}

// `block` is LF-normalized. The note's own endings decide; a one-line span has none, so the
// file decides. A CRLF note also keeps the exact text around it.
export function replaceAgentsNote(content: string, note: NoteSpan, block: string): string {
  const span = content.slice(note.index, note.index + note.length);
  const eol = lineEnding(span.includes("\n") ? span : content);
  const after = content.slice(note.index + note.length);
  const replaced = eol === "\r\n" ? block.replaceAll("\n", eol) + after : joinWithBlankLine(block, after);
  return content.slice(0, note.index) + replaced;
}

export function prependAgentsNote(content: string, block: string): string {
  const eol = lineEnding(content);
  return joinWithBlankLine(block.replaceAll("\n", eol), content, eol);
}
