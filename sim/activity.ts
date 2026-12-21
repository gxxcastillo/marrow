// Runs calendar operations on machine A against the ground-truth model. CLI calls go through
// Env.run (the real one is cli()); hand edits go through Env.write and are counted apart.
import type { CalDay, CalOp } from "./calendar";
import { expectedFailure, syncDone } from "./classify";
import type { MachineName } from "./cli";
import type { Fixture } from "./fixture";
import type { Fleet } from "./fleet";
import { Model, type ModelThread } from "./model";
import { reconcile, verify, type Reconcile } from "./reconcile";
import type { Profile } from "./profile";
import { Rng } from "./rng";
import { judgeView, type ViewFailure, type ViewMismatch } from "./view";

export interface RunResult { seq: number; code: number; stdout: string; stderr: string; ms: number }
export interface Env {
  projects: string[];
  bare: string[]; // projects whose doctor ignore check fails (a known marrow bug)
  dry?: boolean; // answers every call with exit 0, so it cannot refuse anything
  start: string; // ISO date of day 0, 09:00 UTC
  fx?: Fixture; // file and git access for the scenarios (the real world only)
  norm?(text: string): string; // output as the log records it
  run(args: string[], now: string, phase: string, machine?: MachineName): Promise<RunResult>;
  write(project: string, rel: string, content: string, append: boolean, machine?: MachineName): Promise<void>;
  stampSha(project: string, machine?: MachineName): Promise<string>; // short sha of the parent's HEAD, or "no-HEAD"
}
export interface HandEdit { day: number; project: string; kind: "state" | "plan" | "body"; path: string; machine: MachineName }
export interface Refusal { day: number; kind: string; args: string[]; code: number; detail: string }
export interface Unexpected { seq: number; day: number; machine: MachineName; args: string[]; code: number; detail: string }
export interface ExecutorOptions { machine?: MachineName; fleet?: Fleet }

const VERBS = ["add", "fix", "tune", "trim", "split", "merge", "audit", "probe", "wire", "drop", "move", "cover"];
const NOUNS = ["cache", "parser", "index", "queue", "retry", "logger", "schema", "router", "export", "import", "session", "widget"];
const KINDS = ["completed", "completed", "completed", "completed", "declined", "cancelled", "limitation"];
const isoAt = (start: string, day: number, offsetSec: number): string =>
  new Date(Date.parse(start) + day * 86_400_000 + offsetSec * 1000).toISOString().replace(".000Z", "Z");
const firstLines = (r: RunResult): string => (r.stderr || r.stdout).trim().split("\n").slice(0, 3).join(" | ");

export class Executor {
  readonly handEdits: HandEdit[] = [];
  readonly unexpected: Unexpected[] = [];
  readonly expectedFailures: { day: number; machine: MachineName; args: string[]; code: number; detail: string }[] = [];
  readonly viewMismatches: ViewMismatch[] = [];
  readonly viewFailures: ViewFailure[] = [];
  readonly refusals: Refusal[] = [];
  readonly reconciles: Reconcile[] = [];
  readonly cliCalls: Record<string, number> = {};
  readonly cliMs: Record<string, number[]> = {};
  private rng: Rng;
  private titleSeq = 0;
  private planSeq = 0;
  private notes = new Map<string, string[]>();
  private branches = new Map<string, string>(); // project -> its vault branch on this machine

  readonly machine: MachineName;
  private fleet?: Fleet;
  constructor(readonly env: Env, readonly model: Model, seed: number, private profile: Profile, opts: ExecutorOptions = {}) {
    this.machine = opts.machine ?? "A";
    this.fleet = opts.fleet;
    this.rng = new Rng(seed ^ (this.machine === "A" ? 0xe7ec : 0xb0b5e7ec));
    if (this.machine === "B") this.titleSeq = 10_000;
  }

