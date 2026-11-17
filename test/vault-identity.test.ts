import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { attachCommand } from "../src/commands/attach";
import { doctorCommand } from "../src/commands/doctor";
import { syncCommand } from "../src/commands/sync";
import { git, listProjectWorktrees, vaultDir } from "../src/git";
import { failedIdentityRoles } from "../src/vault-identity";
import { addUnattachedBranch, installMarrowOnPath, makeFixture, makeProjectRepo, setTestIdentity, type Fixture } from "./fixtures";
import { captureLogs, listFilesRecursive } from "./helpers";

const IDENTITY_ENV = [
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "EMAIL", "XDG_CONFIG_HOME", "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
] as const;
const SECRET_NAME = "Zed Secret";
const SECRET_EMAIL = "zed.secret@example.invalid";

// Gives the process an isolated git environment: global config is a fixture file that
// sets user.useConfigOnly (so git never guesses a name/email from the host), the system
// config is off, and every identity-bearing or config-injecting variable is unset
// (including all numbered GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n). Returns a restorer that
// puts every touched variable back; beforeEach/afterEach below call it for each test.
async function isolateGit(fx: Fixture): Promise<() => void> {
  const globalConfig = path.join(fx.root, "global-gitconfig");
  await Bun.write(globalConfig, "[user]\n\tuseConfigOnly = true\n");
  const overrides: Record<string, string | undefined> = {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: fx.root,
  };
  for (const key of IDENTITY_ENV) overrides[key] = undefined;
  for (const key of Object.keys(process.env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) overrides[key] = undefined;
  }
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function setEnv(values: Record<string, string>): () => void {
  const previous = Object.keys(values).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, values);
  return () => {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

async function clearVaultIdentity(fx: Fixture): Promise<void> {
  const vault = vaultDir(fx.marrowHome);
  await git(["config", "--unset", "user.name"], vault);
  await git(["config", "--unset", "user.email"], vault);
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of await listFilesRecursive(dir)) out[rel] = await readFile(path.join(dir, rel), "utf8");
  return out;
}

async function vaultBranches(fx: Fixture): Promise<string> {
  return (await git(["for-each-ref", "--format=%(refname)"], vaultDir(fx.marrowHome))).stdout;
}

async function plainRepo(fx: Fixture, name: string): Promise<string> {
  const dir = path.join(fx.projectsRoot, name);
  await mkdir(dir, { recursive: true });
  await git(["init", "-q", "-b", "main"], dir);
  await setTestIdentity(dir);
  await Bun.write(path.join(dir, "README.md"), "# parent\n");
  await git(["add", "-A"], dir);
  await git(["commit", "-q", "-m", "init"], dir);
  return dir;
}

describe("vault git identity preflight", () => {
  let fx: Fixture;
  let restoreEnv: () => void;
  let restoreExtra: (() => void) | null = null;

  beforeEach(async () => {
    fx = await makeFixture({ vaultIdentity: false });
    restoreEnv = await isolateGit(fx);
  });

  afterEach(async () => {
    restoreExtra?.();
    restoreExtra = null;
    restoreEnv();
    await fx.cleanup();
  });

  function expectIdentityError(errLines: string[], roles = "author and committer"): void {
    const text = errLines.join("\n");
    const vault = vaultDir(fx.marrowHome);
    expect(text).toContain(`no usable ${roles} identity`);
    expect(text).toContain(vault);
    expect(text).toContain(`git -C '${vault}' config user.name`);
    expect(text).toContain(`git -C '${vault}' config user.email`);
    expect(text).toContain("no project files, branches or worktrees were changed");
    expect(text).not.toContain("nothing was changed");
    expect(text).toContain("does not apply");
    expect(text).not.toMatch(/delete|discard|git branch|rm /i);
  }

  describe("inspection", () => {
    test("reports both roles with no identity anywhere, and none with a vault identity", async () => {
      const vault = vaultDir(fx.marrowHome);
      expect(await failedIdentityRoles(vault)).toEqual(["author", "committer"]);
      await setTestIdentity(vault);
      expect(await failedIdentityRoles(vault)).toEqual([]);
    });

    test("committer-only environment identity leaves author failing", async () => {
      restoreExtra = setEnv({ GIT_COMMITTER_NAME: SECRET_NAME, GIT_COMMITTER_EMAIL: SECRET_EMAIL });
      expect(await failedIdentityRoles(vaultDir(fx.marrowHome))).toEqual(["author"]);
    });

    test("author-only environment identity leaves committer failing", async () => {
      restoreExtra = setEnv({ GIT_AUTHOR_NAME: SECRET_NAME, GIT_AUTHOR_EMAIL: SECRET_EMAIL });
      expect(await failedIdentityRoles(vaultDir(fx.marrowHome))).toEqual(["committer"]);
    });

    test("both environment identities pass without any git user config", async () => {
      restoreExtra = setEnv({
        GIT_AUTHOR_NAME: SECRET_NAME, GIT_AUTHOR_EMAIL: SECRET_EMAIL,
        GIT_COMMITTER_NAME: SECRET_NAME, GIT_COMMITTER_EMAIL: SECRET_EMAIL,
      });
      expect(await failedIdentityRoles(vaultDir(fx.marrowHome))).toEqual([]);
    });

    test("the parent project's identity is not used for the vault", async () => {
      const project = await plainRepo(fx, "parent");
      expect((await git(["var", "GIT_AUTHOR_IDENT"], project)).code).toBe(0);
      expect(await failedIdentityRoles(vaultDir(fx.marrowHome))).toEqual(["author", "committer"]);
    });
  });

  describe("attach: fresh create", () => {
    test.each([false, true])("nonexistent path fails before creating anything (dryRun=%p)", async (dryRun) => {
      const target = path.join(fx.projectsRoot, "fresh");
      const { code, errLines, outLines } = await captureLogs(() =>
        attachCommand(target, { id: "local/fresh", dryRun }, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(1);
      expectIdentityError(errLines);
      expect(outLines).toEqual([]);
      expect(existsSync(target)).toBe(false);
      expect(await vaultBranches(fx)).toBe("");
      expect(await listProjectWorktrees(vaultDir(fx.marrowHome))).toEqual([]);
    });

    test.each([false, true])("existing git repo gets no ignore rule, branch or worktree (dryRun=%p)", async (dryRun) => {
      const project = await plainRepo(fx, "plain");
      const before = await snapshot(project);
      const { code, errLines } = await captureLogs(() =>
        attachCommand(project, { id: "local/plain", dryRun }, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(1);
      expectIdentityError(errLines);
      expect(await snapshot(project)).toEqual(before);
      expect(existsSync(path.join(project, ".gitignore"))).toBe(false);
      expect(existsSync(path.join(project, ".agents"))).toBe(false);
      expect(existsSync(path.join(project, ".claude"))).toBe(false);
      expect(await vaultBranches(fx)).toBe("");
      expect(await listProjectWorktrees(vaultDir(fx.marrowHome))).toEqual([]);
    });
  });

  describe("attach: adoption", () => {
    test.each([false, true])("fails before backup, rename or project edits, even when the parent has its own identity (dryRun=%p)", async (dryRun) => {
      const project = await makeProjectRepo(fx, "alpha", "untracked");
      expect((await git(["var", "GIT_COMMITTER_IDENT"], project)).code).toBe(0);
      const agents = path.join(project, ".agents");
      const before = await snapshot(agents);
      const projectBefore = await snapshot(project);
      const { code, errLines } = await captureLogs(() => attachCommand(project, { dryRun }, fx.marrowHome, fx.toolRoot));

      expect(code).toBe(1);
      expectIdentityError(errLines);
      expect(await snapshot(agents)).toEqual(before);
      expect(await snapshot(project)).toEqual(projectBefore);
      expect(existsSync(path.join(fx.marrowHome, "backups"))).toBe(false);
      expect(existsSync(`${agents}.pre-marrow`)).toBe(false);
      expect(existsSync(path.join(agents, ".git"))).toBe(false);
      expect(existsSync(path.join(project, ".gitignore"))).toBe(false);
      expect(await vaultBranches(fx)).toBe("");
    });
  });

  describe("attach: existing attachments", () => {
    test("reattach of an unattached branch fails without a worktree or project edits", async () => {
      await setTestIdentity(vaultDir(fx.marrowHome));
      await addUnattachedBranch(fx, "beta");
      await clearVaultIdentity(fx);
      const project = path.join(fx.projectsRoot, "beta");
      const before = await snapshot(project);

      for (const dryRun of [false, true]) {
        const { code, errLines } = await captureLogs(() => attachCommand(project, { id: "beta", dryRun }, fx.marrowHome, fx.toolRoot));
        expect(code).toBe(1);
        expectIdentityError(errLines);
      }
      expect(existsSync(path.join(project, ".agents"))).toBe(false);
      expect(await snapshot(project)).toEqual(before);
      expect(await listProjectWorktrees(vaultDir(fx.marrowHome))).toEqual([]);
    });

    test("already-attached project fails without touching files or parent settings", async () => {
      await setTestIdentity(vaultDir(fx.marrowHome));
      const project = await makeProjectRepo(fx, "gamma", "ignored");
      expect((await captureLogs(() => attachCommand(project, {}, fx.marrowHome, fx.toolRoot))).code).toBe(0);
      await clearVaultIdentity(fx);
      // Remove parent settings and the working-memory file so a passing attach would recreate them.
      await rm(path.join(project, ".claude"), { recursive: true, force: true });
      await rm(path.join(project, ".agents", "current-state.md"));
      const agents = path.join(project, ".agents");
      const before = await snapshot(project);
      const head = (await git(["rev-parse", "HEAD"], agents)).stdout;

      for (const dryRun of [false, true]) {
        const { code, errLines } = await captureLogs(() => attachCommand(project, { dryRun }, fx.marrowHome, fx.toolRoot));
        expect(code).toBe(1);
        expectIdentityError(errLines);
      }
      expect(await snapshot(project)).toEqual(before);
      expect(existsSync(path.join(project, ".claude"))).toBe(false);
      expect((await git(["rev-parse", "HEAD"], agents)).stdout).toBe(head);
    });
  });

  describe("attach: invalid targets keep their own error", () => {
    test("a missing path without --id is not masked", async () => {
      const { code, errLines } = await captureLogs(() =>
        attachCommand(path.join(fx.projectsRoot, "nowhere"), {}, fx.marrowHome, fx.toolRoot),
      );
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("does not exist");
      expect(errLines.join("\n")).not.toContain("identity");
    });

    test("a tracked .agents is not masked", async () => {
      const project = await makeProjectRepo(fx, "tracked", "tracked");
      const { code, errLines } = await captureLogs(() => attachCommand(project, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("git rm -r --cached .agents");
      expect(errLines.join("\n")).not.toContain("identity");
    });

    test("an invalid id is not masked", async () => {
      const project = await plainRepo(fx, "badid");
      const { code, errLines } = await captureLogs(() => attachCommand(project, { id: "Bad Id" }, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expect(errLines.join("\n")).toContain("invalid project id");
    });
  });

  describe("attach: usable identities", () => {
    test("a vault-local identity passes", async () => {
      await setTestIdentity(vaultDir(fx.marrowHome));
      const project = await makeProjectRepo(fx, "alpha", "ignored");
      const { code } = await captureLogs(() => attachCommand(project, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
    });

    test("environment author and committer identities pass, and no identity value is printed", async () => {
      restoreExtra = setEnv({
        GIT_AUTHOR_NAME: SECRET_NAME, GIT_AUTHOR_EMAIL: SECRET_EMAIL,
        GIT_COMMITTER_NAME: SECRET_NAME, GIT_COMMITTER_EMAIL: SECRET_EMAIL,
      });
      const project = await makeProjectRepo(fx, "alpha", "ignored");
      const { code, outLines, errLines } = await captureLogs(() => attachCommand(project, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(0);
      expect([...outLines, ...errLines].join("\n")).not.toContain(SECRET_EMAIL);
    });

    test.each([
      ["author", { GIT_COMMITTER_NAME: SECRET_NAME, GIT_COMMITTER_EMAIL: SECRET_EMAIL }],
      ["committer", { GIT_AUTHOR_NAME: SECRET_NAME, GIT_AUTHOR_EMAIL: SECRET_EMAIL }],
    ])("a failing %s alone is named, without printing the other identity", async (role, env) => {
      restoreExtra = setEnv(env);
      const project = await makeProjectRepo(fx, "alpha", "untracked");
      const { code, errLines, outLines } = await captureLogs(() => attachCommand(project, {}, fx.marrowHome, fx.toolRoot));
      expect(code).toBe(1);
      expectIdentityError(errLines, role);
      expect(errLines.join("\n")).not.toContain(role === "author" ? "committer identity" : "author identity");
      const printed = [...outLines, ...errLines].join("\n");
      expect(printed).not.toContain(SECRET_NAME);
      expect(printed).not.toContain(SECRET_EMAIL);
      expect(existsSync(path.join(project, ".agents", ".git"))).toBe(false);
    });
  });

  describe("doctor", () => {
    test("FAILs on a missing identity, names the vault and writes no commit", async () => {
      const restorePath = await installMarrowOnPath(fx);
      try {
        const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
        const fail = outLines.find((l) => l.startsWith("FAIL"));
        expect(fail).toContain("no usable author and committer identity");
        expect(fail).toContain(vaultDir(fx.marrowHome));
        expect(fail).toContain("project git config does not apply");
        expect(code).toBe(1);
        expect(await vaultBranches(fx)).toBe("");
        const count = await git(["rev-list", "--all", "--count"], vaultDir(fx.marrowHome));
        expect(count.stdout).toBe("0");
      } finally {
        restorePath();
      }
    });

    test("an empty vault with a usable identity is healthy apart from the no-origin WARN", async () => {
      const vault = vaultDir(fx.marrowHome);
      await setTestIdentity(vault);
      await git(["remote", "remove", "origin"], vault);
      const restorePath = await installMarrowOnPath(fx);
      try {
        const { code, outLines } = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
        expect(outLines).toContain("OK    git author and committer identity usable in the vault");
        expect(outLines.filter((l) => l.startsWith("WARN"))).toEqual(["WARN  no 'origin' remote configured"]);
        expect(outLines.some((l) => l.startsWith("FAIL"))).toBe(false);
        expect(outLines.at(-1)).toBe("doctor: OK (1 warning)");
        expect(code).toBe(0);
        expect(await vaultBranches(fx)).toBe("");
      } finally {
        restorePath();
      }
    });
  });

  describe("recovery of an attachment left uncommitted by an earlier failure", () => {
    test("configure the vault identity, run scoped sync, rerun attach", async () => {
      const vault = vaultDir(fx.marrowHome);
      // Reproduce the original failure with the real code: a pre-commit hook makes the
      // attach commit fail after the worktree and files exist.
      await setTestIdentity(vault);
      await mkdir(path.join(vault, "hooks"), { recursive: true });
      const hook = path.join(vault, "hooks", "pre-commit");
      await Bun.write(hook, "#!/bin/sh\nexit 1\n");
      await chmod(hook, 0o755);
      // Resolved so the not-yet-existing path matches git's own spelling (macOS /var vs /private/var).
      const project = path.join(await realpath(fx.projectsRoot), "recover");
      const agents = path.join(project, ".agents");
      const failed = await captureLogs(() => attachCommand(project, { id: "local/recover" }, fx.marrowHome, fx.toolRoot));
      expect(failed.code).toBe(1);
      expect(failed.errLines.join("\n")).toContain("commit failed");
      await rm(hook);
      await clearVaultIdentity(fx);
      // Retained, uncommitted files, plus a note written by hand.
      await Bun.write(path.join(agents, "notes.md"), "keep me\n");
      const retained = await snapshot(agents);
      expect(Object.keys(retained)).toContain("README.md");
      expect((await git(["rev-parse", "--verify", "--quiet", "HEAD"], agents)).code).not.toBe(0);

      // Without an identity the rerun stops before changing anything.
      const blocked = await captureLogs(() => attachCommand(project, { id: "local/recover" }, fx.marrowHome, fx.toolRoot));
      expect(blocked.code).toBe(1);
      expectIdentityError(blocked.errLines);
      expect(await snapshot(agents)).toEqual(retained);

      // 1. configure the vault identity
      await setTestIdentity(vault);
      // 2. scoped sync commits the retained files
      const synced = await captureLogs(() => syncCommand(["local/recover"], { message: "recover attach" }, fx.marrowHome));
      expect(synced.code).toBe(0);
      expect(await snapshot(agents)).toEqual(retained);
      expect((await git(["status", "--porcelain"], agents)).stdout).toBe("");
      expect((await git(["show", "HEAD:notes.md"], agents)).stdout).toBe("keep me");
      // 3. rerun attach with the original path and id
      const finished = await captureLogs(() => attachCommand(project, { id: "local/recover" }, fx.marrowHome, fx.toolRoot));
      expect(finished.code).toBe(0);
      expect(finished.outLines.join("\n")).toContain("is already managed by marrow");

      expect(await readFile(path.join(agents, "notes.md"), "utf8")).toBe("keep me\n");
      expect((await git(["status", "--porcelain"], agents)).stdout).toBe("");
      expect(existsSync(path.join(project, ".claude", "settings.json"))).toBe(true);
      expect(await readFile(path.join(project, "AGENTS.md"), "utf8")).toContain(".agents");
      const restorePath = await installMarrowOnPath(fx);
      try {
        const doctor = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot));
        expect(doctor.outLines.some((l) => l.startsWith("FAIL"))).toBe(false);
      } finally {
        restorePath();
      }
    });
  });
});
