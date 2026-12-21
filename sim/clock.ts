// Preloaded into the spawned CLI (`bun --preload sim/clock.ts bin/marrow ...`). Freezes the
// global Date at the instant in SIM_NOW (ISO 8601). Covers `new Date()`, `Date.now()` and
// `Date()`; calls with arguments, `Date.parse` and `Date.UTC` keep their real behavior.
// Nothing in src/ knows about this file.
const raw = process.env.SIM_NOW;
if (raw) {
  const fixed = Date.parse(raw);
  if (Number.isNaN(fixed)) throw new Error(`SIM_NOW is not a date: ${raw}`);
  const RealDate = Date;
  const fixedNow = () => fixed;
  const FakeDate = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      args.length === 0 ? Reflect.construct(target, [fixed], newTarget) : Reflect.construct(target, args, newTarget),
    apply: () => new RealDate(fixed).toString(),
    get: (target, prop, receiver) => (prop === "now" ? fixedNow : Reflect.get(target, prop, receiver)),
  });
  Object.defineProperty(RealDate.prototype, "constructor", { value: FakeDate, writable: true, configurable: true });
  globalThis.Date = FakeDate;
}