  private async call(args: string[], day: number, now: string, phase: string, classify = true): Promise<RunResult> {
    const r = await this.env.run(args, now, phase, this.machine);
    const key = args[0] === "thread" ? `thread ${args[1]}` : args[0];
    this.cliCalls[key] = (this.cliCalls[key] ?? 0) + 1;
    (this.cliMs[key] ??= []).push(r.ms);
    if (r.code !== 0 && classify) this.classify(args, r, day);
    return r;
  }

  private classify(args: string[], r: RunResult, day: number): void {
    const detail = expectedFailure(args, r, this.env.bare, this.branches.get(args[1] ?? ""));
    if (detail !== undefined) this.expectedFailures.push({ day, machine: this.machine, args, code: r.code, detail });
    else this.unexpected.push({ seq: r.seq, day, machine: this.machine, args, code: r.code, detail: firstLines(r) });
  }

  private title = (): string => `${this.rng.pick(VERBS)} ${this.rng.pick(NOUNS)} ${++this.titleSeq}`;
  private pickOpen(project: string, window = Infinity): ModelThread | undefined {
    const open = this.model.open(project).slice(0, window);
    return open.length > 0 ? this.rng.pick(open) : undefined;
  }

  private async edit(day: number, project: string, kind: HandEdit["kind"], rel: string, content: string, append = false): Promise<void> {
    await this.env.write(project, rel, content, append, this.machine);
    this.handEdits.push({ day, project, kind, path: rel, machine: this.machine });
  }

  // current-state.md with a stamp naming the parent's real HEAD, so status can measure it.
  async state(project: string, day: number, now: string): Promise<void> {
    const sha = await this.env.stampSha(project, this.machine);
    const date = now.slice(0, 10);
    const c = this.model.counts(project);
    const notes = [...(this.notes.get(project) ?? []), `- ${date}: ${c.open} open, ${c.closed} closed`].slice(-6);
    this.notes.set(project, notes);
    const stamp = sha === "no-HEAD" ? "@no-HEAD + no commits yet" : `@${sha} + init`;
    await this.edit(day, project, "state", ".agents/current-state.md", `As of ${date} (${stamp})\n\n# Current state: ${project}\n\n${notes.join("\n")}\n`);
  }

  async exec(op: CalOp, day: number, phase = "activity"): Promise<void> {
    const now = isoAt(this.env.start, day, op.offsetSec);
    const p = op.project as string;
    if (p && op.type !== "sync" && this.fleet?.isBehind(this.machine, p)) await this.syncProject(p, day, now, phase, { fresh: true });
    switch (op.type) {
      case "create": return this.create(p, day, now, phase);
      case "close": await this.close(p, day, now, phase); return this.illegal(p, day, now, phase);
      case "reparent": await this.reparent(p, day, now, phase); return this.illegal(p, day, now, phase);
      case "rename": return this.rename(p, day, now, phase);
      case "blocker": await this.blocker(p, day, now, phase); return this.illegal(p, day, now, phase);
      case "bodyEdit": {
        const t = this.pickOpen(p);
        if (!t) return;
        await this.edit(day, p, "body", `.agents/threads/${t.id}.md`, `\nHand note, day ${day}: ${this.rng.pick(VERBS)} ${this.rng.pick(NOUNS)}.\n`, true);
        this.model.touch(t, this.machine, day);
        return;
      }
      case "plan": return this.edit(day, p, "plan", `.agents/plans/${p}-plan-${++this.planSeq}.md`, `# Plan ${this.planSeq}\n\nStep: ${this.rng.pick(VERBS)} ${this.rng.pick(NOUNS)}.\n`);
      case "state": return this.state(p, day, now);
      case "sync": await this.syncProject(p, day, now, phase, { fresh: false }); return;
      case "scenario": return; // run by the driver
      case "status": case "refresh": await this.call([op.type], day, now, phase); return;
      case "doctor": await this.call(["doctor"], day, now, phase); return;
    }
  }

