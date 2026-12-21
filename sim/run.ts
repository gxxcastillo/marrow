// Entry point: `bun run sim -- --days N --seed S [--out file] [--report dir] [--no-probe] [--keep]`.
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { commandKey, withoutWallTime, type OpRecord, type World } from "./cli";
import { runProbes, spawnCost, type Coverage, type CommandCost } from "./probe";
import { SCENARIOS, type ScenarioName } from "./calendar-b";
import { runActivity, runCalendarOnly, type ActivityLog, type ScenarioOptions } from "./drive";
import { realEnv } from "./env";
import { assertOutputPath } from "./guard";
import { DEFAULT_PROFILE, validateProfile, type Profile } from "./profile";
import { printInvariants, printTwoMachine } from "./report";
import { writeReport } from "./summarize";
import { timingByDay, type Timing } from "./timing";
import { START, buildWorld, setupWorld } from "./world";

export interface SimLog {
  seed: number;
  days: number;
  bun: string;
  ops: OpRecord[];
  activity?: ActivityLog;
  timing?: Timing;
  summary: { attachesPerMachine: Record<string, number>; syncsPerMachine: Record<string, number>; exitCodes: Record<string, number>; allZero: boolean };
  spawnCost?: CommandCost[];
  preloadCoverage?: Coverage[];
  probeOps?: OpRecord[];
  wallMs: number;
}

