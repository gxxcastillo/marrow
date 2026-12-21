// The ready set, computed from the ground-truth model with the definition marrow uses
// (src/thread-graph.ts): a thread is ready when it is open, every blocker is closed and every
// child is closed. A child is a thread whose parent is this thread, whatever its own status.
// `within` limits the graph to the threads one machine has seen: blockers and children outside
// it do not exist for that machine.
import type { Model, ModelThread } from "./model";

export function readySet(model: Model, project: string, within: ModelThread[] = model.threads(project)): string[] {
  const byKey = new Map(within.map((t) => [t.key, t]));
  const openChild = new Set(within.filter((t) => t.parent !== null && t.status !== "closed").map((t) => t.parent as string));
  return within
    .filter((t) => t.status === "open" && !openChild.has(t.key) && t.blockers.every((b) => !byKey.has(b) || byKey.get(b)?.status === "closed"))
    .map((t) => t.id)
    .sort();
}
