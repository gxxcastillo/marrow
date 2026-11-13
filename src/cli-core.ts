// Command-table types and the generic dispatch flow behind src/cli.ts. A command is a
// leaf (has `run`) or a group (has `subcommands`, one nesting level in practice). Usage,
// --help, option parsing and argument checks are all generated from the table entries.

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { vaultDir } from "./git";

export interface Context { marrowHome: string; toolRoot: string; cwd: string }
export interface Parsed { values: Record<string, string | boolean | string[] | undefined>; positionals: string[] }
export interface OptionDef {
  type: "string" | "boolean";
  short?: string;
  default?: string | boolean;
  multiple?: boolean; // repeatable; the value is a string[]
  required?: boolean; // absent -> usage error, exit 2
  desc?: string;
}
interface CommandBase {
  args: string; // argument syntax after the command name; the only copy of it
  summary: string;
  help?: string; // optional paragraph appended to `<command> --help`, beyond options and the one-line summary
}
export interface Leaf extends CommandBase {
  options?: Record<string, OptionDef>;
  minArgs?: number; // required positionals; fewer prints usage and exits 2
  maxArgs?: number; // upper bound on positionals; more prints usage and exits 2 (default: unlimited)
  raw?: boolean; // skip parsing — args reach the command verbatim (grep -> rg)
  skipVaultCheck?: boolean; // opt-out, not opt-in: a command that forgets this still gets the vault guard
  run: (parsed: Parsed, ctx: Context) => Promise<number>;
}
export interface Group extends CommandBase { subcommands: Record<string, Command> }
export type Command = Leaf | Group;

const isGroup = (cmd: Command): cmd is Group => "subcommands" in cmd;

export function invocation(label: string, cmd: Command): string {
  return cmd.args ? `${label} ${cmd.args}` : label;
}

function listing(entries: Array<[string, Command]>): { width: number; lines: string[] } {
  const width = Math.max(...entries.map(([name, cmd]) => invocation(name, cmd).length));
  const lines = entries.map(([name, cmd]) => `  ${invocation(name, cmd).padEnd(width)}  ${cmd.summary}`);
  return { width, lines };
}

export function usageText(commands: Record<string, Command>): string {
  const { width, lines } = listing(Object.entries(commands));
  return [
    "usage: marrow <command> [args]",
    "",
    "Commands:",
    ...lines,
    "",
    "Flags:",
    `  ${"-h, --help".padEnd(width)}  print this message`,
    `  ${"-v, --version".padEnd(width)}  print the tool version`,
  ].join("\n");
}

function groupHelp(label: string, cmd: Group): string {
  const lines = [`usage: marrow ${invocation(label, cmd)}`, cmd.summary, "", "Verbs:", ...listing(Object.entries(cmd.subcommands)).lines];
  if (cmd.help) lines.push("", cmd.help);
  return lines.join("\n");
}

// `<command> --help`: usage line, summary, every documented option, and the
// command's own help paragraph if it has one — generated from the same table
// that drives dispatch and global --help. cli.md syntax must match it.
function commandHelp(label: string, cmd: Leaf): string {
  const lines = [`usage: marrow ${invocation(label, cmd)}`, cmd.summary];

  const documented = Object.entries(cmd.options ?? {}).filter(([, opt]) => opt.desc);
  if (documented.length > 0) {
    const flag = ([key, opt]: (typeof documented)[number]) => `--${key}${opt.short ? `, -${opt.short}` : ""}`;
    const width = Math.max(...documented.map((entry) => flag(entry).length));
    lines.push("", "Options:", ...documented.map((entry) => `  ${flag(entry).padEnd(width)}  ${entry[1].desc}`));
  }

  if (cmd.help) lines.push("", cmd.help);
  return lines.join("\n");
}

function runGroup(label: string, cmd: Group, rest: string[], ctx: Context): Promise<number> {
  const [verb, ...tail] = rest;
  if (verb === "-h" || verb === "--help") {
    console.log(groupHelp(label, cmd));
    return Promise.resolve(0);
  }
  if (verb === undefined || !Object.hasOwn(cmd.subcommands, verb)) {
    console.error(groupHelp(label, cmd));
    return Promise.resolve(2);
  }
  return runCommand(`${label} ${verb}`, cmd.subcommands[verb], tail, ctx);
}

export async function runCommand(label: string, cmd: Command, rest: string[], ctx: Context): Promise<number> {
  if (isGroup(cmd)) return runGroup(label, cmd, rest, ctx);

  if (!cmd.raw && (rest.includes("-h") || rest.includes("--help"))) {
    console.log(commandHelp(label, cmd));
    return 0;
  }

  if (!cmd.skipVaultCheck && !existsSync(vaultDir(ctx.marrowHome))) {
    console.error(`no vault at ${vaultDir(ctx.marrowHome)} — run \`marrow init\``);
    return 1;
  }

  let parsed: Parsed;
  if (cmd.raw) {
    parsed = { values: {}, positionals: rest };
  } else {
    try {
      parsed = parseArgs({ args: rest, options: cmd.options ?? {}, allowPositionals: true }) as Parsed;
    } catch (err) {
      console.error(`marrow ${label}: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`usage: marrow ${invocation(label, cmd)}`);
      return 2;
    }
    const missing = Object.entries(cmd.options ?? {}).find(([key, opt]) => opt.required && parsed.values[key] === undefined);
    if (missing) {
      console.error(`marrow ${label}: missing required option --${missing[0]}`);
      console.error(`usage: marrow ${invocation(label, cmd)}`);
      return 2;
    }
  }

  if (parsed.positionals.length < (cmd.minArgs ?? 0) || parsed.positionals.length > (cmd.maxArgs ?? Infinity)) {
    console.error(`usage: marrow ${invocation(label, cmd)}`);
    return 2;
  }

  return cmd.run(parsed, ctx);
}
