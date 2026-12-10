import path from "node:path";
import { attachCommand } from "./commands/attach";
import { conventionCommand } from "./commands/convention";
import { detachCommand } from "./commands/detach";
import { doctorCommand } from "./commands/doctor";
import { grepCommand } from "./commands/grep";
import { historyCommand } from "./commands/history";
import { initCommand } from "./commands/init";
import { linksCommand } from "./commands/links";
import { publishCommand } from "./commands/publish";
import { refreshCommand } from "./commands/refresh";
import { statusCommand } from "./commands/status";
import { syncCommand } from "./commands/sync";
import { threadGroup } from "./commands/thread";
import { updateCommand } from "./commands/update";
import { runCommand, usageText, type Command } from "./cli-core";

const COMMANDS: Record<string, Command> = {
  init: {
    args: "[--from <vault-url>] [--dry-run]", maxArgs: 0,
    summary: "initialize the local vault",
    options: {
      from: { type: "string", desc: "attach to an existing private vault remote instead of creating a local one" },
      "dry-run": { type: "boolean", default: false, desc: "preview without writing anything" },
    },
    skipVaultCheck: true,
    run: ({ values }, ctx) =>
      initCommand(ctx.marrowHome, { from: values.from as string | undefined, dryRun: values["dry-run"] as boolean }),
  },

  publish: {
    args: "<owner>/<repo> [--dry-run]",
    summary: "publish the vault to a new private GitHub remote",
    options: { "dry-run": { type: "boolean", default: false, desc: "preview without creating anything" } },
    minArgs: 1, maxArgs: 1,
    run: ({ values, positionals }, ctx) => publishCommand(positionals[0], { dryRun: values["dry-run"] as boolean }, ctx.marrowHome),
  },

  status: {
    args: "", maxArgs: 0,
    summary: "show attached memory that needs attention",
    run: (_parsed, ctx) => statusCommand(ctx.marrowHome),
  },

  sync: {
    args: "[project...] [-m <msg>]",
    summary: "commit and push project worktrees",
    options: {
      message: { type: "string", short: "m", desc: "commit message text; prefixed with '<project>: ' on each dirty project" },
    },
    run: ({ values, positionals }, ctx) =>
      syncCommand(positionals, { message: values.message as string | undefined }, ctx.marrowHome),
  },

  attach: {
    args: "<project-path> [--id <stable-id>] [--dry-run]",
    summary: "make a project's .agents/ available under marrow",
    options: {
      "dry-run": { type: "boolean", default: false, desc: "preview without changing the project or vault project branches" },
      id: { type: "string", desc: "stable identity for a project with no supported GitHub origin, or to override the default" },
    },
    minArgs: 1, maxArgs: 1,
    help:
      "Adopts <project-path>/.agents if it already has one, attaches its branch if one exists but the worktree\n" +
      "doesn't, or creates a fresh .agents otherwise. Run with --dry-run first — it previews every mode without\n" +
      "changing the project or vault project branches. Adopting an existing .agents is an attended-only operation.",
    run: ({ values, positionals }, ctx) =>
      attachCommand(positionals[0], { dryRun: values["dry-run"] as boolean, id: values.id as string | undefined }, ctx.marrowHome, ctx.toolRoot),
  },

  refresh: {
    args: "[project...] [--dry-run]",
    summary: "reconcile every attached project's parent-repo footprint",
    options: { "dry-run": { type: "boolean", default: false, desc: "preview without writing anything" } },
    run: ({ values, positionals }, ctx) =>
      refreshCommand(positionals, { dryRun: values["dry-run"] as boolean }, ctx.marrowHome, ctx.toolRoot),
  },

  detach: {
    args: "<project> [--vault-only] [--dry-run]",
    summary: "detach a project, keeping its files by default",
    options: {
      "vault-only": { type: "boolean", default: false, desc: "remove the local files after confirming the worktree is clean" },
      "dry-run": { type: "boolean", default: false, desc: "preview without touching the worktree" },
    },
    minArgs: 1, maxArgs: 1,
    run: ({ values, positionals }, ctx) =>
      detachCommand(positionals[0], { dryRun: values["dry-run"] as boolean, vaultOnly: values["vault-only"] as boolean }, ctx.marrowHome),
  },

  doctor: {
    args: "[--verbose]", maxArgs: 0,
    summary: "verify marrow setup and safety",
    options: {
      verbose: { type: "boolean", short: "v", default: false, desc: "print every passing check, not just warnings and failures" },
    },
    run: ({ values }, ctx) => doctorCommand(ctx.marrowHome, ctx.toolRoot, { verbose: values.verbose as boolean }),
  },

  grep: {
    args: "<pattern> [rg-args...]",
    summary: "search across all project worktrees",
    minArgs: 1,
    raw: true,
    run: ({ positionals }, ctx) => grepCommand(positionals[0], positionals.slice(1), ctx.marrowHome),
  },

  history: {
    args: "<path-fragment> [--project <project>]",
    summary: "find deleted files and earlier versions in a project's memory",
    options: { project: { type: "string", desc: "project to search (default: the one containing the current directory)" } },
    minArgs: 1, maxArgs: 1,
    help:
      "Matches the fragment against every path ever committed on the project's branch, ignoring case.\n" +
      "A leading ./ or .agents/, or an absolute path inside .agents/, is read as relative to .agents/.\n" +
      "An empty fragment ('') lists every path. Each version line ends with a command that prints that version.\n" +
      "Searches paths, not contents. Uncommitted changes are not history. Writes nothing.",
    run: ({ values, positionals }, ctx) =>
      historyCommand(positionals[0], values.project as string | undefined, ctx.marrowHome, ctx.cwd),
  },

  links: {
    args: "<path> [--project <project>]",
    summary: "find links to a file or directory in a project's memory",
    options: { project: { type: "string", desc: "project to search (default: the one containing the current directory)" } },
    minArgs: 1, maxArgs: 1,
    help:
      "<path> is relative to the project's .agents/ directory, not to the current directory. It need not exist.\n" +
      "Lists Markdown links to it, and other lines that name its path, in the project's Markdown files.\n" +
      "Run before deleting or moving it. Exits 1 when nothing is listed. Writes nothing.",
    run: ({ values, positionals }, ctx) =>
      linksCommand(positionals[0], values.project as string | undefined, ctx.marrowHome, ctx.cwd),
  },

  thread: threadGroup,

  convention: {
    args: "", maxArgs: 0,
    summary: "print CONVENTION.md",
    skipVaultCheck: true,
    run: (_parsed, ctx) => conventionCommand(ctx.toolRoot),
  },

  update: {
    args: "",
    summary: "update the managed install from its tracked main branch",
    skipVaultCheck: true,
    maxArgs: 0,
    help:
      "Re-runs the managed install's own updater (bin/install). Refuses to run from a local\n" +
      "development checkout — update that with git instead. Does not require a vault.",
    run: (_parsed, ctx) => updateCommand(ctx.toolRoot),
  },
};

