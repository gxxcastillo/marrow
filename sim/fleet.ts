// Which machine is behind the shared origin, per project. A machine that syncs and commits
// something leaves the other one behind; the next op on that project starts with a sync.
import type { MachineName } from "./cli";

export const otherMachine = (m: MachineName): MachineName => (m === "A" ? "B" : "A");

export class Fleet {
  private behind = new Set<string>();
  private key = (m: MachineName, project: string) => `${m}:${project}`;

  isBehind(m: MachineName, project: string): boolean {
    return this.behind.has(this.key(m, project));
  }
  // `m` fetched and fast-forwarded to the origin.
  pulled(m: MachineName, project: string): void {
    this.behind.delete(this.key(m, project));
  }
  // `m` pushed new commits, so the other machine no longer has them.
  pushed(m: MachineName, project: string): void {
    this.behind.add(this.key(otherMachine(m), project));
  }
}
