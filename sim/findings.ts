// Problems in marrow the run shows, read from the log. Each finding has one key, so the same problem
// seen in several seeds is listed once with every seed and day. Nothing here is a verdict on the sim.
import { dayOf } from "./analysis";
import type { OpRecord } from "./cli";
import type { Break } from "./invariants";
import type { SimLog } from "./run";
import { START } from "./world";
import type { Step } from "./scenario-ctx";

export interface Hit { seed: number; days: number[]; count: number; samples: string[] } // up to three distinct observed outputs
export interface Finding { key: string; title: string; command: string; why: string; hits: Hit[] }
type Meta = Pick<Finding, "title" | "command" | "why">;

export const META: Record<string, Meta> = {
  "foreign-push": {
    title: "`sync <project>` exits 1 when another branch's push is rejected", command: "marrow sync <project>",
    why: "The named project is committed and fast-forwarded. The push of a different project's branch is rejected as non-fast-forward, `sync` prints `push: ERROR` and exits 1. A caller that stops on a non-zero exit stops after a sync that did its job.",
  },
  "stash-untracked": {
    title: "The printed `git stash` skips untracked files", command: "marrow sync <project> (refusal text)",
    why: "`sync` counts untracked files as local changes and refuses. The `git stash` it prints saves nothing for a new thread file, so the printed `git stash pop` has nothing from this run to pop. It would pop an older stash if one exists.",
  },
  "stash-conflict": {
    title: "A conflicted `git stash pop` leaves markers, and `thread list`, `thread show` and `status` exit 0 over them", command: "marrow sync <project> (printed steps), then thread list / thread show / status",
    why: "Both machines changed one file. The printed steps end in a conflicted pop that leaves marker lines in the file. The commands that read a thread file with markers report success and no notice.",
  },
  "prefix-collision": {
    title: "A shared thread id prefix gets no notice", command: "marrow thread show <prefix>, marrow doctor, marrow status",
    why: "Two threads made on different machines on one day share the five-character prefix. `thread show <prefix>` exits 1 with `ambiguous ref` on both machines. `doctor` and `status` say nothing about the two threads.",
  },
  "refresh-dirty": {
    title: "`refresh` leaves the memory checkout dirty", command: "marrow refresh, then marrow status / marrow sync",
    why: "After `refresh` the memory checkout reads uncommitted changes, although nothing else was edited since the last sync. `sync` counts them as local changes, so it refuses once the origin has moved.",
  },
  "stale-block": {
    title: "`doctor` warns about a stale working-memory block on a healthy fleet", command: "marrow doctor",
    why: "The README block variant depends on whether the project has thread record files. After a project's first thread file exists, `doctor` warns `stale marrow working-memory block` until `refresh` runs. Nothing is broken; the warning appears on a fleet that is being used as intended.",
  },
  "bare-doctor": {
    title: "`doctor` fails the bare container (known bug)", command: "marrow doctor",
    why: "A bare container has no work tree, so the parent-ignore check cannot pass. `doctor` exits 1 every run while the project works. This is the known bug the sim expects.",
  },
  "other-break": { title: "Invariant breaks with no known cause", command: "see the observed lines", why: "The checks found a state that the invariant forbids and no cause is known." },
  unexpected: { title: "Non-zero exits the sim did not expect", command: "see the observed lines", why: "The command failed in a way no known behavior explains." },
  "view-mismatch": { title: "A machine lists the wrong threads", command: "marrow thread list --all --json", why: "The listing differs from the threads the model says the machine should hold." },
  loss: { title: "Threads or lines are missing after the final syncs", command: "marrow sync, marrow thread list", why: "Data created or edited on one machine did not reach the other." },
  unhealthy: { title: "A fault scenario did not recover", command: "see the observed lines", why: "After the recovery steps `doctor` was worse than before the fault, or cleanup failed." },
};

// Which finding a daily-check break belongs to, if its cause is known.
export function classifyBreak(b: Break): string | undefined {
  if (b.invariant === "doctor" && b.known) return "bare-doctor";
  if (b.invariant === "doctor" && /stale marrow working-memory block/.test(b.detail)) return "stale-block";
  if (b.invariant === "sync-conflict") return "stash-conflict";
  return undefined;
}

const clip = (text: string, lines = 8): string => text.trim().split("\n").slice(0, lines).map((l) => l.slice(0, 200)).join("\n");
const out = (o: { stdout: string; stderr: string }): string => [o.stdout, o.stderr].filter((x) => x.trim()).join("\n");
const uniq = (xs: number[]): number[] => [...new Set(xs)].sort((a, b) => a - b);
const step = (steps: Step[], part: string, machine?: string): Step | undefined => steps.find((s) => s.label.includes(part) && (!machine || s.machine === machine));
const quote = (o: { machine: string; command?: string; args?: string[]; code: number; stdout: string; stderr: string }): string =>
  `${o.machine} \`${o.command ?? `marrow ${o.args?.join(" ")}`}\` exit ${o.code}\n${clip(out(o))}`;

