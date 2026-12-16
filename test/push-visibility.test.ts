// Evaluation fixtures for pre-push visibility checks. Pass 1 pins what the built-in push
// paths (sync, attach, doctor) do today for each visibility case. Pass 2 simulates a
// hypothetical pre-push check in this harness only; nothing here changes src/.
//
// The fake `gh` models `gh repo view` as inspecting the repository named by the vault's
// FETCH url for `origin` (it runs `git remote get-url origin`). That is an assumption about
// real gh; it is not verified here. No network and no real GitHub are involved.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { attachCommand } from "../src/commands/attach";
import { doctorCommand } from "../src/commands/doctor";
import { syncCommand } from "../src/commands/sync";
import { dirtyCount, git, vaultDir } from "../src/git";
import { verifyPrivateVisibility, type VisibilityResult } from "../src/remote";
import { addProjectWorktree, installMarrowOnPath, makeFixture, makeProjectRepo, type Fixture } from "./fixtures";
import { captureLogs } from "./helpers";

type Case = "private" | "public" | "internal" | "unknown" | "missing-gh" | "pushurl" | "pushInsteadOf";
const CASES: Case[] = ["private", "public", "internal", "unknown", "missing-gh", "pushurl", "pushInsteadOf"];

interface Env {
  fx: Fixture;
  vault: string;
  ghDir: string;
  ghLog: string;
  publicBare: string; // where a mismatched push URL really sends data
  restoreMarrow: () => void;
}

const ORIGINAL_PATH = process.env.PATH;

async function bare(dir: string): Promise<void> {
  await git(["init", "-q", "--bare", "-b", "main", dir], path.dirname(dir));
}

async function setupEnv(c: Case): Promise<Env> {
  const fx = await makeFixture();
  const vault = vaultDir(fx.marrowHome);
  const publicBare = path.join(fx.root, "public.git");
  await bare(publicBare);
  const ghDir = path.join(fx.root, "gh-fake");
  const ghLog = path.join(ghDir, "gh.log");
  await mkdir(ghDir, { recursive: true });
  // Visibility is looked up by the basename of the fetch URL: vis-<name> files.
  await Bun.write(path.join(ghDir, "gh"), `#!/usr/bin/env bash
echo "cwd=$(pwd) $*" >> "${ghLog}"
if [ -e "${ghDir}/error" ]; then echo "HTTP 502: fake outage" >&2; exit 1; fi
u=$(git remote get-url origin) || exit 1
cat "${ghDir}/vis-$(basename "$u" .git)"
`);
  await chmod(path.join(ghDir, "gh"), 0o755);
  const vis = (c === "public" ? "PUBLIC" : c === "internal" ? "INTERNAL" : "PRIVATE") + "\n";
  await Bun.write(path.join(ghDir, "vis-origin"), vis);
  await Bun.write(path.join(ghDir, "vis-public"), "PUBLIC\n");
  if (c === "unknown") await Bun.write(path.join(ghDir, "error"), "1");
  await Bun.write(ghLog, "");

  const restoreMarrow = await installMarrowOnPath(fx);
  try {
  if (c === "missing-gh") {
    const only = path.join(fx.root, "path-git-only");
    await mkdir(only, { recursive: true });
    // git for pushes, tar and gzip for attach's backup step; gh deliberately absent.
    for (const tool of ["git", "tar", "gzip"]) await symlink(Bun.which(tool) as string, path.join(only, tool));
    process.env.PATH = only;
  } else {
    process.env.PATH = `${ghDir}:${process.env.PATH}`;
  }
  } catch (e) {
    restoreMarrow();
    process.env.PATH = ORIGINAL_PATH;
    throw e;
  }
  return { fx, vault, ghDir, ghLog, publicBare, restoreMarrow };
}

async function divertPush(env: Env, c: Case): Promise<void> {
  if (c === "pushurl") await git(["config", "remote.origin.pushurl", env.publicBare], env.vault);
  if (c === "pushInsteadOf") await git(["config", `url.${env.publicBare}.pushInsteadOf`, env.fx.bareOrigin], env.vault);
}

const ghCalls = async (env: Env) => (await Bun.file(env.ghLog).text()).split("\n").filter(Boolean).length;
const heads = async (bareDir: string) => (await git(["for-each-ref", "--format=%(refname:short)", "refs/heads/"], bareDir)).stdout.split("\n").filter(Boolean);
const rev = async (dir: string, ref: string) => (await git(["rev-parse", "--verify", "-q", ref], dir)).stdout;

interface Row { pass: number; case: string; what: string; code: number | string; detail: string }
const rows: Row[] = [];
const note = (r: Row) => rows.push(r);

