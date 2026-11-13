// `marrow thread`: the verb table and handlers. Contract: spec/cli.md -> thread.

import { invocation, type Context, type Group, type OptionDef, type Parsed } from "../cli-core";
import { git } from "../git";
import {
  byPriority, graphProblems, isReady, loadThreads, resolveRef, type Problem, type Records,
} from "../thread-graph";
import { applyClose, applySet, type SetChange } from "../thread-ops";
import { resolveThreadProject, type ThreadProject } from "../thread-project";
import { KINDS, STATUSES, type Kind, type Status, type Verification } from "../thread-record";
import { createThread, updateThread, type WriteResult } from "../thread-store";
import { listJson, listLine, showJson, showText } from "../thread-view";

type Values = Parsed["values"];
const str = (v: Values, key: string): string | undefined => v[key] as string | undefined;
const many = (v: Values, key: string): string[] => (v[key] as string[] | undefined) ?? [];

const PROJECT: OptionDef = { type: "string", desc: "project name (default: the project containing the current directory)" };
const EXPECT: OptionDef = { type: "string", desc: "refuse (exit 3) unless the record's version from `show` still matches" };
const JSON_OPT: OptionDef = { type: "boolean", default: false, desc: "print JSON" };

function usageError(verb: string, message: string): number {
  console.error(`marrow thread ${verb}: ${message}`);
  console.error(`usage: marrow ${invocation(`thread ${verb}`, group.subcommands[verb])}`);
  return 2;
}

interface Opened { p: ThreadProject; records: Records; problems: Problem[] }

async function open(v: Values, ctx: Context): Promise<Opened | number> {
  const p = await resolveThreadProject(ctx.marrowHome, str(v, "project"), ctx.cwd);
  if (typeof p === "string") {
    console.error(p);
    return 1;
  }
  const { records, problems } = await loadThreads(p.agentsPath);
  return { p, records, problems: [...problems, ...graphProblems(records)] };
}

// Reads that skipped or doubted a record say so and exit 1 (spec/cli.md -> Incomplete reads).
function incomplete(problems: Problem[]): number {
  for (const p of problems) console.error(`${p.file}: ${p.message}`);
  console.error(`thread: incomplete — ${new Set(problems.map((p) => p.file)).size} invalid records`);
  return 1;
}

function resolveAll(refs: string[], o: Opened): string[] | string {
  const ids: string[] = [];
  for (const ref of refs) {
    const r = resolveRef(ref, o.records, o.p.names);
    if ("error" in r) return `thread: ${r.error}`;
    ids.push(r.id);
  }
  return ids;
}

// Resolves refs by field name, so handlers never recover meaning from list positions.
// A supplied empty string is a ref like any other and fails as an unknown thread.
function resolveNamed<K extends string>(refs: Record<K, string[]>, o: Opened): Record<K, string[]> | string {
  const out = {} as Record<K, string[]>;
  for (const key of Object.keys(refs) as K[]) {
    const ids = resolveAll(refs[key], o);
    if (typeof ids === "string") return ids;
    out[key] = ids;
  }
  return out;
}

const one = (s: string | undefined): string[] => (s === undefined ? [] : [s]);

function finish(result: WriteResult, success: string): number {
  if (!result.ok) {
    for (const m of result.messages) console.error(m);
    return result.code;
  }
  for (const w of result.warnings) console.error(w);
  console.log(success);
  return 0;
}

const priorityOf = (s: string | undefined): number | undefined | null => (s === undefined ? undefined : /^[0-4]$/.test(s) ? Number(s) : null);
const checkExpect = (s: string | undefined): boolean => s === undefined || /^[0-9a-f]{64}$/.test(s);