export function detect(log: SimLog): Record<string, Omit<Hit, "seed">> {
  const act = log.activity;
  const found: Record<string, Omit<Hit, "seed">> = {};
  if (!act) return found;
  const note = (key: string, text: string) => {
    const h = (found[key] ??= { days: [], count: 0, samples: [] });
    if (h.samples.length < 3 && !h.samples.includes(text)) h.samples.push(text);
  };
  const add = (key: string, day: number, observed: string) => {
    note(key, observed);
    found[key].days = uniq([...found[key].days, day]);
    found[key].count++;
  };
  const foreign = act.expectedFailures.filter((f) => f.args[0] === "sync");
  const sample = log.ops.find((o) => o.phase === "activity" && o.args[0] === "sync" && o.code !== 0 && /non-fast-forward/.test(out(o)));
  for (const f of foreign) add("foreign-push", f.day, sample ? quote(sample) : f.detail);
  for (const r of act.twoMachine.reconciles) {
    const refusal = log.ops.find((o) => o.args[0] === "sync" && o.args[1] === r.project && o.machine === r.machine && dayOf(o, START) === r.day && /reconcile manually:/.test(out(o)));
    const nothing = r.events.find((e) => /stash saved nothing/.test(e));
    if (nothing) add("stash-untracked", r.day, `${refusal ? quote(refusal) : ""}\n${nothing}`.trim());
    if (r.conflicts.length > 0) {
      const pop = r.steps.find((x) => x.args[0] === "stash" && x.args[1] === "pop");
      add("stash-conflict", r.day, `${r.machine} ${r.project}: \`git ${pop?.args.join(" ") ?? "stash pop"}\` exit ${pop?.code ?? "?"}; conflicted file(s): ${r.conflicts.map((c) => c.file).join(", ")}`);
    }
  }
  for (const s of act.scenarios) {
    const steps = [...s.baseline, ...s.observed, ...s.recovery];
    if (s.scenario === "divergent" && s.checks.markersAfterPop) {
      const cmds = ["thread list", "thread show", "status"].map((n) => step(s.observed, `${n}, conflict markers`)).filter((x): x is Step => !!x);
      const dup = act.twoMachine.reconciles.some((r) => r.day === s.day && r.conflicts.length > 0);
      (dup ? note : (k: string, t: string) => add(k, s.day, t))("stash-conflict", `scenario divergent, day ${s.day}: marker lines stay in ${(s.checks.conflictedFiles as string[]).join(", ")} on B; ${cmds.map((c) => `\`${c.command}\` exit ${c.code}`).join(", ")}`);
    }
    if (s.scenario === "collision" && s.checks.collided) {
      const shows = ["A", "B"].map((m) => step(steps, "thread show <prefix>", m)).filter((x): x is Step => !!x);
      const quiet = ["doctor", "status"].map((n) => step(s.observed, n, "A")).concat(["doctor", "status"].map((n) => step(s.observed, n, "B"))).filter((x): x is Step => !!x);
      const noticed = quiet.filter((x) => /ambiguous|prefix|collision|duplicate/i.test(out(x)));
      if (shows.some((x) => x.code !== 0) && noticed.length === 0) {
        add("prefix-collision", s.day, `prefix ${s.checks.prefix} after ${s.checks.attempts} create attempts\n${shows.map(quote).join("\n")}\ndoctor and status on both machines: no line about the shared prefix (${quiet.length} outputs read)`);
      }
    }
    if (s.healthy === false) add("unhealthy", s.day, `${s.scenario} (${s.project}): ${s.summary}`);
  }
  for (const d of act.daily) for (const o of d.observed) {
    if (o.kind === "dirty-after-refresh") add("refresh-dirty", d.day, `${o.machine} ${o.project}: ${o.detail}`);
    else if (/refresh/.test(o.detail)) add("refresh-dirty", d.day, `${o.machine} ${o.project}: refused sync; ${o.detail}`);
  }
  for (const d of act.daily) for (const b of d.breaks) {
    const key = classifyBreak(b);
    if (key === "stash-conflict") continue; // counted with the reconcile that caused it
    add(key ?? "other-break", d.day, `${b.invariant}${b.machine ? ` on ${b.machine}` : ""}${b.project ? ` ${b.project}` : ""}: ${b.detail}`);
  }
  for (const u of act.unexpected) add("unexpected", u.day, `${u.machine} marrow ${u.args.join(" ")} exit ${u.code}: ${u.detail.replace(/\/(?:private\/)?(?:var\/folders|tmp)\/\S*?marrow-test-\w+/g, "<root>")}`);
  for (const v of [...act.twoMachine.viewMismatches, ...act.twoMachine.viewFailures]) add("view-mismatch", v.day, `${v.machine} ${v.project}: ${JSON.stringify(v)}`);
  for (const l of act.twoMachine.losses) add("loss", l.createdDay, `${l.machine} lacks ${l.project} ${l.id}`);
  for (const c of act.twoMachine.contentLosses) add("loss", c.day, `${c.machine} ${c.project} ${c.file} lost: ${c.line.slice(0, 100)}`);
  return found;
}

export function findings(logs: SimLog[]): Finding[] {
  const all = new Map<string, Finding>();
  for (const log of logs) for (const [key, h] of Object.entries(detect(log))) {
    const f = all.get(key) ?? { key, ...META[key], hits: [] };
    f.hits.push({ seed: log.seed, ...h });
    all.set(key, f);
  }
  return [...all.values()].sort((a, b) => Object.keys(META).indexOf(a.key) - Object.keys(META).indexOf(b.key));
}
