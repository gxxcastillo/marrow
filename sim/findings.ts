// Problems in marrow the run shows, read from the log. Each finding has one key, so the same problem
// seen in several seeds is listed once with every seed and day. Nothing here is a verdict on the sim.
import { dayOf } from "./analysis";
import type { OpRecord } from "./cli";
import type { Break } from "./invariants";
import type { SimLog } from "./run";
import { START } from "./world";
import type { ScenarioResult, Step } from "./scenario-ctx";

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
    title: "Conflict markers from a conflicted `git stash pop` are not refused or not reported", command: "marrow sync <project> (printed steps), then sync / status / doctor / thread list / thread show",
    why: "Both machines changed one file and the printed steps left marker lines in it. `sync` must refuse and change nothing, and `status`, `doctor`, `thread list` and `thread show` must each say so. At least one did not.",
  },
  "prefix-collision": {
    title: "A shared thread id prefix is not reported", command: "marrow sync <project>, marrow doctor",
    why: "Two threads made on different machines on one day share the five-character prefix, so `thread show <prefix>` is ambiguous. `doctor` owes one warning per shared prefix and the sync that pulls the second thread owes a `note:`. One of them is missing.",
  },
  "extra-prefix-warning": {
    title: "`doctor` prints a shared-prefix warning it does not owe", command: "marrow doctor",
    why: "`doctor` owes exactly one warning per prefix that two or more threads share, naming those threads. It printed a repeat, a prefix no two threads share, or other ids.",
  },
  "refresh-dirty": {
    title: "`refresh` leaves the memory checkout dirty", command: "marrow refresh, then marrow status / marrow sync",
    why: "After `refresh` the memory checkout reads uncommitted changes, although nothing else was edited since the last sync. `sync` counts them as local changes, so it refuses once the origin has moved. It does not fail the run.",
  },
  "stale-block": {
    title: "`doctor` warns about a stale working-memory block on a healthy fleet", command: "marrow doctor",
    why: "The README block variant depends on whether the project has thread record files. After a project's first thread file exists, `doctor` warns `stale marrow working-memory block` until `refresh` runs. Nothing is broken; the warning appears on a fleet that is being used as intended.",
  },
  "bare-doctor": {
    title: "`doctor` fails a project's parent-ignore check", command: "marrow doctor",
    why: "A bare container has no work tree, so there is nothing for it to ignore `.agents` in. `doctor` must not fail it.",
  },
  "manual-conflict": { title: "A manual conflict, refused by `sync` and settled by keeping both sides", command: "marrow sync <project> (printed steps)", why: "Both machines changed one file. This is handled behavior, listed to name the cause of a break." },
  "other-break": { title: "Invariant breaks with no known cause", command: "see the observed lines", why: "The checks found a state that the invariant forbids and no cause is known." },
  unexpected: { title: "Non-zero exits the sim did not expect", command: "see the observed lines", why: "The command failed in a way no known behavior explains." },
  "view-mismatch": { title: "A machine lists the wrong threads", command: "marrow thread list --all --json", why: "The listing differs from the threads the model says the machine should hold." },
  loss: { title: "Threads or lines are missing after the final syncs", command: "marrow sync, marrow thread list", why: "Data created or edited on one machine did not reach the other." },
  unhealthy: { title: "A fault scenario did not pass", command: "see the observed lines", why: "The scenario did not reach its condition, marrow did not report it, or the recovery steps did not restore the state from before." },
};

// Which finding a daily-check break belongs to, if its cause is known.
export function classifyBreak(b: Break): string | undefined {
  if (b.invariant === "sync-conflict") return "manual-conflict";
  if (b.invariant !== "doctor") return undefined;
  if (/does not ignore \.agents$/.test(b.detail)) return "bare-doctor";
  if (/stale marrow working-memory block/.test(b.detail)) return "stale-block";
  if (/share the prefix/.test(b.detail)) return b.detail.startsWith("missing expected line: ") ? "prefix-collision" : "extra-prefix-warning";
  return undefined;
}

// The problems of the earlier run whose counts a report always shows, zero included.
export const EARLIER = ["foreign-push", "stash-untracked", "stash-conflict", "prefix-collision", "refresh-dirty", "stale-block", "bare-doctor"];

// What marrow left out in a scenario that reached one of those problems; undefined when the scenario
// did not reach it. An empty list is the only proof of a fix.
export function missingFrom(s: ScenarioResult): string[] | undefined {
  const c = s.checks;
  const list = (k: string): string[] => (c[k] as string[] | undefined) ?? [];
  if (s.scenario === "divergent" && c.markersAfterPop) {
    return [...(c.refusedWithMarkers ? [] : ["the `sync` refusal"]), ...(c.headUnchanged ? [] : ["an unchanged HEAD"]),
      ...(c.indexUnchanged ? [] : ["an unchanged index"]), ...list("commandsWithoutNotice").map((x) => `a notice from ${x}`)];
  }
  if (s.scenario === "collision" && c.collided) {
    const silent = ["A", "B"].filter((m) => !list("prefixWarnings").some((l) => l.startsWith(`${m} `))).map((m) => `the doctor warning on ${m}`);
    return [...silent, ...(list("syncNotes").length ? [] : ["the sync note"])];
  }
  return undefined;
}