async function create({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const priority = priorityOf(str(v, "priority"));
  if (priority === null) return usageError("create", "--priority must be an integer from 0 to 4");
  const o = await open(v, ctx);
  if (typeof o === "number") return o;
  const refs = resolveNamed({ parent: one(str(v, "parent")), blockedBy: many(v, "blocked-by") }, o);
  if (typeof refs === "string") return (console.error(refs), 1);
  const result = await createThread({ agentsPath: o.p.agentsPath }, { title: positionals[0], priority, parent: refs.parent[0], blockedBy: refs.blockedBy, aliases: many(v, "alias") });
  return finish(result, result.ok ? `created ${o.p.key}#${result.id}` : "");
}

async function show({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const o = await open(v, ctx);
  if (typeof o === "number") return o;
  const found = resolveRef(positionals[0], o.records, o.p.names);
  if ("error" in found) {
    console.error(`thread: ${found.error}`);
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
  if (v.ready) rows = rows.filter((l) => isReady(l.record, o.records));
  if (v["blocked-on-user"]) rows = rows.filter((l) => l.record.user_blocker !== null);
  if (str(v, "parent") !== undefined) {
    const ids = resolveAll([str(v, "parent")!], o);
    if (typeof ids === "string") return (console.error(ids), 1);
    rows = rows.filter((l) => l.record.parent === ids[0]);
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

  const fieldKeys = ["title", "status", "priority", "parent", "no-parent", "add-blocker", "remove-blocker", "user-blocker", "no-user-blocker", "add-alias", "remove-alias"];
  if (!fieldKeys.some((k) => v[k] !== undefined && v[k] !== false)) return usageError("set", "at least one field option is required");

  const o = await open(v, ctx);
  if (typeof o === "number") return o;
  const refs = resolveNamed({
    target: [positionals[0]], parent: one(str(v, "parent")),
    addBlockers: many(v, "add-blocker"), removeBlockers: many(v, "remove-blocker"),
  }, o);
  if (typeof refs === "string") return (console.error(refs), 1);
  const [id] = refs.target;
  const change: SetChange = {
    title: str(v, "title"), status: status as Status | undefined, priority,
    parent: v["no-parent"] ? null : refs.parent[0],
    addBlockers: refs.addBlockers, removeBlockers: refs.removeBlockers,
    userBlocker: v["no-user-blocker"] ? null : str(v, "user-blocker"),
    addAliases: many(v, "add-alias"), removeAliases: many(v, "remove-alias"),
  };
  const result = await updateThread({ agentsPath: o.p.agentsPath }, id, (t, records) => applySet(t, records, change), { expect: str(v, "expect") });
  return finish(result, `updated ${o.p.key}#${id}`);
}

async function close({ values: v, positionals }: Parsed, ctx: Context): Promise<number> {
  const kind = str(v, "kind") as Kind;
  if (!KINDS.includes(kind)) return usageError("close", `--kind must be one of ${KINDS.join(", ")}`);
  if (!checkExpect(str(v, "expect"))) return usageError("close", "--expect must be a 64-character hex version from `show`");
  const o = await open(v, ctx);
  if (typeof o === "number") return o;
  const refs = resolveNamed({ target: [positionals[0]], duplicateOf: one(str(v, "duplicate-of")) }, o);
  if (typeof refs === "string") return (console.error(refs), 1);
  const [id] = refs.target;
  const verification: Verification = {};
  if (str(v, "verify-command") !== undefined) verification.command = str(v, "verify-command");
  if (str(v, "verify-result") !== undefined) verification.result = str(v, "verify-result");
  if (str(v, "verify-commit") !== undefined) verification.commit = str(v, "verify-commit");
  if (v["verify-dirty"]) verification.dirty = true;
  const commitExists = async (sha: string) => (await git(["cat-file", "-e", `${sha}^{commit}`], o.p.parentDir)).code === 0;
  const result = await updateThread({ agentsPath: o.p.agentsPath }, id, (t, records) =>
    applyClose(t, records, { kind, reason: str(v, "reason")!, duplicateOf: refs.duplicateOf[0], verification: Object.keys(verification).length > 0 ? verification : undefined }, commitExists),
    { expect: str(v, "expect") });
  return finish(result, `closed ${o.p.key}#${id}`);
}

const opt = (desc: string, extra: Partial<OptionDef> = {}): OptionDef => ({ type: "string", desc, ...extra });

export const group: Group = {
  args: "<verb> [args]",
  summary: "create, inspect, and update tracked work records",
  help: "Records live in the project's threads/ directory. Format and rules: marrow convention. `marrow thread <verb> --help` prints a verb's options.",
  subcommands: {
    create: {
      args: "<title> [--parent <ref>] [--priority <0-4>] [--blocked-by <ref>]... [--alias <alias>]... [--project <project>]",
      summary: "create a thread",
      minArgs: 1, maxArgs: 1,
      options: {
        parent: opt("parent thread"), priority: opt("0 (first) to 4; default 2"),
        "blocked-by": opt("thread that blocks this one (repeatable)", { multiple: true }),
        alias: opt("alias for the thread (repeatable)", { multiple: true }), project: PROJECT,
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
      help: "Field options: --title, --status <open|active|deferred>, --priority, --parent/--no-parent,\n--add-blocker/--remove-blocker, --user-blocker/--no-user-blocker, --add-alias/--remove-alias.\nUse `thread close` to close a thread.",
      options: {
        title: opt("new title"), status: opt("open, active, or deferred; open reopens a closed thread"), priority: opt("0 (first) to 4"),
        parent: opt("new parent"), "no-parent": { type: "boolean", default: false, desc: "clear the parent" },
        "add-blocker": opt("add a blocking thread (repeatable)", { multiple: true }),
        "remove-blocker": opt("remove a blocking thread (repeatable)", { multiple: true }),
        "user-blocker": opt("what the user must act on"), "no-user-blocker": { type: "boolean", default: false, desc: "clear the user blocker" },
        "add-alias": opt("add an alias (repeatable)", { multiple: true }), "remove-alias": opt("remove an alias (repeatable)", { multiple: true }),
        expect: EXPECT, project: PROJECT,
      },
      run: set,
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