// The version comes from the tool's own package.json, resolved from the install
// location like templates/ and CONVENTION.md — never from MARROW_HOME.
async function toolVersion(toolRoot: string): Promise<string> {
  const pkg = (await Bun.file(path.join(toolRoot, "package.json")).json()) as { version?: string };
  return `marrow ${pkg.version ?? "unknown"}`;
}

export async function main(argv: string[], marrowHome: string, toolRoot: string, cwd = process.cwd()): Promise<number> {
  const [name, ...rest] = argv;

  if (name === "-h" || name === "--help") {
    console.log(usageText(COMMANDS));
    return 0;
  }
  if (name === "-v" || name === "--version") {
    console.log(await toolVersion(toolRoot));
    return 0;
  }

  if (name === undefined || !Object.hasOwn(COMMANDS, name)) {
    console.error(usageText(COMMANDS));
    return 2;
  }
  return runCommand(name, COMMANDS[name], rest, { marrowHome, toolRoot, cwd });
}

export async function run(): Promise<number> {
  const marrowHome = process.env.MARROW_HOME ?? path.join(process.env.HOME ?? "", ".marrow");
  // The tool's own install location — templates/, CONVENTION.md and package.json
  // live here, resolved independently of MARROW_HOME. import.meta.dir is this
  // module's real (symlink-resolved) directory, i.e. <tool checkout>/src.
  const toolRoot = path.join(import.meta.dir, "..");
  return main(process.argv.slice(2), marrowHome, toolRoot);
}

if (import.meta.main) {
  process.exit(await run());
}
