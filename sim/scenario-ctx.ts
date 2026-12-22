// What a scenario needs: marrow calls on either machine, the guarded fixture, the model and the
// recording of every step with its exit code and output.
import type { Executor, Env, RunResult } from "./activity";
import type { MachineName } from "./cli";
import type { Fixture } from "./fixture";
import type { Fleet } from "./fleet";
import type { Model } from "./model";
import { reconcile, verify, type Io, type Reconcile } from "./reconcile";
import type { Rng } from "./rng";

export interface Step { label: string; machine: MachineName; command: string; seq: number; code: number; stdout: string; stderr: string }
export interface ScenarioResult {
  scenario: string;
  day: number;
  project: string;
  summary: string; // one line: what happened
  baseline: Step[]; // doctor and status before the fault
  observed: Step[]; // what marrow and git printed with the fault present
  recovery: Step[]; // the repair and what followed it
  healthy: boolean | null; // null: not applicable (the collision)
  checks: Record<string, string | number | boolean | null | string[]>;
  notes: string[];
}

const LIMIT = 2500;
const clip = (text: string): string => (text.length > LIMIT ? `${text.slice(0, LIMIT)}... [${text.length - LIMIT} more chars]` : text);

export const issueLines = (stdout: string): string[] => stdout.split("\n").filter((l) => /^(WARN|FAIL)\b/.test(l));
// Same exit code and no warning or failure the baseline did not have.
export const noWorseThan = (baseline: Step, after: Step): boolean =>
  after.code === baseline.code && issueLines(after.stdout).every((l) => issueLines(baseline.stdout).includes(l));

export class ScenarioCtx {
  readonly result: ScenarioResult;
  private into: Step[];
  private clock: number;

  constructor(
    readonly name: string, readonly day: number, readonly project: string, startOffsetSec: number,
    readonly env: Env, readonly fx: Fixture, readonly model: Model, readonly fleet: Fleet,
    readonly ex: Record<MachineName, Executor>, readonly rng: Rng, readonly start: string,
  ) {
    this.result = { scenario: name, day, project, summary: "", baseline: [], observed: [], recovery: [], healthy: null, checks: {}, notes: [] };
    this.into = this.result.observed;
    this.clock = startOffsetSec;
  }

  phase = (): string => `scenario:${this.name}`;
  now(): string {
    this.clock += 20;
    return new Date(Date.parse(this.start) + this.day * 86_400_000 + this.clock * 1000).toISOString().replace(".000Z", "Z");
  }
  to(list: "baseline" | "observed" | "recovery"): void { this.into = this.result[list]; }
  note(text: string): void { this.result.notes.push(text); }

  private record(label: string, machine: MachineName, command: string, r: RunResult): Step {
    const n = this.env.norm ?? ((t: string) => t);
    const step = { label, machine, command: n(command), seq: r.seq, code: r.code, stdout: clip(n(r.stdout)), stderr: clip(n(r.stderr)) };
    this.into.push(step);
    return step;
  }

  // Every command a scenario runs must exit 0, unless the step names the refusal it expects in
  // `expect`, matched against stdout and stderr. Anything else is an unexpected exit.
  private judge(label: string, machine: MachineName, args: string[], r: RunResult, expect?: RegExp): void {
    if (r.code === 0 || expect?.test(`${r.stdout}\n${r.stderr}`)) return;
    const said = (r.stderr || r.stdout).trim().split("\n")[0] ?? "";
    this.ex[machine].unexpected.push({ seq: r.seq, day: this.day, machine, args, code: r.code, detail: `${label}: ${said}` });
  }

  // A marrow command. The result is the raw output (real ids and paths); the log gets the normalized one.
  async run(label: string, machine: MachineName, args: string[], expect?: RegExp): Promise<RunResult & { step: Step }> {
    const r = await this.env.run(args, this.now(), this.phase(), machine);
    this.judge(label, machine, args, r, expect);
    return { ...r, step: this.record(label, machine, `marrow ${args.join(" ")}`, r) };
  }

