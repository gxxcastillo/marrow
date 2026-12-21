// Runs calendar operations on machine A against the ground-truth model. CLI calls go through
// Env.run (the real one is cli()); hand edits go through Env.write and are counted apart.
import type { CalDay, CalOp } from "./calendar";
import { Model, type ModelThread } from "./model";
import type { Profile } from "./profile";
import { Rng } from "./rng";

export interface RunResult { seq: number; code: number; stdout: string; stderr: string; ms: number }
export interface Env {
  projects: string[];
  bare: string[]; // projects whose doctor ignore check fails (a known marrow bug)
  dry?: boolean; // answers every call with exit 0, so it cannot refuse anything
  start: string; // ISO date of day 0, 09:00 UTC
  run(args: string[], now: string, phase: string): Promise<RunResult>;
  write(project: string, rel: string, content: string, append: boolean): Promise<void>;
  stampSha(project: string): Promise<string>; // short sha of the parent's HEAD, or "no-HEAD"
}
export interface HandEdit { day: number; project: string; kind: "state" | "plan" | "body"; path: string }
export interface Refusal { day: number; kind: string; args: string[]; code: number; detail: string }
export interface Unexpected { seq: number; day: number; args: string[]; code: number; detail: string }

const VERBS = ["add", "fix", "tune", "trim", "split", "merge", "audit", "probe", "wire", "drop", "move", "cover"];
const NOUNS = ["cache", "parser", "index", "queue", "retry", "logger", "schema", "router", "export", "import", "session", "widget"];
const KINDS = ["completed", "completed", "completed", "completed", "declined", "cancelled", "limitation"];
const isoAt = (start: string, day: number, offsetSec: number): string =>
  new Date(Date.parse(start) + day * 86_400_000 + offsetSec * 1000).toISOString().replace(".000Z", "Z");
const firstLines = (r: RunResult): string => (r.stderr || r.stdout).trim().split("\n").slice(0, 3).join(" | ");

export class Executor {
  readonly handEdits: HandEdit[] = [];
  readonly unexpected: Unexpected[] = [];
  readonly expectedFailures: { day: number; args: string[]; code: number; detail: string }[] = [];
  readonly refusals: Refusal[] = [];
  readonly cliCalls: Record<string, number> = {};
  readonly cliMs: Record<string, number[]> = {};
  private rng: Rng;
  private titleSeq = 0;
  private planSeq = 0;
  private notes = new Map<string, string[]>();

  constructor(readonly env: Env, readonly model: Model, seed: number, private profile: Profile) {
    this.rng = new Rng(seed ^ 0xe7ec);
  }

  private async call(args: string[], day: number, now: string, phase: string, classify = true): Promise<RunResult> {
    const r = await this.env.run(args, now, phase);
    const key = args[0] === "thread" ? `thread ${args[1]}` : args[0];
    this.cliCalls[key] = (this.cliCalls[key] ?? 0) + 1;
    (this.cliMs[key] ??= []).push(r.ms);
    if (r.code !== 0 && classify) this.classify(args, r, day);
    return r;
  }

  // A doctor FAIL on the bare container's ignore check is a known marrow bug. It is expected only as
  // exit 1, every FAIL line of the form `FAIL  <bare project>: parent repo (<path>) does not ignore
  // .agents`, no other FAIL line and nothing on stderr. Any other non-zero exit is unexpected.
  private classify(args: string[], r: RunResult, day: number): void {
    if (args[0] === "doctor" && r.code === 1 && r.stderr.trim() === "") {
      const fails = r.stdout.split("\n").filter((l) => l.startsWith("FAIL"));
      const parsed = fails.map((l) => /^FAIL {2}(\S+): parent repo \(.+\) does not ignore \.agents$/.exec(l));
      if (fails.length > 0 && parsed.every((m) => m !== null && this.env.bare.includes(m[1]))) {
        this.expectedFailures.push({ day, args, code: r.code, detail: fails.join(" | ") });
        return;
      }
    }
    this.unexpected.push({ seq: r.seq, day, args, code: r.code, detail: firstLines(r) });
  }

  private title(): string {
    return `${this.rng.pick(VERBS)} ${this.rng.pick(NOUNS)} ${++this.titleSeq}`;
  }
  private pickOpen(project: string, window = Infinity): ModelThread | undefined {
    const open = this.model.open(project).slice(0, window);
    return open.length > 0 ? this.rng.pick(open) : undefined;
  }

  private async edit(day: number, project: string, kind: HandEdit["kind"], rel: string, content: string, append = false): Promise<void> {
    await this.env.write(project, rel, content, append);
    this.handEdits.push({ day, project, kind, path: rel });
  }