// Whether the run did what could show the problem, so a count of zero means something.
export function exercised(log: SimLog, key: string): boolean {
  const act = log.activity;
  if (!act) return false;
  const doctorRan = act.daily.some((d) => d.runs.doctor > 0);
  const ran = (command: string) => log.ops.some((o) => o.args[0] === command && o.code === 0);
  if (key === "stale-block") return doctorRan && log.ops.some((o) => o.args[0] === "thread" && o.args[1] === "create" && o.code === 0);
  if (key === "bare-doctor") return doctorRan; // the world always holds a bare container
  if (key === "refresh-dirty") return act.daily.length > 0 && ran("refresh");
  if (key === "stash-conflict" || key === "prefix-collision") {
    const scenario = key === "stash-conflict" ? "divergent" : "collision";
    return act.scenarios.some((s) => s.scenario === scenario && missingFrom(s) !== undefined);
  }
  return exercisedBySyncs(log.ops, key);
}

// `foreign-push` needs a `sync <p>` while another project's branch there is behind its origin;
// `stash-untracked` needs a refused sync with a thread file created since the last sync.
function exercisedBySyncs(ops: OpRecord[], key: string): boolean {
  const behind = new Set<string>(); // "machine project" the other machine has pushed to since
  const created = new Set<string>(); // "machine project" with a thread file not yet synced
  for (const o of ops) {
    const at = `${o.machine} ${o.args[o.args.indexOf("--project") + 1]}`;
    if (o.args[0] === "thread" && o.args[1] === "create" && o.code === 0 && o.args.includes("--project")) created.add(at);
    const p = o.args[1];
    if (o.args[0] !== "sync" || !p) continue;
    const here = `${o.machine} ${p}`;
    if (key === "foreign-push" && [...behind].some((b) => b.startsWith(`${o.machine} `) && b !== here)) return true;
    if (key === "stash-untracked" && created.has(here) && /reconcile manually:/.test(out(o))) return true;
    if (o.code !== 0) continue;
    behind.delete(here);
    created.delete(here);
    if (/: committed \(/.test(o.stdout)) behind.add(`${o.machine === "A" ? "B" : "A"} ${p}`);
  }
  return false;
}

// What marrow printed where one of those problems used to be.
export interface Evidence { shows: string; seed: number; day: number; text: string }

export function evidence(log: SimLog): Evidence[] {
  return (log.activity?.scenarios ?? []).flatMap((s): Evidence[] => {
    if (missingFrom(s)?.length !== 0) return [];
    const at = { seed: log.seed, day: s.day };
    const c = s.checks;
    const list = (k: string): string[] => (c[k] as string[] | undefined) ?? [];
    if (s.scenario === "collision") return [{ shows: "shared prefix: the `doctor` warnings and the `sync` note", ...at, text: [...list("prefixWarnings"), ...list("syncNotes")].join("\n") }];
    const refusal = step(s.observed, "sync, conflict markers");
    return [{ shows: "divergent edits: the `sync` refusal over conflict markers and the warnings", ...at, text: [refusal ? quote(refusal) : "", "HEAD unchanged: true; index unchanged: true", ...list("conflictNotices")].join("\n") }];
  });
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
  const rejectsOther = (o: OpRecord): boolean => [...out(o).matchAll(/! \[rejected\]\s+(\S+) ->/g)].some((m) => m[1] !== o.args[1]);
  for (const o of log.ops.filter((x) => x.args[0] === "sync" && x.code !== 0 && rejectsOther(x))) add("foreign-push", dayOf(o, START), quote(o));
  for (const r of act.twoMachine.reconciles) {
    const refusal = log.ops.find((o) => o.args[0] === "sync" && o.args[1] === r.project && o.machine === r.machine && dayOf(o, START) === r.day && /reconcile manually:/.test(out(o)));
    const nothing = r.failures.find((e) => /stash saved nothing/.test(e));
    if (nothing) add("stash-untracked", r.day, `${refusal ? quote(refusal) : ""}\n${nothing}`.trim());
  }
  for (const s of act.scenarios) {
    const c = s.checks;
    const missing = missingFrom(s);
    if (missing?.length) {
      if (s.scenario === "divergent") add("stash-conflict", s.day, `scenario divergent: missing ${missing.join(", ")}`);
      else add("prefix-collision", s.day, `prefix ${c.prefix} after ${c.attempts} create attempts; missing: ${missing.join(", ")}`);
    }
    if (s.healthy === false) add("unhealthy", s.day, `${s.scenario} (${s.project}): ${s.summary}`);
  }
  for (const d of act.daily) for (const o of d.observed) {
    if (o.kind === "dirty-after-refresh") add("refresh-dirty", d.day, `${o.machine} ${o.project}: ${o.detail}`);
    else if (/refresh/.test(o.detail)) add("refresh-dirty", d.day, `${o.machine} ${o.project}: refused sync; ${o.detail}`);
  }
  for (const d of act.daily) for (const b of d.breaks) {
    const key = classifyBreak(b);
    if (key === "manual-conflict") continue; // handled as designed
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
