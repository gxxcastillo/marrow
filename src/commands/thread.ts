// `marrow thread`: the verb table and handlers. Contract: spec/cli.md -> thread.

import path from "node:path";
import { invocation, type Context, type Group, type OptionDef, type Parsed } from "../cli-core";
import { git } from "../git";
import { byPriority, indexChildren, isReady, resolveRef } from "../thread-graph";
import { checkSlug, titleWords } from "../thread-id";
import { applyClose, applySet, blockerConflict } from "../thread-ops";
import { KINDS, STATUSES, type Kind, type Status, type Verification } from "../thread-record";
import { renameThread, tidyThreads } from "../thread-rename";
import { createThread, updateThread, type WriteResult } from "../thread-store";
import { listJson, listLine, showJson, showText } from "../thread-view";
import {
  checkExpect, finish, incomplete, many, one, open, openProject, printNotices, priorityOf, readBody, resolveRead, storeEnv, str,
} from "./thread-support";

const PROJECT: OptionDef = { type: "string", desc: "project name (default: the project containing the current directory)" };
const EXPECT: OptionDef = { type: "string", desc: "refuse (exit 3) unless the record's version from `show` still matches" };
const JSON_OPT: OptionDef = { type: "boolean", default: false, desc: "print JSON" };

function usageError(verb: string, message: string): number {
  console.error(`marrow thread ${verb}: ${message}`);
  console.error(`usage: marrow ${invocation(`thread ${verb}`, group.subcommands[verb])}`);
  return 2;
}

// Finishes a write. A refusal with code 2 is a usage error: it reports the verb's usage line
// after any ref notices, so the caller can correct the invocation.
function done(verb: string, result: WriteResult, success: string): number {
  if (result.ok || result.code !== 2) return finish(result, success);
  printNotices(result);
  return usageError(verb, result.messages.join("\n"));
}

