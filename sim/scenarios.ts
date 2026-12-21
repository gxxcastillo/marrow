// Picks a project for each scenario and runs it.
import { runCollision } from "./collision";
import type { Env, Executor } from "./activity";
import type { MachineName } from "./cli";
import { runCorruptIndex, runDuplicateNote, runReadonly } from "./faults";
import { runDivergent, runStaleStamp } from "./faults-sync";
import type { Fleet } from "./fleet";
import type { Model } from "./model";
import { Rng } from "./rng";
import { ScenarioCtx, type ScenarioResult } from "./scenario-ctx";
import type { ScenarioName } from "./calendar-b";

type Run = (ctx: ScenarioCtx) => Promise<ScenarioResult>;
const RUNNERS: Record<ScenarioName, Run> = {
  collision: runCollision, readonly: runReadonly, "duplicate-note": runDuplicateNote,
  "corrupt-index": runCorruptIndex, "stale-stamp": runStaleStamp, divergent: runDivergent,
};

// The stale stamp needs a project whose parent has its own commits; the bare container has none.
export const pickProject = (name: ScenarioName, env: Env, seed: number): string => {
  const eligible = name === "stale-stamp" ? env.projects.filter((p) => !env.bare.includes(p)) : env.projects;
  const rng = new Rng(seed ^ 0x5ce0 ^ [...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7));
  return rng.pick(eligible);
};

export async function runScenario(
  name: ScenarioName, day: number, startOffsetSec: number, seed: number,
  env: Env, model: Model, fleet: Fleet, ex: Record<MachineName, Executor>,
): Promise<ScenarioResult> {
  if (!env.fx) throw new Error("sim: scenarios need the real world");
  const project = pickProject(name, env, seed);
  const ctx = new ScenarioCtx(name, day, project, startOffsetSec, env, env.fx, model, fleet, ex, new Rng(seed ^ day), env.start);
  try {
    return await RUNNERS[name](ctx);
  } catch (e) {
    // A scenario that throws is a finding of its own; the run goes on from whatever state it left.
    ctx.result.healthy = false;
    ctx.result.summary = `the scenario stopped with an error: ${(e as Error).message.split("\n")[0]}`;
    ctx.note(`error: ${(e as Error).stack?.split("\n").slice(0, 4).join(" | ")}`);
    return ctx.result;
  }
}