const countBy = (xs: string[]): Record<string, number> => xs.reduce<Record<string, number>>((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {});
const count = (ops: OpRecord[], key: string, machine: string): number =>
  ops.filter((o) => commandKey(o.args) === key && o.machine === machine).length;

export async function runSim(opts: { seed: number; days: number; probe: boolean; keep?: boolean; activity?: boolean; profile?: Profile; scale?: number; scenarios?: ScenarioOptions }): Promise<SimLog> {
  const started = performance.now();
  const worlds: World[] = [];
  try {
    const world = await buildWorld(opts.seed);
    worlds.push(world);
    await setupWorld(world, opts.days);
    const setupOps = world.ops.slice();
    const exitCodes: Record<string, number> = {};
    for (const o of setupOps) exitCodes[String(o.code)] = (exitCodes[String(o.code)] ?? 0) + 1;
    const activity = opts.activity === false ? undefined : await runActivity(realEnv(world), opts.seed, opts.days, opts.profile ?? DEFAULT_PROFILE, true, opts.scale, opts.scenarios);
    const log: SimLog = {
      seed: opts.seed, days: opts.days, bun: Bun.version, ops: world.ops,
      ...(activity ? { activity, timing: timingByDay(world.ops, START) } : {}),
      summary: {
        attachesPerMachine: { A: count(setupOps, "attach", "A"), B: count(setupOps, "attach", "B") },
        syncsPerMachine: { A: count(setupOps, "sync", "A"), B: count(setupOps, "sync", "B") },
        exitCodes, allZero: setupOps.every((o) => o.code === 0),
      },
      wallMs: 0,
    };
    if (opts.probe) {
      const probeWorld = await buildWorld(opts.seed);
      worlds.push(probeWorld);
      log.preloadCoverage = await runProbes(probeWorld);
      log.probeOps = probeWorld.ops;
      log.spawnCost = spawnCost([...world.ops, ...probeWorld.ops]);
    }
    log.wallMs = Math.round(performance.now() - started);
    return log;
  } finally {
    if (!opts.keep) for (const w of worlds) await rm(w.root, { recursive: true, force: true });
  }
}

export { withoutWallTime };

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2).filter((a) => a !== "--"),
    options: {
      days: { type: "string", default: "1" }, seed: { type: "string", default: "1" }, out: { type: "string" }, report: { type: "string" },
      profile: { type: "string" }, scale: { type: "string" }, "calendar-only": { type: "boolean", default: false }, "no-activity": { type: "boolean", default: false },
      "no-scenarios": { type: "boolean", default: false }, "scenario-days": { type: "string" }, "no-probe": { type: "boolean", default: false }, keep: { type: "boolean", default: false },
    },
  });
  const days = Number(values.days);
  const seed = Number(values.seed);
  const scale = values.scale === undefined ? undefined : Number(values.scale);
  if (!Number.isInteger(days) || days < 1 || !Number.isInteger(seed) || (scale !== undefined && !(scale > 0))) {
    console.error("usage: bun run sim -- --days <N> --seed <int> [--out <file>] [--report <dir>] [--profile <file>] [--scale <f>] [--calendar-only] [--no-activity] [--no-scenarios] [--scenario-days name=day,...] [--no-probe] [--keep]");
    process.exit(2);
  }
  const pinned: Partial<Record<ScenarioName, number>> = {};
  for (const pair of (values["scenario-days"] ?? "").split(",").filter(Boolean)) {
    const [name, day = ""] = pair.split("=");
    if (!(SCENARIOS as readonly string[]).includes(name) || !/^\d+$/.test(day) || Number(day) >= days) {
      console.error(`sim: --scenario-days wants name=day with a name in ${SCENARIOS.join(", ")} and a day in 0..${days - 1}, got "${pair}"`);
      process.exit(2);
    }
    pinned[name as ScenarioName] = Number(day);
  }
  const scenarios: ScenarioOptions = { enabled: !values["no-scenarios"], days: pinned };
  const profile = values.profile ? validateProfile(await Bun.file(values.profile).json()) : DEFAULT_PROFILE;
  const out = values.out ?? path.join(tmpdir(), "marrow-sim-out", `sim-seed${seed}-${days}d.json`);
  try {
    assertOutputPath(out);
    if (values.report) assertOutputPath(values.report);
  } catch (e) {
    console.error(String((e as Error).message));
    process.exit(2);
  }
  await mkdir(path.dirname(out), { recursive: true });
  if (values["calendar-only"]) {
    const activity = await runCalendarOnly(seed, days, profile, scale);
    await Bun.write(out, JSON.stringify({ seed, days, activity }, null, 2) + "\n");
    console.log(`calendar-only log: ${out}`);
    console.log(`threads ${activity.threads.total}: ${JSON.stringify(activity.threads.perProject)}`);
    console.log(`ops ${JSON.stringify(activity.scale.opCounts)}, estimated ${activity.scale.estimatedMs} ms, scale ${activity.scale.factor}`);
    process.exit(0);
  }
  const log = await runSim({ seed, days, probe: !values["no-probe"], keep: values.keep, activity: !values["no-activity"], profile, scale, scenarios });
  await Bun.write(out, JSON.stringify(log, null, 2) + "\n");
  if (values.report) {
    if (log.activity) console.log(`report: ${await writeReport(values.report, [log])}`);
    else console.log("report: skipped, the run has no activity");
  }
  const uncovered = (log.preloadCoverage ?? []).filter((c) => !c.covered);
  console.log(`log: ${out}`);
  console.log(`ops: ${log.ops.length}, setup exit codes: ${JSON.stringify(log.summary.exitCodes)}, wall ${log.wallMs} ms`);
  for (const c of log.preloadCoverage ?? []) console.log(`preload ${c.covered ? "ok  " : "MISS"} ${c.command}: ${c.observed}`);
  const act = log.activity;
  if (act) {
    console.log(`threads ${act.threads.total}: ${JSON.stringify(act.threads.perProject)}`);
    console.log(`roles ${JSON.stringify(act.roles)}; scale ${act.scale.factor} (${act.scale.source}; estimate ${act.scale.estimatedMs} ms, budget ${act.scale.budgetMs} ms)`);
    console.log(`cli calls ${JSON.stringify(act.cliCalls)}; hand edits ${act.handEdits.count} ${JSON.stringify(act.handEdits.byKind)}`);
    console.log(`expected non-zero exits: ${act.expectedFailures.length} ${JSON.stringify(countBy(act.expectedFailures.map((f) => f.args[0])))}; expected refusals: ${act.expectedRefusals.length} ${JSON.stringify(countBy(act.expectedRefusals.map((r) => r.kind)))}`);
    console.log(`!!! UNEXPECTED non-zero exits or accepted refusals: ${act.unexpected.length}${act.unexpected.length ? " (listed below, also in the log under activity.unexpected)" : ""}`);
    for (const u of act.unexpected) console.log(`  UNEXPECTED seq ${u.seq} day ${u.day} exit ${u.code}: ${u.args.join(" ")} :: ${u.detail}`);
    for (const c of act.check?.checks ?? []) {
      console.log(`check ${c.countsMatch && c.idsMatch && c.fieldMismatches.length === 0 && c.enough ? "ok  " : "MISS"} ${c.project}: model ${JSON.stringify(c.model)} vs list ${JSON.stringify(c.actual)}${c.fieldMismatches.length ? `, ${c.fieldMismatches.length} field mismatches: ${c.fieldMismatches.slice(0, 5).join(" ")}` : ""}${c.enough ? "" : ", too few threads"}`);
    }
    for (const f of act.check?.listFailures ?? []) console.log(`check MISS ${f}`);
    printTwoMachine(act, log.timing);
    printInvariants(act);
  }
  process.exit(log.summary.allZero && uncovered.length === 0 && (act?.check?.allMatch ?? true) ? 0 : 1);
}