async function create({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const priority = priorityOf(str(v, "priority"));
  if (priority === null) return usageError("create", "--priority must be an integer from 0 to 4");
  const slug = str(v, "slug");
  const slugError = slug === undefined ? null : checkSlug(slug);
  if (slugError) return usageError("create", slugError);
  if (slug === undefined && titleWords(positionals[0]).length === 0) return usageError("create", "the title has no usable words for an id; pass --slug");
  // Read before the project is opened, so no writer lock is held while stdin is open.
  const input = str(v, "body") === undefined ? undefined : await readBody(str(v, "body")!);
  if (input && "error" in input) return input.usage ? usageError("create", input.error) : (console.error(input.error), 1);
  const p = await openProject(v, ctx);
  if (typeof p === "number") return p;
  const readme = { toolRoot: ctx.toolRoot, project: path.basename(p.parentDir), branch: p.key };
  const result = await createThread({ ...storeEnv(p), readme }, { title: positionals[0], slug, priority, parent: str(v, "parent"), blockedBy: many(v, "blocked-by"), body: input?.body });
  return done("create", result, result.ok ? `created ${p.key}#${result.id}` : "");
}

async function show({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const o = await open(v, ctx);
  if (typeof o === "number") return o;
  const found = resolveRead(o, positionals[0]);
  if (typeof found === "string") {
    console.error(found);
    if (o.problems.length > 0) incomplete(o.problems);
    return 1;
  }
  const target = o.records.get(found.id)!;
  console.log(v.json ? JSON.stringify(showJson(target, o.records), null, 2) : showText(o.p.key, target, o.records));
  return o.problems.length > 0 ? incomplete(o.problems) : 0;
}

async function list({ values: v }: Parsed, ctx: Context): Promise<number> {
  const state = str(v, "state");
  if (state !== undefined && !STATUSES.includes(state as Status)) return usageError("list", `--state must be one of ${STATUSES.join(", ")}`);
  const o = await open(v, ctx);
  if (typeof o === "number") return o;
  let rows = [...o.records.values()].sort(byPriority);
  if (state) rows = rows.filter((l) => l.record.status === state);
  else if (!v.all) rows = rows.filter((l) => l.record.status !== "closed");
  if (v.ready) {
    const children = indexChildren(o.records);
    rows = rows.filter((l) => isReady(l.record, o.records, children));
  }
  if (v["blocked-on-user"]) rows = rows.filter((l) => l.record.user_blocker !== null);
  if (str(v, "parent") !== undefined) {
    const parent = resolveRead(o, str(v, "parent")!);
    if (typeof parent === "string") return (console.error(parent), 1);
    rows = rows.filter((l) => l.record.parent === parent.id);
  }
  if (v.json) console.log(JSON.stringify(rows.map((l) => listJson(l, o.records)), null, 2));
  else console.log(rows.length > 0 ? rows.map((l) => listLine(l.record, o.records)).join("\n") : "No threads.");
  return o.problems.length > 0 ? incomplete(o.problems) : 0;
}

async function set({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const priority = priorityOf(str(v, "priority"));
  const status = str(v, "status");
  if (priority === null) return usageError("set", "--priority must be an integer from 0 to 4");
  if (status !== undefined && !STATUSES.includes(status as Status)) return usageError("set", `--status must be one of ${STATUSES.join(", ")}`);
  if (!checkExpect(str(v, "expect"))) return usageError("set", "--expect must be a 64-character hex version from `show`");
  if (v.parent !== undefined && v["no-parent"]) return usageError("set", "--parent and --no-parent conflict");
  if (v["user-blocker"] !== undefined && v["no-user-blocker"]) return usageError("set", "--user-blocker and --no-user-blocker conflict");

  const fieldKeys = ["title", "status", "priority", "parent", "no-parent", "add-blocker", "remove-blocker", "user-blocker", "no-user-blocker"];
  if (!fieldKeys.some((k) => v[k] !== undefined && v[k] !== false)) return usageError("set", "at least one field option is required");

  const p = await openProject(v, ctx);
  if (typeof p === "number") return p;
  // Refs are resolved by the store under the writer lock. A usage conflict between the resolved
  // blocker lists is decided there before --expect, so it beats a stale version.
  const result = await updateThread(storeEnv(p), positionals[0], (t, records, refs) => applySet(t, records, {
    title: str(v, "title"), status: status as Status | undefined, priority,
    parent: v["no-parent"] ? null : refs.parent[0],
    addBlockers: refs.addBlockers, removeBlockers: refs.removeBlockers,
    userBlocker: v["no-user-blocker"] ? null : str(v, "user-blocker"),
  }), {
    expect: str(v, "expect"),
    refs: { parent: one(str(v, "parent")), addBlockers: many(v, "add-blocker"), removeBlockers: many(v, "remove-blocker") },
    check: (refs) => blockerConflict(refs.addBlockers, refs.removeBlockers),
  });
  return done("set", result, result.ok ? `updated ${p.key}#${result.id}` : "");
}

async function close({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const kind = str(v, "kind") as Kind;
  if (!KINDS.includes(kind)) return usageError("close", `--kind must be one of ${KINDS.join(", ")}`);
  if (!checkExpect(str(v, "expect"))) return usageError("close", "--expect must be a 64-character hex version from `show`");
  const p = await openProject(v, ctx);
  if (typeof p === "number") return p;
  const verification: Verification = {};
  if (str(v, "verify-command") !== undefined) verification.command = str(v, "verify-command");
  if (str(v, "verify-result") !== undefined) verification.result = str(v, "verify-result");
  if (str(v, "verify-commit") !== undefined) verification.commit = str(v, "verify-commit");
  if (v["verify-dirty"]) verification.dirty = true;
  const commitExists = async (sha: string) => (await git(["cat-file", "-e", `${sha}^{commit}`], p.parentDir)).code === 0;
  const result = await updateThread(storeEnv(p), positionals[0], (t, records, refs) =>
    applyClose(t, records, { kind, reason: str(v, "reason")!, duplicateOf: refs.duplicateOf[0], verification: Object.keys(verification).length > 0 ? verification : undefined }, commitExists),
    { expect: str(v, "expect"), refs: { duplicateOf: one(str(v, "duplicate-of")) } });
  return done("close", result, result.ok ? `closed ${p.key}#${result.id}` : "");
}

async function rename({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const phraseError = positionals[1] === undefined ? null : checkSlug(positionals[1], "the phrase");
  if (phraseError) return usageError("rename", phraseError);
  if (!checkExpect(str(v, "expect"))) return usageError("rename", "--expect must be a 64-character hex version from `show`");
  const p = await openProject(v, ctx);
  if (typeof p === "number") return p;
  const result = await renameThread(storeEnv(p), positionals[0], positionals[1], { expect: str(v, "expect") });
  const rewritten = result.ok && result.rewritten ? ` (updated references in ${result.rewritten})` : "";
  return done("rename", result, result.ok ? `renamed ${p.key}#${result.from} to ${p.key}#${result.id}${rewritten}` : "");
}

async function tidy({ values: v }: Parsed, ctx: Context): Promise<number> {
  const p = await openProject(v, ctx);
  if (typeof p === "number") return p;
  const result = await tidyThreads(storeEnv(p));
  // "no stale references" is only for a clean no-op: a tidy whose rewrites all failed still reports its warnings.
  const clean = result.ok && !result.rewritten && result.warnings.length === 0;
  const n = result.ok ? result.rewritten ?? 0 : 0;
  const text = clean ? "no stale references" : n > 0 ? `updated references in ${n} records` : `no references updated (${result.ok ? result.warnings.length : 0} failed)`;
  return finish(result, result.ok ? text : "");
}

const opt = (desc: string, extra: Partial<OptionDef> = {}): OptionDef => ({ type: "string", desc, ...extra });

export const group: Group = {
  args: "<verb> [args]",
  summary: "create, inspect, and update tracked work records",
  help: "Records live in the project's threads/ directory. Format and rules: marrow convention. `marrow thread <verb> --help` prints a verb's options.",
  subcommands: {
    create: {
      args: "<title> [--slug <words>] [--parent <ref>] [--priority <0-4>] [--blocked-by <ref>]... [--body <text>|-] [--project <project>]",
      summary: "create a thread",
      minArgs: 1, maxArgs: 1,
      help: "--body goes under the record's Context heading. `--body -` reads it from stdin.\nWrite a value that starts with a dash, such as a list, as --body=<text>.",
      options: {
        slug: opt("words for the id after its prefix (default: the first words of the title)"),
        parent: opt("parent thread"), priority: opt("0 (first) to 4; default 2"),
        "blocked-by": opt("thread that blocks this one (repeatable)", { multiple: true }),
        body: opt("text for the Context section; - reads stdin"), project: PROJECT,
      },
      run: create,
    },
    show: {
      args: "<ref> [--json] [--project <project>]",
      summary: "print a thread, its ancestors, children, blockers, and version",
      minArgs: 1, maxArgs: 1, options: { json: JSON_OPT, project: PROJECT }, run: show,
    },
    list: {
      args: "[--ready] [--state <state>] [--blocked-on-user] [--parent <ref>] [--all] [--json] [--project <project>]",
      summary: "list threads by priority",
      maxArgs: 0,
      options: {
        ready: { type: "boolean", default: false, desc: "only open threads with no unfinished blocker" },
        state: opt("only threads in this state (open, active, deferred, closed)"),
        "blocked-on-user": { type: "boolean", default: false, desc: "only threads with a user blocker" },
        parent: opt("only direct children of this thread"),
        all: { type: "boolean", default: false, desc: "include closed threads" }, json: JSON_OPT, project: PROJECT,
      },
      run: list,
    },
    set: {
      args: "<ref> [field options] [--expect <sha256>] [--project <project>]",
      summary: "change a thread's structured fields",
      minArgs: 1, maxArgs: 1,
      help: "Field options: --title, --status <open|active|deferred>, --priority, --parent/--no-parent,\n--add-blocker/--remove-blocker, --user-blocker/--no-user-blocker.\nUse `thread close` to close a thread.",
      options: {
        title: opt("new title"), status: opt("open, active, or deferred; open reopens a closed thread"), priority: opt("0 (first) to 4"),
        parent: opt("new parent"), "no-parent": { type: "boolean", default: false, desc: "clear the parent" },
        "add-blocker": opt("add a blocking thread (repeatable)", { multiple: true }),
        "remove-blocker": opt("remove a blocking thread (repeatable)", { multiple: true }),
        "user-blocker": opt("what the user must act on"), "no-user-blocker": { type: "boolean", default: false, desc: "clear the user blocker" },
        expect: EXPECT, project: PROJECT,
      },
      run: set,
    },
    rename: {
      args: "<ref> [<phrase>] [--expect <sha256>] [--project <project>]",
      summary: "change a thread's id phrase (its prefix stays)",
      minArgs: 1, maxArgs: 2,
      help: "<phrase> is one to four lowercase words joined by hyphens; without it the phrase comes from the current title.\nReferences in other records are rewritten; ones that are missed still resolve by prefix.",
      options: { expect: EXPECT, project: PROJECT },
      run: rename,
    },
    tidy: {
      args: "[--project <project>]",
      summary: "rewrite references that use a thread's old phrase",
      maxArgs: 0, options: { project: PROJECT }, run: tidy,
    },
    close: {
      args: "<ref> --kind <kind> --reason <text> [--duplicate-of <ref>] [verification options] [--expect <sha256>] [--project <project>]",
      summary: "close a thread with a resolution",
      minArgs: 1, maxArgs: 1,
      help: "Kinds: completed, declined, duplicate, limitation, cancelled. Verification options record what the\ncloser reports and are never run or judged: --verify-command, --verify-result, --verify-commit, --verify-dirty.",
      options: {
        kind: opt("completed, declined, duplicate, limitation, or cancelled", { required: true }),
        reason: opt("why the thread is closed", { required: true }), "duplicate-of": opt("canonical thread (kind duplicate)"),
        "verify-command": opt("command the closer ran"), "verify-result": opt("its reported result"),
        "verify-commit": opt("commit the evidence refers to"), "verify-dirty": { type: "boolean", default: false, desc: "the checked source state was uncommitted" },
        expect: EXPECT, project: PROJECT,
      },
      run: close,
    },
  },
};
export const threadGroup = group;