describe("push visibility evaluation", () => {
  let env: Env | null = null;
  afterEach(async () => {
    process.env.PATH = ORIGINAL_PATH;
    if (env) { env.restoreMarrow(); process.env.PATH = ORIGINAL_PATH; await env.fx.cleanup(); env = null; }
  });

  // PASS 1: current behavior through sync, attach, doctor.
  describe("pass 1: current behavior", () => {
    for (const c of CASES) {
      test(`${c}: sync pushes, attach pushes, doctor reports`, async () => {
        env = await setupEnv(c);
        const { fx, vault } = env;
        const agentsPath = await addProjectWorktree(fx, "alpha");
        await divertPush(env, c);

        // sync
        await Bun.write(path.join(agentsPath, "note.md"), "note\n");
        const sync = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
        const head = await rev(agentsPath, "HEAD");
        const dest = c === "pushurl" || c === "pushInsteadOf" ? env.publicBare : fx.bareOrigin;
        expect(sync.code).toBe(0);
        expect(sync.outLines).toContain("push: ok");
        expect(await rev(dest, "alpha")).toBe(head);
        if (dest !== fx.bareOrigin) expect(await rev(fx.bareOrigin, "alpha")).not.toBe(head);
        expect(await ghCalls(env)).toBe(0); // sync never calls gh today
        note({ pass: 1, case: c, what: "sync", code: sync.code, detail: `push: ok; head landed in ${path.basename(dest)}; gh calls=0` });

        // attach (from the vault's perspective: git push -u origin beta)
        const projectDir = await makeProjectRepo(fx, "beta", "ignored");
        const attach = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
        expect(attach.errLines.join("\n")).toBe("");
        expect(attach.code).toBe(0);
        expect(attach.outLines).toContain("vault: pushed origin/beta");
        expect(await heads(dest)).toContain("beta");
        expect(await ghCalls(env)).toBe(0);
        note({ pass: 1, case: c, what: "attach", code: attach.code, detail: `vault: pushed origin/beta; beta landed in ${path.basename(dest)}; gh calls=0` });

        // doctor
        const doc = await captureLogs(() => doctorCommand(fx.marrowHome, fx.toolRoot, { verbose: true }));
        const line = doc.outLines.find((l) => /visibility|PRIVATE|gh /.test(l)) ?? "(no visibility line)";
        const calls = await ghCalls(env);
        note({ pass: 1, case: c, what: "doctor", code: doc.code, detail: `${line}; gh calls=${calls}` });
        if (c === "private" || c === "pushurl" || c === "pushInsteadOf") {
          expect(doc.code).toBe(0);
          expect(line).toContain("origin is PRIVATE");
        } else if (c === "public" || c === "internal") {
          expect(doc.code).toBe(1);
          expect(line).toContain(`origin visibility is ${c.toUpperCase()}, expected PRIVATE`);
        } else if (c === "unknown") {
          expect(doc.code).toBe(0);
          expect(line).toContain("could not determine origin visibility via gh");
        } else {
          expect(doc.code).toBe(0);
          expect(line).toContain("gh not available; skipped origin visibility check");
        }
        expect(calls).toBe(c === "missing-gh" ? 0 : 1);
        void vault;
      });
    }
  });

  // PASS 2: hypothetical pre-push check, simulated here. Blocks or warns before push.
  describe("pass 2: simulated pre-push check", () => {
    // strict policy: block on anything but PRIVATE (including unknown and missing gh).
    // lenient policy: block on public/internal, warn on unknown/missing gh.
    // pushurl-aware: additionally block if the effective push URL differs from the fetch URL.
    async function simulate(env: Env) {
      const strict = await verifyPrivateVisibility(env.vault, true);
      const lenient = await verifyPrivateVisibility(env.vault, false);
      const fetchUrl = (await git(["remote", "get-url", "origin"], env.vault)).stdout;
      const pushUrl = (await git(["remote", "get-url", "--push", "origin"], env.vault)).stdout;
      return { strict, lenient, fetchUrl, pushUrl, mismatch: fetchUrl !== pushUrl };
    }
    const expected: Record<Case, { strict: VisibilityResult["status"]; lenient: VisibilityResult["status"]; mismatch: boolean }> = {
      private: { strict: "ok", lenient: "ok", mismatch: false },
      public: { strict: "fail", lenient: "fail", mismatch: false },
      internal: { strict: "fail", lenient: "fail", mismatch: false },
      unknown: { strict: "fail", lenient: "warn", mismatch: false },
      "missing-gh": { strict: "fail", lenient: "warn", mismatch: false },
      // gh inspects the fetch URL, so the check says ok while data goes elsewhere.
      pushurl: { strict: "ok", lenient: "ok", mismatch: true },
      pushInsteadOf: { strict: "ok", lenient: "ok", mismatch: true },
    };

    for (const c of CASES) {
      test(`${c}: simulated verdicts`, async () => {
        env = await setupEnv(c);
        await addProjectWorktree(env.fx, "alpha");
        await divertPush(env, c);
        const s = await simulate(env);
        expect(s.strict.status).toBe(expected[c].strict);
        expect(s.lenient.status).toBe(expected[c].lenient);
        expect(s.mismatch).toBe(expected[c].mismatch);
        // One strict + one lenient call here; a real hook would make one call per sync.
        expect(await ghCalls(env)).toBe(c === "missing-gh" ? 0 : 2);
        note({ pass: 2, case: c, what: "simulated check", code: "n/a",
          detail: `strict=${s.strict.status} (${s.strict.message}); lenient=${s.lenient.status}; push-url-differs=${s.mismatch}` });
      });
    }

    test("a blocked push leaves commits local; the sync commit step is separate and today always runs first", async () => {
      env = await setupEnv("public");
      const { fx } = env;
      const agentsPath = await addProjectWorktree(fx, "alpha");
      const before = await rev(fx.bareOrigin, "alpha");
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");
      // Simulated block: harness commits as sync would, then declines to push.
      const check = await verifyPrivateVisibility(env.vault, true);
      expect(check.status).toBe("fail");
      await git(["add", "-A"], agentsPath);
      await git(["commit", "-q", "-m", "alpha: sync"], agentsPath);
      expect(await dirtyCount(agentsPath)).toBe(0);
      expect(await rev(fx.bareOrigin, "alpha")).toBe(before);
      expect(await rev(agentsPath, "HEAD")).not.toBe(before);
      note({ pass: 2, case: "public", what: "blocked push", code: "n/a", detail: "commit local, origin/alpha unchanged, worktree clean" });
    });
  });

  // Offline and local-only analogues of a blocked push (current behavior).
  describe("offline and local-only", () => {
    test("unreachable origin: sync commits locally, reports push ERROR, exits 1", async () => {
      env = await setupEnv("private");
      const { fx } = env;
      const agentsPath = await addProjectWorktree(fx, "alpha");
      await git(["remote", "set-url", "origin", path.join(fx.root, "gone.git")], env.vault);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");
      const r = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(r.code).toBe(1);
      expect(r.errLines.some((l) => l.startsWith("push: ERROR"))).toBe(true);
      expect(await dirtyCount(agentsPath)).toBe(0);
      note({ pass: 1, case: "offline", what: "sync", code: r.code, detail: "commit local, 'push: ERROR ...' on stderr, worktree clean" });
    });

    test("no origin: sync commits and exits 0 with a skipped-push line; attach does not push", async () => {
      env = await setupEnv("private");
      const { fx } = env;
      const agentsPath = await addProjectWorktree(fx, "alpha");
      await git(["remote", "remove", "origin"], env.vault);
      await Bun.write(path.join(agentsPath, "note.md"), "note\n");
      const r = await captureLogs(() => syncCommand([], {}, fx.marrowHome));
      expect(r.code).toBe(0);
      expect(r.errLines).toContain("push: skipped (no origin)");
      expect(await dirtyCount(agentsPath)).toBe(0);
      const projectDir = await makeProjectRepo(fx, "beta", "ignored");
      const a = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      expect(a.code).toBe(0);
      expect(a.outLines.some((l) => l.startsWith("vault: pushed"))).toBe(false);
      expect(await ghCalls(env)).toBe(0);
      note({ pass: 1, case: "no-origin", what: "sync+attach", code: 0, detail: "'push: skipped (no origin)' on stderr; attach prints no 'vault: pushed'; gh calls=0" });
    });

    test("unreachable origin: attach aborts at its fetch step", async () => {
      env = await setupEnv("private");
      const { fx } = env;
      await addProjectWorktree(fx, "alpha");
      await git(["remote", "set-url", "origin", path.join(fx.root, "gone.git")], env.vault);
      const projectDir = await makeProjectRepo(fx, "beta", "ignored");
      const a = await captureLogs(() => attachCommand(projectDir, {}, fx.marrowHome, fx.toolRoot));
      // Attach fetches origin first, so an unreachable origin aborts before any vault commit or push.
      expect(a.code).toBe(1);
      expect(a.errLines.join("\n")).toContain("could not fetch vault origin");
      expect(a.errLines.join("\n")).not.toContain("push failed");
      note({ pass: 1, case: "offline", what: "attach", code: a.code, detail: "stderr 'could not fetch vault origin: ...' (aborts before commit/push)" });
    });
  });
});
