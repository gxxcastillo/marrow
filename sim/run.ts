// Entry point: `bun run sim -- --days N --seed S [--out file] [--no-probe] [--keep]`.
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { commandKey, withoutWallTime, type OpRecord, type World } from "./cli";
import { runProbes, spawnCost, type Coverage, type CommandCost } from "./probe";
import { buildWorld, setupWorld } from "./world";

export interface SimLog {
  seed: number;
  days: number;
  bun: string;
  ops: OpRecord[];
  summary: { attachesPerMachine: Record<string, number>; syncsPerMachine: Record<string, number>; exitCodes: Record<string, number>; allZero: boolean };
  spawnCost?: CommandCost[];
  preloadCoverage?: Coverage[];
  probeOps?: OpRecord[];
  wallMs: number;
}

const count = (ops: OpRecord[], key: string, machine: string): number =>
  ops.filter((o) => commandKey(o.args) === key && o.machine === machine).length;

export async function runSim(opts: { seed: number; days: number; probe: boolean; keep?: boolean }): Promise<SimLog> {
  const started = performance.now();
  const worlds: World[] = [];
  try {
    const world = await buildWorld(opts.seed);
    worlds.push(world);
    await setupWorld(world, opts.days);
    const exitCodes: Record<string, number> = {};
    for (const o of world.ops) exitCodes[String(o.code)] = (exitCodes[String(o.code)] ?? 0) + 1;
    const log: SimLog = {
      seed: opts.seed, days: opts.days, bun: Bun.version, ops: world.ops,
      summary: {
        attachesPerMachine: { A: count(world.ops, "attach", "A"), B: count(world.ops, "attach", "B") },
        syncsPerMachine: { A: count(world.ops, "sync", "A"), B: count(world.ops, "sync", "B") },
        exitCodes, allZero: world.ops.every((o) => o.code === 0),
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
      days: { type: "string", default: "1" }, seed: { type: "string", default: "1" }, out: { type: "string" },
      "no-probe": { type: "boolean", default: false }, keep: { type: "boolean", default: false },
    },
  });
  const days = Number(values.days);
  const seed = Number(values.seed);
  if (!Number.isInteger(days) || days < 1 || !Number.isInteger(seed)) {
    console.error("usage: bun run sim -- --days <N>=1> --seed <int> [--out <file>] [--no-probe] [--keep]");
    process.exit(2);
  }
  const log = await runSim({ seed, days, probe: !values["no-probe"], keep: values.keep });
  const out = values.out ?? path.join(tmpdir(), "marrow-sim-out", `sim-seed${seed}-${days}d.json`);
  await mkdir(path.dirname(out), { recursive: true });
  await Bun.write(out, JSON.stringify(log, null, 2) + "\n");
  const uncovered = (log.preloadCoverage ?? []).filter((c) => !c.covered);
  console.log(`log: ${out}`);
  console.log(`ops: ${log.ops.length}, exit codes: ${JSON.stringify(log.summary.exitCodes)}, wall ${log.wallMs} ms`);
  for (const c of log.preloadCoverage ?? []) console.log(`preload ${c.covered ? "ok  " : "MISS"} ${c.command}: ${c.observed}`);
  process.exit(log.summary.allZero && uncovered.length === 0 ? 0 : 1);
}