  // `sync <project>` on this machine. A success makes the machine current; one that committed
  // leaves the other machine behind. After a pull, or on machine B, the machine's thread listing is
  // compared with what the model says it should see.
  async syncProject(p: string, day: number, now: string, phase: string, opts: { fresh: boolean; classify?: boolean; reconcile?: boolean }): Promise<RunResult> {
    const judge = opts.classify ?? true;
    const { fx } = this.env;
    if (fx && !this.branches.has(p)) {
      const b = await fx.branch(p, this.machine, now);
      if (b) this.branches.set(p, b);
    }
    let r = await this.call(["sync", p], day, now, phase, judge && !fx); // real world: judged after a reconcile
    if (r.code !== 0 && fx) {
      const cwd = fx.memory(p, this.machine);
      const io = { fx, cwd, git: async (a: string[]) => fx.git(this.machine, cwd, a, now) };
      const rec = opts.reconcile === false ? undefined : await reconcile(io, r.stdout + r.stderr, { day, machine: this.machine, project: p });
      if (rec) {
        this.reconciles.push(rec);
        for (const f of rec.failures) this.unexpected.push({ seq: -1, day, machine: this.machine, args: ["reconcile", p], code: 1, detail: f });
        if (rec.blocked) { if (judge) this.classify(["sync", p], r, day); } // never sync over unresolved paths
        else { r = await this.call(["sync", p], day, now, phase, judge); await verify(io, rec); }
      } else if (judge) this.classify(["sync", p], r, day);
    }
    if (!syncDone(p, r, this.branches.get(p))) return r;
    this.model.markSynced(p, this.machine);
    this.fleet?.pulled(this.machine, p);
    if (/: committed \(/.test(r.stdout)) this.fleet?.pushed(this.machine, p);
    if (!this.env.dry && (opts.fresh || this.machine === "B")) await this.viewCheck(p, day, now, phase);
    return r;
  }

  branchOf = (p: string): string | undefined => this.branches.get(p);
  // The machine's listing of the project, compared with what the model says it should show.
  async viewCheck(p: string, day: number, now: string, phase: string): Promise<void> {
    const expected = this.model.visible(p, this.machine).length;
    const v = judgeView(await this.call(["thread", "list", "--all", "--json", "--project", p], day, now, phase, false), expected);
    if ("kind" in v) this.viewFailures.push({ day, machine: this.machine, project: p, expected, ...v });
    else if (v.listed !== expected) this.viewMismatches.push({ day, machine: this.machine, project: p, expected, listed: v.listed });
  }

  runDays = async (calendar: CalDay[]): Promise<void> => { for (const d of calendar) for (const op of d.ops) await this.exec(op, d.day); };

  private async create(p: string, day: number, now: string, phase: string): Promise<void> {
    const title = this.title();
    let parent = this.rng.next() < this.profile.parentOnCreate ? this.pickOpen(p) : undefined;
    let blocker = this.rng.next() < this.profile.blockerOnCreate ? this.pickOpen(p) : undefined;
    if (blocker && blocker === parent) blocker = undefined;
    if (!this.model.createOk(p, parent?.key ?? null, blocker?.key ?? null)) blocker = undefined;
    const args = ["thread", "create", title, "--project", p];
    if (parent) args.push("--parent", parent.id);
    if (blocker) args.push("--blocked-by", blocker.id);
    if (this.rng.next() < 0.5) args.push("--priority", String(this.rng.int(5)));
    if (this.rng.next() < this.profile.bodyOnCreate) args.push(`--body=${this.rng.pick(VERBS)} the ${this.rng.pick(NOUNS)} before it grows`);
    const r = await this.call(args, day, now, phase);
    const id = /created \S*?#(\S+)/.exec(r.stdout)?.[1];
    if (r.code === 0 && id) this.model.add(p, { id, title, parent: parent?.key ?? null, blockers: blocker ? [blocker.key] : [], createdDay: day }, this.machine);
  }

  private async close(p: string, day: number, now: string, phase: string): Promise<void> {
    const candidates = this.model.closable(p).slice(0, this.profile.closeWindow);
    if (candidates.length === 0) return;
    const t = this.rng.pick(candidates);
    const r = await this.call(["thread", "close", t.id, "--kind", this.rng.pick(KINDS), "--reason", "finished in the session", "--project", p], day, now, phase);
    if (r.code === 0) { t.status = "closed"; this.model.touch(t, this.machine, day); }
  }

  private async reparent(p: string, day: number, now: string, phase: string): Promise<void> {
    const t = this.pickOpen(p);
    if (!t) return;
    const target = this.rng.next() < 0.2 ? null : this.pickOpen(p);
    if (target && (target.key === t.parent || !this.model.reparentOk(p, t.key, target.key))) return;
    if (!target && t.parent === null) return;
    const r = await this.call(["thread", "set", t.id, ...(target ? ["--parent", target.id] : ["--no-parent"]), "--project", p], day, now, phase);
    if (r.code === 0) { t.parent = target?.key ?? null; this.model.touch(t, this.machine, day); }
  }

  private async blocker(p: string, day: number, now: string, phase: string): Promise<void> {
    const t = this.pickOpen(p);
    if (!t) return;
    if (t.blockers.length > 0 && this.rng.next() < 0.35) {
      const b = this.model.get(p, this.rng.pick(t.blockers));
      const r = await this.call(["thread", "set", t.id, "--remove-blocker", b.id, "--project", p], day, now, phase);
      if (r.code === 0) { t.blockers = t.blockers.filter((k) => k !== b.key); this.model.touch(t, this.machine, day); }
      return;
    }
    const b = this.pickOpen(p);
    if (!b || !this.model.blockerOk(p, t.key, b.key)) return;
    const r = await this.call(["thread", "set", t.id, "--add-blocker", b.id, "--project", p], day, now, phase);
    if (r.code === 0) { t.blockers.push(b.key); this.model.touch(t, this.machine, day); }
  }

  private async rename(p: string, day: number, now: string, phase: string): Promise<void> {
    const t = this.pickOpen(p);
    if (!t) return;
    const phrase = `${this.rng.pick(VERBS)}-${this.rng.pick(NOUNS)}-${this.titleSeq}`;
    const r = await this.call(["thread", "rename", t.id, phrase, "--project", p], day, now, phase);
    const id = / to \S*?#(\S+)/.exec(r.stdout)?.[1];
    if (r.code === 0 && id) { t.id = id; this.model.touch(t, this.machine, day); }
  }

  // With a small seeded chance, an operation marrow must refuse: it must exit non-zero and leave the
  // vault as it was (the end-of-run check compares the vault with the model). One that marrow
  // accepts is listed as unexpected and applied to the model, so later checks compare real state.
  async illegal(p: string, day: number, now: string, phase: string): Promise<void> {
    if (this.rng.next() >= this.profile.illegalShare) return;
    const cases = this.model.illegal(p);
    if (cases.length === 0) return;
    const c = this.rng.pick(cases);
    const t = this.model.get(p, c.key);
    const target = c.target ? this.model.get(p, c.target) : undefined;
    const args = c.kind === "close-with-open-child"
      ? ["thread", "close", t.id, "--kind", "completed", "--reason", "finished too early", "--project", p]
      : c.kind === "parent-cycle"
        ? ["thread", "set", t.id, "--parent", target!.id, "--project", p]
        : ["thread", "set", t.id, "--add-blocker", target!.id, "--project", p];
    const r = await this.call(args, day, now, phase, false);
    if (r.code !== 0) {
      this.refusals.push({ day, kind: c.kind, args, code: r.code, detail: firstLines(r) });
    } else if (!this.env.dry) {
      this.unexpected.push({ seq: r.seq, day, machine: this.machine, args, code: 0, detail: `accepted illegal ${c.kind}: ${firstLines(r)}` });
      if (c.kind === "close-with-open-child") t.status = "closed";
      else if (c.kind === "parent-cycle") t.parent = target!.key;
      else t.blockers.push(target!.key);
    }
  }
}