  async git(label: string, machine: MachineName, cwd: string, args: string[], expect?: RegExp): Promise<RunResult & { step: Step }> {
    const r = await this.gitStep(label, machine, cwd, args);
    this.judge(label, machine, ["git", ...args], r, expect);
    return r;
  }
  // Recorded, not judged: the reconcile steps report their own failures (see `keep`).
  private async gitStep(label: string, machine: MachineName, cwd: string, args: string[]): Promise<RunResult & { step: Step }> {
    const r = await this.fx.git(machine, cwd, args, this.now());
    return { ...r, step: this.record(label, machine, `git ${args.join(" ")}`, r) };
  }

  // `sync <project>` through the executor, so the fleet and the model learn what it did.
  // `ok` is true when the sync exited 0.
  async sync(label: string, machine: MachineName, expect?: RegExp): Promise<RunResult & { step: Step; ok: boolean }> {
    const r = await this.ex[machine].syncProject(this.project, this.day, this.now(), this.phase(), { fresh: false, classify: false, reconcile: false });
    this.judge(label, machine, ["sync", this.project], r, expect);
    return { ...r, ok: r.code === 0, step: this.record(label, machine, `marrow sync ${this.project}`, r) };
  }

  // Git in the project's memory checkout on `machine`, every command recorded as a step.
  io(machine: MachineName): Io {
    const cwd = this.fx.memory(this.project, machine);
    return { fx: this.fx, cwd, git: (args, label) => this.gitStep(label, machine, cwd, args) };
  }

  // Follows the git steps a refused sync printed. The result joins the executor's list, so the
  // run's totals count its conflicts, failures and (after `verify`) content losses.
  async followRefusal(machine: MachineName, refused: { stdout: string; stderr: string }): Promise<Reconcile | undefined> {
    const rec = await reconcile(this.io(machine), refused.stdout + refused.stderr, { day: this.day, machine, project: this.project });
    return rec && this.keep(rec);
  }
  keep(rec: Reconcile): Reconcile {
    const ex = this.ex[rec.machine];
    ex.reconciles.push(rec);
    for (const detail of rec.failures) ex.unexpected.push({ seq: -1, day: this.day, machine: rec.machine, args: ["reconcile", this.project], code: 1, detail });
    return rec;
  }
  verify = (machine: MachineName, rec: Reconcile): Promise<void> => verify(this.io(machine), rec);

  // Brings both machines current on the project (A, B, A), so the scenario starts from one shared state.
  async freshBoth(): Promise<void> {
    for (const m of ["A", "B", "A"] as MachineName[]) await this.ex[m].syncProject(this.project, this.day, this.now(), this.phase(), { fresh: false });
  }

  // `thread create` that registers the thread in the model, tagged as a scenario thread.
  async create(machine: MachineName, title: string, label = "thread create", expect?: RegExp): Promise<{ id?: string; step: Step }> {
    const r = await this.run(label, machine, ["thread", "create", title, "--project", this.project], expect);
    const id = /created \S*?#(\S+)/.exec(r.stdout)?.[1];
    if (r.code === 0 && id) this.model.add(this.project, { id, title, parent: null, blockers: [], createdDay: this.day }, machine, this.name);
    return { id, step: r.step };
  }

  async close(machine: MachineName, id: string, expect?: RegExp): Promise<Step> {
    const r = await this.run("thread close", machine, ["thread", "close", id, "--kind", "completed", "--reason", "scenario cleanup", "--project", this.project], expect);
    const t = this.model.threads(this.project).find((x) => x.id === id);
    if (r.code === 0 && t) { t.status = "closed"; this.model.touch(t, machine, this.day); }
    return r.step;
  }

  async baseline(machine: MachineName): Promise<{ doctor: Step; status: Step }> {
    this.to("baseline");
    const doctor = (await this.run("doctor", machine, ["doctor"])).step;
    const status = (await this.run("status", machine, ["status"])).step;
    return { doctor, status };
  }
}
