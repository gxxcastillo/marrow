// Preloaded into the spawned CLI (`bun --preload sim/clock.ts bin/marrow ...`). Freezes the
// global Date at the instant in SIM_NOW (ISO 8601). Covers `new Date()`, `Date.now()` and
// `Date()`; calls with arguments, `Date.parse` and `Date.UTC` keep their real behavior.
// SIM_RANDOM seeds `crypto.getRandomValues` (below). Nothing in src/ knows about this file.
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

// SIM_RANDOM (an integer) replaces `crypto.getRandomValues` with a seeded stream, so thread id
// suffixes repeat for a given seed and op. `crypto.randomUUID` is left alone: uuids only name
// lock, temp and backup files, and the log normalizes them.
const seedText = process.env.SIM_RANDOM;
if (seedText !== undefined) {
  let state = Number(seedText) >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const fill = <T extends ArrayBufferView>(view: T): T => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 0xff;
    return view;
  };
  Object.defineProperty(globalThis.crypto, "getRandomValues", { value: fill, writable: true, configurable: true });
}
