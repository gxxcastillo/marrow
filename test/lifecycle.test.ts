// Full install -> update -> uninstall lifecycle against the real shell scripts
// (bin/install, bin/setup via install, bin/uninstall) and the real `marrow`
// binary, run against a fixture remote and a fixture $HOME/$MARROW_HOME —
// never the real machine's install or vault. See test/update.test.ts for the
// git-shim + insteadOf rewrite technique this reuses.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git, run } from "../src/git";
import { setTestIdentity } from "./fixtures";
import { withEnv } from "./helpers";

const REAL_TOOL_ROOT = path.join(import.meta.dir, "..");
const REPO_URL = "https://github.com/gxxcastillo/marrow.git";
const BIN_INSTALL = path.join(REAL_TOOL_ROOT, "bin", "install");
const BIN_UNINSTALL = path.join(REAL_TOOL_ROOT, "bin", "uninstall");

function guardNotReal(candidate: string): void {
  if (path.resolve(candidate) === path.resolve(process.env.HOME ?? "")) {
    throw new Error("refusing to run a test against the real HOME");
  }
}

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "marrow-lifecycle-test-"));
  guardNotReal(root);
  return root;
}

function gitShimScript(realGit: string): string {
  return `#!/usr/bin/env bash
set -euo pipefail
dir=""
rest=("$@")
if [ "\${1:-}" = "-C" ]; then
  dir="$2"
  rest=("\${@:3}")
fi
if [ "\${rest[0]:-}" = "remote" ] && [ "\${rest[1]:-}" = "get-url" ]; then
  remote_name="\${rest[2]}"
  if [ -n "$dir" ]; then
    exec "${realGit}" -C "$dir" config --get "remote.$remote_name.url"
  else
    exec "${realGit}" config --get "remote.$remote_name.url"
  fi
fi
if [ -n "$dir" ]; then
  exec "${realGit}" -C "$dir" "\${rest[@]}"
else
  exec "${realGit}" "\${rest[@]}"
fi
`;
}

