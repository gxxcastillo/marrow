// What makes a run fail. A manual conflict that marrow handled as designed is not a failure: `sync`
// refuses, the sim follows the printed steps and the conflict is reported.
import type { SimLog } from "./run";

// One line per cause; empty means the run passes.
export function gateFailures(log: Pick<SimLog, "summary" | "activity" | "preloadCoverage">): string[] {
  const out: string[] = [];
  const count = (n: number, what: string): void => { if (n > 0) out.push(`${what}: ${n}`); };
  if (!log.summary.allZero) out.push("a setup call exited non-zero");
  count((log.preloadCoverage ?? []).filter((c) => !c.covered).length, "preload probes missed");
  const act = log.activity;
  if (!act) return out;
  const two = act.twoMachine;
  if (act.check && !act.check.allMatch) out.push("the final model check on A did not match");
  if (two.checkB && !two.checkB.allMatch) out.push("the final model check on B did not match");
  count(two.losses.length, "threads lost");
  count(two.contentLosses.length, "content lines lost");
  count(two.viewMismatches.length + two.viewFailures.length, "view problems");
  count(act.unexpected.length, "unclassified unexpected exits");
  count(two.reconciles.filter((r) => r.failures.length > 0 || r.blocked).length, "reconcile failures");
  // A scenario that could not run (`healthy: null`) has not shown a recovery.
  count(act.scenarios.filter((s) => s.healthy !== true).length, "unhealthy scenarios");
  count(act.daily.flatMap((d) => d.breaks).filter((b) => !b.known).length, "invariant breaks without a known cause");
  return out;
}

export const exitCode = (log: Parameters<typeof gateFailures>[0]): 0 | 1 => (gateFailures(log).length === 0 ? 0 : 1);
