// Watches what the activity does so the daily checks know when a comparison is fair: which
// (machine, project) pairs hold changes no sync has carried yet. It wraps Env.run and Env.write
// and changes nothing about the calls.
import { syncDone } from "./classify";
import type { Env, RunResult } from "./activity";
import type { MachineName } from "./cli";

const READ_ONLY_THREAD = new Set(["list", "show"]);
const projectFlag = (args: string[]): string | undefined => {
  const i = args.indexOf("--project");
  return i >= 0 ? args[i + 1] : undefined;
};

export type Cause = "thread" | "write" | "refresh" | "scenario";
export interface Refusal { now: string; machine: MachineName; project: string; causes: Cause[] }

export class Tracker {
  private causes = new Map<string, Set<Cause>>(); // what changed a checkout since its last successful sync
  private synced = new Set<string>(); // a successful sync was seen
  readonly refusals: Refusal[] = []; // syncs that printed "reconcile manually", with what was dirty at the time
  publishCalls = 0;
  private key = (m: MachineName, p: string) => `${m}:${p}`;

  touch(m: MachineName, p: string, cause: Cause): void {
    const k = this.key(m, p);
    this.causes.set(k, (this.causes.get(k) ?? new Set()).add(cause));
  }
  // A scenario works on the checkouts directly; neither machine's copy is trusted afterwards.
  scenario(p: string): void { for (const m of ["A", "B"] as MachineName[]) { this.touch(m, p, "scenario"); this.touch(m, p, "thread"); } }
  markSynced(m: MachineName, p: string): void {
    const k = this.key(m, p);
    this.causes.delete(k); this.synced.add(k);
  }
  causesOf = (m: MachineName, p: string): Cause[] => [...(this.causes.get(this.key(m, p)) ?? [])];
  // The machine's checkout is as its last sync left it.
  isClean(m: MachineName, p: string): boolean { return this.synced.has(this.key(m, p)) && this.causesOf(m, p).length === 0; }
  hasUnsyncedThreads(m: MachineName, p: string): boolean { return this.causesOf(m, p).includes("thread"); }
}

export function observe(env: Env, t: Tracker): Env {
  const branches = new Map<string, string>();
  return {
    ...env,
    async run(args, now, phase, machine: MachineName = "A"): Promise<RunResult> {
      const r = await env.run(args, now, phase, machine);
      if (args[0] === "publish") t.publishCalls++;
      else if (args[0] === "refresh") for (const p of env.projects) t.touch(machine, p, "refresh");
      else if (args[0] === "thread" && !READ_ONLY_THREAD.has(args[1])) { const p = projectFlag(args); if (p) t.touch(machine, p, "thread"); }
      else if (args[0] === "sync" && args[1]) {
        const p = args[1];
        const k = `${machine}:${p}`;
        if (env.fx && !branches.has(k)) { const b = await env.fx.branch(p, machine, now); if (b) branches.set(k, b); }
        if (/reconcile manually:/.test(r.stdout + r.stderr)) t.refusals.push({ now, machine, project: p, causes: t.causesOf(machine, p) });
        if (syncDone(p, r, branches.get(k))) t.markSynced(machine, p);
      }
      return r;
    },
    async write(project, rel, content, append, machine: MachineName = "A") {
      await env.write(project, rel, content, append, machine);
      t.touch(machine, project, rel.includes("/threads/") ? "thread" : "write");
    },
  };
}
