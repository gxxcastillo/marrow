import { describe, expect, test } from "bun:test";
import type { Env } from "./activity";
import { statusColumns } from "./faults-sync";
import { Fleet } from "./fleet";
import { exitCode, gateFailures } from "./gate";
import { dailyChecks, type DayRecord } from "./invariants";
import { Model } from "./model";
import { Tracker } from "./tracker";

const ENV = "WARN  gh not available; skipped origin visibility check\nWARN  bin/marrow is not on PATH\n";
const IDS = ["abcde1", "abcde2"];
const SHARED = `WARN  p: threads ${IDS.join(", ")} share the prefix abcde; refer to them by full id\n`;
const STATUS = "1 project: all clean, all synced\n\nPROJECT  KEY  STATUS  LAST COMMIT\n------  ---  ------  -----------\n/a  p  clean, synced  x\n";

// One day of invariants over scripted command output: two open threads that share a prefix.
async function day(out: { doctor?: string; status?: string }, prepare: (model: Model, fleet: Fleet) => void = () => {}): Promise<DayRecord> {
  const model = new Model();
  const fleet = new Fleet();
  for (const id of IDS) model.add("p", { id, title: id, parent: null, blockers: [], createdDay: 0 }, "A");
  prepare(model, fleet);
  const stdout = (args: string[]) =>
    args[0] === "doctor" ? (out.doctor ?? `${SHARED}${ENV}doctor: OK (3 warnings)\n`)
    : args[0] === "status" ? (out.status ?? STATUS)
    : JSON.stringify(IDS.map((id) => ({ id })));
  const env = {
    start: "2026-01-05T09:00:00Z", projects: ["p"], bare: [],
    async run(args: string[]) { return { seq: 0, code: 0, stdout: stdout(args), stderr: "", ms: 1 }; },
  } as unknown as Env;
  return dailyChecks({ env, day: 0, machines: ["A"], model, fleet, tracker: new Tracker(), scenarios: [], reconciles: [] });
}

function log(daily: DayRecord[]): Parameters<typeof gateFailures>[0] {
  return {
    summary: { allZero: true }, preloadCoverage: [],
    activity: { twoMachine: { losses: [], contentLosses: [], viewMismatches: [], viewFailures: [], reconciles: [] }, unexpected: [], scenarios: [], daily },
  } as unknown as Parameters<typeof gateFailures>[0];
}

describe("run exit code", () => {
  test("a day with exactly the expected warnings passes", async () => {
    const rec = await day({});
    expect(rec.breaks).toEqual([]);
    expect(exitCode(log([rec]))).toBe(0);
  });
  const broken: [string, Parameters<typeof day>[0], DayRecord["breaks"][number]["invariant"]][] = [
    ["a missing shared-prefix warning", { doctor: `${ENV}doctor: OK (2 warnings)\n` }, "doctor"],
    ["an extra doctor warning", { doctor: `${SHARED}WARN  p: something else\n${ENV}doctor: OK (4 warnings)\n` }, "doctor"],
    ["a repeated environment warning", { doctor: `${SHARED}${ENV}WARN  bin/marrow is not on PATH\ndoctor: OK (4 warnings)\n` }, "doctor"],
    ["a status invariant break", { status: "nonsense\n" }, "status"],
  ];
  for (const [name, out, invariant] of broken) {
    test(`${name} fails the run`, async () => {
      const rec = await day(out);
      expect(rec.breaks.map((b) => b.invariant)).toEqual([invariant]);
      expect(gateFailures(log([rec]))).toEqual(["invariant breaks without a known cause: 1"]);
      expect(exitCode(log([rec]))).toBe(1);
    });
  }
  // B renames a thread it shares a prefix with; `doctor` on A still prints the id A has.
  const renamedOnB = (pulled: boolean) => (model: Model, fleet: Fleet) => {
    const t = model.visible("p", "A")[0];
    t.id = "abcde-renamed";
    model.touch(t, "B", 0);
    if (!pulled) fleet.pushed("B", "p");
  };
  test("a rename A has not pulled does not fail the run, and is recorded as a skip", async () => {
    const rec = await day({}, renamedOnB(false));
    expect(rec.breaks).toEqual([]);
    expect(rec.skips.filter((s) => s.invariant === "doctor").map((s) => s.project)).toEqual(["p"]);
  });
  test("an old id after the rename was pulled, or a missing warning before, still fails", async () => {
    expect((await day({}, renamedOnB(true))).breaks.length).toBeGreaterThan(0);
    expect((await day({ doctor: `${ENV}doctor: OK (2 warnings)\n` }, renamedOnB(false))).breaks.map((b) => b.invariant)).toEqual(["doctor"]);
  });
  test("a later commit alone does not make a stale-stamp recovery unhealthy", () => {
    const row = (status: string, time: string) => `<root>/dev/p  p  ${status}  2026-01-08 sync 2026-01-08T${time}`;
    expect(statusColumns(row("clean, synced", "20:02:00"))).toBe(statusColumns(row("clean, synced", "20:06:00")));
    expect(statusColumns(row("clean, synced", "20:02:00"))).not.toBe(statusColumns(row("clean, 1 to push", "20:02:00")));
  });
  test("a manual conflict that was handled does not fail the run", () => {
    const daily = [{ breaks: [{ invariant: "sync-conflict", day: 0, detail: "x", known: "k" }] }] as unknown as DayRecord[];
    expect(exitCode(log(daily))).toBe(0);
  });
  test("losses, view problems, unexpected exits, failed reconciles and unhealthy scenarios each fail it", () => {
    const cases: [string, unknown][] = [["losses", [{}]], ["contentLosses", [{}]], ["viewMismatches", [{}]], ["viewFailures", [{}]], ["reconciles", [{ failures: ["x"] }]]];
    for (const [key, value] of cases) {
      const l = log([]);
      Object.assign(l.activity!.twoMachine, { [key]: value });
      expect(exitCode(l)).toBe(1);
    }
    for (const [key, value] of [["unexpected", [{}]], ["scenarios", [{ healthy: null }]]] as [string, unknown][]) {
      const l = log([]);
      Object.assign(l.activity!, { [key]: value });
      expect(exitCode(l)).toBe(1);
    }
  });
});