  // current-state.md with a stamp naming the parent's real HEAD, so status can measure it.
  async state(project: string, day: number, now: string): Promise<void> {
    const sha = await this.env.stampSha(project);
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
    switch (op.type) {
      case "create": return this.create(p, day, now, phase);
      case "close": await this.close(p, day, now, phase); return this.illegal(p, day, now, phase);
      case "reparent": await this.reparent(p, day, now, phase); return this.illegal(p, day, now, phase);
      case "rename": return this.rename(p, day, now, phase);
      case "blocker": await this.blocker(p, day, now, phase); return this.illegal(p, day, now, phase);
      case "bodyEdit": {
        const t = this.pickOpen(p);
        if (t) await this.edit(day, p, "body", `.agents/threads/${t.id}.md`, `\nHand note, day ${day}: ${this.rng.pick(VERBS)} ${this.rng.pick(NOUNS)}.\n`, true);
        return;
      }
      case "plan": return this.edit(day, p, "plan", `.agents/plans/${p}-plan-${++this.planSeq}.md`, `# Plan ${this.planSeq}\n\nStep: ${this.rng.pick(VERBS)} ${this.rng.pick(NOUNS)}.\n`);
      case "state": return this.state(p, day, now);
      case "sync": await this.call(["sync", p], day, now, phase); return;
      case "status": case "refresh": await this.call([op.type], day, now, phase); return;
      case "doctor": await this.call(["doctor"], day, now, phase); return;
    }
  }

  async runDays(calendar: CalDay[]): Promise<void> {
    for (const d of calendar) for (const op of d.ops) await this.exec(op, d.day);
  }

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
    if (r.code === 0 && id) this.model.add(p, { id, title, parent: parent?.key ?? null, blockers: blocker ? [blocker.key] : [], createdDay: day });
  }

  private async close(p: string, day: number, now: string, phase: string): Promise<void> {
    const candidates = this.model.closable(p).slice(0, this.profile.closeWindow);
    if (candidates.length === 0) return;
    const t = this.rng.pick(candidates);
    const r = await this.call(["thread", "close", t.id, "--kind", this.rng.pick(KINDS), "--reason", "finished in the session", "--project", p], day, now, phase);
    if (r.code === 0) t.status = "closed";
  }

  private async reparent(p: string, day: number, now: string, phase: string): Promise<void> {
    const t = this.pickOpen(p);
    if (!t) return;
    const target = this.rng.next() < 0.2 ? null : this.pickOpen(p);
    if (target && (target.key === t.parent || !this.model.reparentOk(p, t.key, target.key))) return;
    if (!target && t.parent === null) return;
    const r = await this.call(["thread", "set", t.id, ...(target ? ["--parent", target.id] : ["--no-parent"]), "--project", p], day, now, phase);
    if (r.code === 0) t.parent = target?.key ?? null;
  }

  private async blocker(p: string, day: number, now: string, phase: string): Promise<void> {
    const t = this.pickOpen(p);
    if (!t) return;
    if (t.blockers.length > 0 && this.rng.next() < 0.35) {
      const b = this.model.get(p, this.rng.pick(t.blockers));
      const r = await this.call(["thread", "set", t.id, "--remove-blocker", b.id, "--project", p], day, now, phase);
      if (r.code === 0) t.blockers = t.blockers.filter((k) => k !== b.key);
      return;
    }
    const b = this.pickOpen(p);
    if (!b || !this.model.blockerOk(p, t.key, b.key)) return;
    const r = await this.call(["thread", "set", t.id, "--add-blocker", b.id, "--project", p], day, now, phase);
    if (r.code === 0) t.blockers.push(b.key);
  }

  private async rename(p: string, day: number, now: string, phase: string): Promise<void> {
    const t = this.pickOpen(p);
    if (!t) return;
    const phrase = `${this.rng.pick(VERBS)}-${this.rng.pick(NOUNS)}-${this.titleSeq}`;
    const r = await this.call(["thread", "rename", t.id, phrase, "--project", p], day, now, phase);
    const id = / to \S*?#(\S+)/.exec(r.stdout)?.[1];
    if (r.code === 0 && id) t.id = id;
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
      this.unexpected.push({ seq: r.seq, day, args, code: 0, detail: `accepted illegal ${c.kind}: ${firstLines(r)}` });
      if (c.kind === "close-with-open-child") t.status = "closed";
      else if (c.kind === "parent-cycle") t.parent = target!.key;
      else t.blockers.push(target!.key);
    }
  }
}