// Fenced code blocks under one README heading, in order. The README's own commands are the
// ones the tests run, so the documented walkthrough cannot drift from the tested one.
// Contract: the `### <heading>` line must appear exactly once; the section runs to the next
// heading of level 1-3 outside a fence; a fence opens with ``` (optionally language-tagged)
// and closes with a bare ```; and the section must hold exactly `expected` blocks. Any
// other layout throws with a message naming the section.
async function readmeBlocks(heading: string, expected: number): Promise<{ text: string; blocks: string[] }> {
  const lines = (await readFile(path.join(REAL_TOOL_ROOT, "README.md"), "utf8")).split("\n");
  const starts = lines.flatMap((l, i) => (l === `### ${heading}` ? [i] : []));
  if (starts.length !== 1) throw new Error(`README must have exactly one '### ${heading}' heading, found ${starts.length}`);

  const body: string[] = [];
  const blocks: string[][] = [];
  let open: string[] | null = null;
  for (const line of lines.slice(starts[0] + 1)) {
    if (open === null && /^#{1,3} /.test(line)) break;
    body.push(line);
    if (open === null && /^```[\w-]*$/.test(line)) open = [];
    else if (open !== null && line === "```") {
      blocks.push(open);
      open = null;
    } else if (open !== null) open.push(line);
  }
  if (open !== null) throw new Error(`README section '${heading}' ends inside an unclosed code fence`);
  if (blocks.length !== expected) {
    throw new Error(`README section '${heading}' has ${blocks.length} fenced code block(s), expected ${expected}`);
  }
  return { text: [lines[starts[0]], ...body].join("\n"), blocks: blocks.map((b) => `${b.join("\n")}\n`) };
}

describe("install -> update -> uninstall lifecycle", () => {
  let root: string;
  let fakeHome: string;
  let marrowHome: string;
  let originDir: string;
  let seedDir: string;
  let gitConfigGlobal: string;
  let shimDir: string;

  async function withFixtureEnv<T>(home: string, extra: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
    return withEnv(
      {
        HOME: home,
        MARROW_HOME: marrowHome,
        GIT_CONFIG_GLOBAL: gitConfigGlobal,
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        ...extra,
      },
      fn,
    );
  }

  // A full, runnable copy of the tool's current source — needed because this
  // suite spawns the real bin/marrow as a subprocess, not through in-process
  // command functions. version distinguishes fixture generations from the
  // real package.json's value and from each other (v1 vs v2).
  async function seedToolContent(dir: string, version: string): Promise<void> {
    await rm(path.join(dir, "src"), { recursive: true, force: true });
    await cp(path.join(REAL_TOOL_ROOT, "src"), path.join(dir, "src"), { recursive: true });
    await mkdir(path.join(dir, "bin"), { recursive: true });
    for (const name of ["marrow", "install", "setup", "uninstall"]) {
      await cp(path.join(REAL_TOOL_ROOT, "bin", name), path.join(dir, "bin", name));
      await chmod(path.join(dir, "bin", name), 0o755);
    }
    await rm(path.join(dir, "templates"), { recursive: true, force: true });
    await cp(path.join(REAL_TOOL_ROOT, "templates"), path.join(dir, "templates"), { recursive: true });
    await cp(path.join(REAL_TOOL_ROOT, "CONVENTION.md"), path.join(dir, "CONVENTION.md"));
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "marrow", version, private: true, type: "module" }, null, 2));
  }

  beforeEach(async () => {
    root = await makeRoot();
    fakeHome = path.join(root, "home");
    await mkdir(fakeHome, { recursive: true });
    marrowHome = path.join(root, "marrow-home");

    originDir = path.join(root, "origin.git");
    await mkdir(originDir, { recursive: true });
    await run("git", ["init", "-q", "--bare", "-b", "main"], originDir);

    seedDir = path.join(root, "seed");
    await run("git", ["clone", "-q", originDir, seedDir], root);
    await setTestIdentity(seedDir);
    await seedToolContent(seedDir, "9.9.9-fixture-v1");
    await git(["add", "-A"], seedDir);
    await git(["commit", "-q", "-m", "v1"], seedDir);
    await git(["push", "-q", "origin", "main"], seedDir);

    gitConfigGlobal = path.join(root, "gitconfig-rewrite");
    await writeFile(gitConfigGlobal, `[url "${originDir}"]\n\tinsteadOf = ${REPO_URL}\n`);

    const realGit = Bun.which("git");
    if (!realGit) throw new Error("git not found on PATH");
    shimDir = path.join(root, "git-shim");
    await mkdir(shimDir, { recursive: true });
    await writeFile(path.join(shimDir, "git"), gitShimScript(realGit));
    await chmod(path.join(shimDir, "git"), 0o755);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("fresh install, no-op reinstall, advance + update, dirty refusal, uninstall preserving the vault", async () => {
    const managedClone = path.join(fakeHome, ".local", "share", "marrow");
    const binMarrow = path.join(fakeHome, ".local", "bin", "marrow");

    // 1. Fresh no-checkout install into a temporary HOME.
    const first = await withFixtureEnv(fakeHome, {}, () => run("bash", [BIN_INSTALL], root));
    expect(first.code).toBe(0);
    expect(existsSync(managedClone)).toBe(true);
    expect(existsSync(binMarrow)).toBe(true);
    expect(existsSync(path.join(marrowHome, "vault.git"))).toBe(true);

    const version1 = await withFixtureEnv(fakeHome, {}, () => run(binMarrow, ["--version"], root));
    expect(version1.stdout).toBe("marrow 9.9.9-fixture-v1");

    // Sentinel proving uninstall preserves real project data under MARROW_HOME.
    const sentinel = path.join(marrowHome, "sentinel.txt");
    await writeFile(sentinel, "keep me\n");

    // 2. A second install with no upstream change.
    const second = await withFixtureEnv(fakeHome, {}, () => run("bash", [BIN_INSTALL], root));
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("already up to date");

    // 3. Advance the fixture remote, then `marrow update`.
    await seedToolContent(seedDir, "9.9.9-fixture-v2");
    await git(["add", "-A"], seedDir);
    await git(["commit", "-q", "-m", "v2"], seedDir);
    await git(["push", "-q", "origin", "main"], seedDir);

    const updated = await withFixtureEnv(fakeHome, {}, () => run(binMarrow, ["update"], root));
    expect(updated.code).toBe(0);
    expect(updated.stdout).toContain("updated");

    // 4. The installed command reports the new fixture version.
    const version2 = await withFixtureEnv(fakeHome, {}, () => run(binMarrow, ["--version"], root));
    expect(version2.stdout).toBe("marrow 9.9.9-fixture-v2");

    // 5. update refuses local changes in the managed clone.
    await writeFile(path.join(managedClone, "dirty.txt"), "uncommitted\n");
    const dirtyUpdate = await withFixtureEnv(fakeHome, {}, () => run(binMarrow, ["update"], root));
    expect(dirtyUpdate.code).toBe(1);
    expect(dirtyUpdate.stderr).toContain("local changes");
    await rm(path.join(managedClone, "dirty.txt"));

    // 6. Leave one fixture project attached so uninstall can enumerate it without
    // mutating it. The project and vault are both inside this test's temp root.
    const attachedPath = path.join(root, "attached", ".agents");
    await mkdir(path.dirname(attachedPath), { recursive: true });
    const attached = await git(["worktree", "add", "--orphan", "-b", "attached", attachedPath], path.join(marrowHome, "vault.git"));
    expect(attached.code).toBe(0);
    await setTestIdentity(attachedPath);
    await git(["commit", "--allow-empty", "-q", "-m", "attached: seed"], attachedPath);

    // 7. Uninstall.
    const uninstalled = await withFixtureEnv(fakeHome, {}, () => run("bash", [BIN_UNINSTALL], root));
    expect(uninstalled.code).toBe(0);
    expect(uninstalled.stdout).toContain("marrow detach 'attached'");
    expect(existsSync(attachedPath)).toBe(true);

    // 8. The managed clone and symlink are removed.
    expect(existsSync(managedClone)).toBe(false);
    expect(existsSync(binMarrow)).toBe(false);

    // 9. A sentinel under temporary MARROW_HOME survives uninstall.
    expect(existsSync(sentinel)).toBe(true);
    expect(await readFile(sentinel, "utf8")).toBe("keep me\n");
    // uninstall never removed anything outside .local/{bin,share}/marrow.
    expect(existsSync(fakeHome)).toBe(true);
  });

  test("setup prints a usable PATH repair when ~/.local/bin is missing, and stays quiet when present", async () => {
    const binDir = path.join(fakeHome, ".local", "bin");
    const elsewhere = path.join(root, "unrelated-cwd");
    await mkdir(elsewhere);

    // ~/.local/bin is absent from the fixture PATH: install succeeds and warns on stderr.
    const missing = await withFixtureEnv(fakeHome, {}, () => run("bash", [BIN_INSTALL], root));
    expect(missing.code).toBe(0);
    expect(missing.stderr).toContain(`${binDir} is not on your PATH`);
    expect(missing.stderr).toContain("~/.zshrc for zsh; ~/.bashrc for interactive bash");
    expect(missing.stderr).toContain("bash login shells read ~/.bash_profile or ~/.profile");
    expect(missing.stderr).toContain("setup does not edit shell files");
    for (const rc of [".zshrc", ".bashrc", ".bash_profile", ".profile"]) expect(existsSync(path.join(fakeHome, rc))).toBe(false);

    const exportLine = missing.stderr.split("\n").map((l) => l.trim()).find((l) => l.startsWith("export PATH="));
    expect(exportLine).toBe('export PATH="$HOME/.local/bin:$PATH"');

    // A controlled PATH: the fixture shim dir, a dir holding only bun and the real git, and the
    // system dirs. A marrow installed on the host (for example /usr/local/bin/marrow) is not on it.
    const tools = path.join(root, "tools");
    await mkdir(tools);
    // The running bun itself: `Bun.which` can return a version-manager shim, which fails under the fixture HOME.
    const git = Bun.which("git");
    if (!git) throw new Error("git not found on the host PATH");
    await symlink(process.execPath, path.join(tools, "bun"));
    await symlink(git, path.join(tools, "git"));
    const controlled = { PATH: `${shimDir}:${tools}:/usr/bin:/bin` };
    const inShell = (script: string) => withFixtureEnv(fakeHome, controlled, () => run("bash", ["-c", script], elsewhere));

    // Before: `marrow` is not found at all.
    const before = await inShell("command -v marrow");
    expect(before.code).not.toBe(0);
    expect(before.stdout).toBe("");

    // After applying the printed line in a fresh shell, marrow resolves and runs from an unrelated cwd.
    const after = await inShell(`${exportLine}\ncommand -v marrow; marrow --version`);
    expect(after.code).toBe(0);
    expect(after.stdout.trim().split("\n")).toEqual([path.join(binDir, "marrow"), "marrow 9.9.9-fixture-v1"]);

    // With ~/.local/bin already on PATH, a re-run emits no repair warning.
    const present = await withFixtureEnv(fakeHome, { PATH: `${binDir}:${shimDir}:${process.env.PATH ?? ""}` }, () => run("bash", [BIN_INSTALL], root));
    expect(present.code).toBe(0);
    expect(present.stderr).not.toContain("not on your PATH");
    expect(present.stderr).not.toContain("export PATH");
  });

  test("README's five-minute local trial runs against a local-only vault with the documented output", async () => {
    const binDir = path.join(fakeHome, ".local", "bin");
    const tmpBase = path.join(root, "trial-tmp");
    await mkdir(tmpBase);
    const installed = await withFixtureEnv(fakeHome, {}, () => run("bash", [BIN_INSTALL], root));
    expect(installed.code).toBe(0);

    // No identity from any source: global config only forbids guessing one.
    const strictConfig = path.join(root, "gitconfig-strict");
    await writeFile(strictConfig, `[user]\n\tuseConfigOnly = true\n[url "${originDir}"]\n\tinsteadOf = ${REPO_URL}\n`);
    const noIdentity = Object.fromEntries(
      ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"].map((k) => [k, undefined]),
    );
    const env = { ...noIdentity, GIT_CONFIG_GLOBAL: strictConfig, TMPDIR: tmpBase, PATH: `${binDir}:${shimDir}:${process.env.PATH ?? ""}` };
    const sh = (script: string) => withFixtureEnv(fakeHome, env, () => run("bash", ["-ec", script], root));

    const identity = await readmeBlocks("Git identity", 1);
    const trial = await readmeBlocks("Five-minute local trial", 1);

    // Without an identity the identity-section attach fails before changing anything. The scratch
    // dir is removed on exit, and nothing else is left under TMPDIR.
    const refused = await sh(
      'refused="$(mktemp -d "$TMPDIR/refused.XXXXXX")"; trap \'rm -rf "$refused"\' EXIT\n' +
        'marrow attach "$refused/marrow-first-try" --id marrow-first-try --dry-run',
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("git has no usable author and committer identity");
    expect(refused.stderr).toContain("config user.name");
    expect(identity.blocks[0]).toContain("config user.name");
    expect(await readdir(tmpBase)).toEqual([]);

    // The caller already uses marrow: MARROW_HOME is set, the vault has an identity and an
    // origin (a disposable local bare repo), and one project branch is pushed to it.
    expect((await sh("marrow init")).code).toBe(0);
    expect((await sh(identity.blocks[0])).code).toBe(0);
    const callerOrigin = path.join(root, "caller-origin.git");
    await mkdir(callerOrigin);
    await run("git", ["init", "-q", "--bare"], callerOrigin);
    const callerVault = path.join(marrowHome, "vault.git");
    await git(["remote", "add", "origin", callerOrigin], callerVault);
    const callerProject = path.join(root, "caller-project");
    await mkdir(callerProject);
    expect((await sh(`marrow attach "${callerProject}" --id caller-project`)).code).toBe(0);
    const refsOf = async (repo: string) => (await git(["for-each-ref", "--format=%(refname) %(objectname)"], repo)).stdout;
    const originRefsBefore = await refsOf(callerOrigin);
    const vaultRefsBefore = await refsOf(callerVault);
    expect(originRefsBefore).toContain("caller-project");

    // The README trial runs as written, with probes inserted: the project path, and a listing
    // of the project dir right after the dry run (the README says the dry run writes nothing
    // there). After the whole block the caller's MARROW_HOME and cwd are reported.
    const script = trial.blocks[0].split("\n");
    const after = (needle: string, insert: string) => {
      const hits = script.flatMap((l, i) => (l.includes(needle) ? [i] : []));
      if (hits.length !== 1) throw new Error(`trial block must have exactly one line containing '${needle}', found ${hits.length}`);
      script.splice(hits[0] + 1, 0, insert);
    };
    after('trial="$base/marrow-first-try"', 'echo "@@trial=$trial"');
    after("--id marrow-first-try --dry-run", 'echo "@@dry-run-end"; ls -A "$trial" > "$base/after-dry-run.txt"');
    script.push('echo "@@home=$MARROW_HOME"; echo "@@cwd=$PWD"; echo "@@base=$base"');
    const ran = await sh(script.join("\n"));
    expect(ran.code).toBe(0);
    const stdout = ran.stdout.replace(/^@@.*(\n|$)/gm, "");
    const project = /^@@trial=(.+)$/m.exec(ran.stdout)?.[1] ?? "";
    expect(path.dirname(path.dirname(project))).toBe(await realpath(tmpBase));
    expect(path.basename(project)).toBe("marrow-first-try");

    // The caller's environment, cwd, origin and vault are untouched.
    expect(/^@@home=(.*)$/m.exec(ran.stdout)?.[1]).toBe(marrowHome);
    expect(/^@@cwd=(.*)$/m.exec(ran.stdout)?.[1]).toBe(await realpath(root));
    expect(await refsOf(callerOrigin)).toBe(originRefsBefore);
    expect(await refsOf(callerVault)).toBe(vaultRefsBefore);
    expect((await git(["branch", "--list", "marrow-first-try"], callerVault)).stdout).toBe("");

    // The trial's vault is under the trial base, local-only, and keeps the branch after detach.
    const trialBase = path.dirname(project);
    const trialVault = path.join(trialBase, "vault", "vault.git");
    expect((await git(["remote"], trialVault)).stdout).toBe("");
    expect((await git(["log", "--format=%s", "marrow-first-try"], trialVault)).stdout).toContain("marrow-first-try: trial: first note");
    expect(trial.text).toContain('git --git-dir "$base/vault/vault.git" log');
    expect(trial.text).toContain('rm -rf "$base"');

    // The dry run printed its plan and created nothing in the project dir; it previews the
    // CLAUDE.md redirect.
    expect(await readFile(path.join(trialBase, "after-dry-run.txt"), "utf8")).toBe("");
    const dryRunOut = ran.stdout.slice(0, ran.stdout.indexOf("@@dry-run-end"));
    expect(`${dryRunOut}\n${ran.stderr}`).toContain("would attach marrow-first-try to marrow");
    expect(dryRunOut).toContain("would add redirect to AGENTS.md");
    expect(trial.text).toContain("without writing");
    const out = `${stdout}\n${ran.stderr}`;

    // Strings the README quotes must appear in the actual output; wrapping in the README
    // is collapsed before comparing.
    const documented = [
      "1 uncommitted change, not pushed",
      "marrow-first-try: committed (1 change(s))",
      "vault: not pushed (no origin configured)",
      "push: skipped (no origin)",
      "WARN  no 'origin' remote configured",
      "doctor: OK (1 warning)",
    ];
    const readmeText = trial.text.replace(/\s+/g, " ");
    for (const text of documented) {
      expect(out).toContain(text);
      expect(readmeText).toContain(text.replace(/\s+/g, " "));
    }
    for (const text of ["would attach marrow-first-try to marrow", "plan: create new .agents", "attached marrow-first-try to marrow", "marrow did not commit these project files."]) {
      expect(out).toContain(text);
    }
    expect(trial.text).toContain("@no-HEAD + no commits yet");

    // The final two commands: README.md and current-state.md (no .git pointer), then the note.
    // `ls -A` ordering depends on the locale, so the two names are sorted.
    // The trial vault's branch log follows (4 subjects, documented in the README).
    const lines = stdout.trimEnd().split("\n");
    expect(lines.at(-1)).toBe("marrow-first-try: init via marrow attach");
    expect(lines.slice(-7, -5).sort()).toEqual(["README.md", "current-state.md"]);
    expect(lines.at(-5)).toBe("- first trial note");
    expect(lines.slice(-4, -1)).toEqual([
      "marrow-first-try: detach from marrow",
      "marrow-first-try: trial: first note",
      "marrow-first-try: record marrow .agents note version",
    ]);

    expect(existsSync(path.join(project, ".agents", ".git"))).toBe(false);
    expect(await readFile(path.join(project, ".agents", "current-state.md"), "utf8")).toContain("(@no-HEAD + no commits yet)");
    for (const name of [".gitignore", "AGENTS.md", "CLAUDE.md", ".codex/config.toml", ".claude/settings.json"]) {
      expect(existsSync(path.join(project, name))).toBe(true);
    }
  });

  test("validates physical paths when the temporary home is reached through a symlink", async () => {
    const realHomeTarget = path.join(root, "real-home");
    await mkdir(realHomeTarget, { recursive: true });
    const symlinkedHome = path.join(root, "symlinked-home");
    await run("ln", ["-s", realHomeTarget, symlinkedHome], root);

    const managedViaRealPath = path.join(realHomeTarget, ".local", "share", "marrow");
    const binMarrowViaRealPath = path.join(realHomeTarget, ".local", "bin", "marrow");

    const installed = await withFixtureEnv(symlinkedHome, {}, () => run("bash", [BIN_INSTALL], root));
    expect(installed.code).toBe(0);
    // bin/setup resolves its own location with `cd -P` before writing the
    // symlink target, so both the clone and the marrow symlink land at the
    // physically resolved path, not the symlinked-HOME-based one.
    expect(existsSync(managedViaRealPath)).toBe(true);
    expect(existsSync(binMarrowViaRealPath)).toBe(true);

    const version = await withFixtureEnv(symlinkedHome, {}, () => run(binMarrowViaRealPath, ["--version"], root));
    expect(version.stdout).toBe("marrow 9.9.9-fixture-v1");

    const uninstalled = await withFixtureEnv(symlinkedHome, {}, () => run("bash", [BIN_UNINSTALL], root));
    expect(uninstalled.code).toBe(0);
    expect(existsSync(managedViaRealPath)).toBe(false);
    expect(existsSync(binMarrowViaRealPath)).toBe(false);
    // Nothing outside the fixture root was touched — the root itself, and
    // the (now-empty-of-marrow) real home, are both still present.
    expect(existsSync(root)).toBe(true);
    expect(existsSync(realHomeTarget)).toBe(true);
  });

  test("continues when attached-project enumeration cannot run", async () => {
    const vault = path.join(marrowHome, "vault.git");
    await mkdir(vault, { recursive: true });
    await writeFile(path.join(vault, "HEAD"), "not a git repository\n");
    const emptyPath = path.join(root, "empty-path");
    await mkdir(emptyPath);
    const bash = Bun.which("bash");
    if (!bash) throw new Error("bash not found on PATH");

    const uninstalled = await withFixtureEnv(fakeHome, { PATH: emptyPath }, () => run(bash, [BIN_UNINSTALL], root));

    expect(uninstalled.code).toBe(0);
    expect(uninstalled.stdout).toContain("nothing to remove");
    expect(uninstalled.stdout).toContain(`vault left in place at ${marrowHome}`);
    expect(existsSync(vault)).toBe(true);
  });

  describe("uninstall deletion boundary", () => {
    async function installed(): Promise<{ checkout: string; link: string }> {
      const res = await withFixtureEnv(fakeHome, {}, () => run("bash", [BIN_INSTALL], root));
      expect(res.code).toBe(0);
      return {
        checkout: path.join(fakeHome, ".local", "share", "marrow"),
        link: path.join(fakeHome, ".local", "bin", "marrow"),
      };
    }

    async function expectRefusal(vaultEnv: string, sentinel: string, checkout: string, link: string): Promise<void> {
      const out = await withFixtureEnv(fakeHome, { MARROW_HOME: vaultEnv }, () => run("bash", [BIN_UNINSTALL], root));
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("refusing");
      expect(out.stderr).toContain("MARROW_HOME");
      expect(existsSync(link)).toBe(true);
      expect(existsSync(path.join(checkout, ".git"))).toBe(true);
      expect(existsSync(sentinel)).toBe(true);
    }

    test("refuses a vault at the checkout root", async () => {
      const { checkout, link } = await installed();
      const sentinel = path.join(checkout, "sentinel");
      await writeFile(sentinel, "keep\n");
      await expectRefusal(checkout, sentinel, checkout, link);
    });

    test("refuses a vault below the checkout, existing or not yet created", async () => {
      const { checkout, link } = await installed();
      const below = path.join(checkout, "data", "vault");
      await mkdir(below, { recursive: true });
      const sentinel = path.join(below, "sentinel");
      await writeFile(sentinel, "keep\n");
      await expectRefusal(below, sentinel, checkout, link);
      // Not yet created: nearest existing ancestor is inside the checkout.
      await expectRefusal(path.join(checkout, "future", "vault"), sentinel, checkout, link);
    });

    test("refuses a vault reached through a symlink into the checkout", async () => {
      const { checkout, link } = await installed();
      const sentinel = path.join(checkout, "sentinel");
      await writeFile(sentinel, "keep\n");
      const alias = path.join(root, "alias");
      await run("ln", ["-s", checkout, alias], root);
      await expectRefusal(alias, sentinel, checkout, link);
      await expectRefusal(path.join(alias, "not-yet"), sentinel, checkout, link);
    });

    test("refuses a vault written with .. components that lands inside the checkout", async () => {
      const { checkout, link } = await installed();
      const sentinel = path.join(checkout, "sentinel");
      await writeFile(sentinel, "keep\n");
      await mkdir(path.join(root, "elsewhere"), { recursive: true });
      await expectRefusal(`${root}/elsewhere/../home/.local/share/marrow/./`, sentinel, checkout, link);
    });

    test("refuses when the boundary cannot be checked (.. past a missing directory)", async () => {
      const { checkout, link } = await installed();
      const sentinel = path.join(checkout, "sentinel");
      await writeFile(sentinel, "keep\n");
      await expectRefusal(`${root}/missing/../home`, sentinel, checkout, link);
    });

    test("refuses a relative vault inside the checkout even when CDPATH is set", async () => {
      const { checkout, link } = await installed();
      const sentinel = path.join(checkout, "sentinel");
      await writeFile(sentinel, "keep\n");
      const parent = path.dirname(checkout);
      const out = await withFixtureEnv(fakeHome, { MARROW_HOME: "marrow/data", CDPATH: parent }, () =>
        run("bash", [BIN_UNINSTALL], parent),
      );
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("refusing");
      expect(existsSync(link)).toBe(true);
      expect(existsSync(path.join(checkout, ".git"))).toBe(true);
      expect(existsSync(sentinel)).toBe(true);
    });

    test("refuses a vault whose vault.git is a symlink into the checkout", async () => {
      const { checkout, link } = await installed();
      const inner = path.join(checkout, "data", "vault.git");
      await mkdir(inner, { recursive: true });
      const sentinel = path.join(inner, "sentinel");
      await writeFile(sentinel, "keep\n");
      const home = path.join(root, "outer-vault");
      await mkdir(home, { recursive: true });
      await run("ln", ["-s", inner, path.join(home, "vault.git")], root);
      await expectRefusal(home, sentinel, checkout, link);
    });

    test("refuses a case-variant spelling of the checkout where the filesystem is case-insensitive", async () => {
      const { checkout, link } = await installed();
      const probe = path.join(root, "CaseProbe");
      await mkdir(probe, { recursive: true });
      if (!existsSync(path.join(root, "caseprobe"))) return; // case-sensitive filesystem: nothing to check
      const sentinel = path.join(checkout, "sentinel");
      await writeFile(sentinel, "keep\n");
      const variant = checkout.replace(`${path.sep}marrow`, `${path.sep}MARROW`);
      expect(variant).not.toBe(checkout);
      await expectRefusal(variant, sentinel, checkout, link);
      await expectRefusal(path.join(variant, "future", "vault"), sentinel, checkout, link);
    });

    test("an external vault sharing the checkout's name prefix survives uninstall", async () => {
      const { checkout, link } = await installed();
      const vault = `${checkout}-vault`;
      await mkdir(vault, { recursive: true });
      const sentinel = path.join(vault, "sentinel");
      await writeFile(sentinel, "keep\n");
      const out = await withFixtureEnv(fakeHome, { MARROW_HOME: vault }, () => run("bash", [BIN_UNINSTALL], root));
      expect(out.code).toBe(0);
      expect(existsSync(checkout)).toBe(false);
      expect(existsSync(link)).toBe(false);
      expect(existsSync(sentinel)).toBe(true);
    });
  });
});
