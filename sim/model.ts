// Ground truth: every thread the sim creates, tracked by a stable key. The real id changes on
// rename, so parents and blockers refer to keys. A thread's dependencies are its blockers and its
// children (a parent waits on its children), and that graph must stay acyclic.
export interface ModelThread {
  key: string;
  id: string; // current id
  title: string;
  parent: string | null; // key
  blockers: string[]; // keys
  status: "open" | "closed";
  createdDay: number;
}

export interface IllegalCase {
  kind: "close-with-open-child" | "parent-cycle" | "blocker-cycle";
  key: string; // the thread the command targets
  target?: string; // the parent or blocker to set
}

export class Model {
  private byProject = new Map<string, Map<string, ModelThread>>();
  private seq = 0;

  threads(project: string): ModelThread[] {
    return [...(this.byProject.get(project)?.values() ?? [])];
  }
  open(project: string): ModelThread[] {
    return this.threads(project).filter((t) => t.status === "open");
  }
  // Open threads with no open child: marrow refuses to close a thread that still has unfinished children.
  closable(project: string): ModelThread[] {
    const open = this.open(project);
    const parents = new Set(open.map((t) => t.parent));
    return open.filter((t) => !parents.has(t.key));
  }
  get(project: string, key: string): ModelThread {
    const t = this.byProject.get(project)?.get(key);
    if (!t) throw new Error(`model: no thread ${key} in ${project}`);
    return t;
  }
  projects(): string[] {
    return [...this.byProject.keys()];
  }

  add(project: string, t: Omit<ModelThread, "key" | "status">): ModelThread {
    const thread: ModelThread = { ...t, key: `t${++this.seq}`, status: "open" };
    if (!this.byProject.has(project)) this.byProject.set(project, new Map());
    this.byProject.get(project)!.set(thread.key, thread);
    return thread;
  }

  private deps(project: string, key: string, extra: [string, string][]): string[] {
    const all = this.threads(project);
    const out = new Set<string>(this.get(project, key).blockers);
    for (const t of all) if (t.parent === key) out.add(t.key);
    for (const [from, to] of extra) if (from === key) out.add(to);
    return [...out];
  }

  // True when `from` reaches `to` through blockers and children, counting `extra` edges.
  reaches(project: string, from: string, to: string, extra: [string, string][] = []): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const k = stack.pop()!;
      if (k === to) return true;
      if (seen.has(k)) continue;
      seen.add(k);
      const known = this.byProject.get(project)?.has(k);
      if (!known) {
        for (const [f, t] of extra) if (f === k) stack.push(t);
        continue;
      }
      stack.push(...this.deps(project, k, extra));
    }
    return false;
  }

  // Could a new thread with this parent and blocker exist without a wait cycle?
  createOk(project: string, parent: string | null, blocker: string | null): boolean {
    if (!parent || !blocker) return true;
    return !this.reaches(project, blocker, parent, [[parent, "NEW"], ["NEW", blocker]]);
  }
  reparentOk(project: string, key: string, parent: string): boolean {
    return key !== parent && !this.reaches(project, key, parent);
  }
  blockerOk(project: string, key: string, blocker: string): boolean {
    return key !== blocker && !this.get(project, key).blockers.includes(blocker) && !this.reaches(project, blocker, key);
  }

  // Operations marrow must refuse, each confirmed illegal by this model's own checks.
  illegal(project: string): IllegalCase[] {
    const open = this.open(project);
    const out: IllegalCase[] = [];
    for (const t of open) {
      const kids = open.filter((c) => c.parent === t.key);
      if (kids.length > 0) out.push({ kind: "close-with-open-child", key: t.key });
      for (const c of kids) {
        if (!this.reparentOk(project, t.key, c.key)) out.push({ kind: "parent-cycle", key: t.key, target: c.key });
        if (!this.blockerOk(project, c.key, t.key)) out.push({ kind: "blocker-cycle", key: c.key, target: t.key });
      }
      for (const b of t.blockers) {
        const blocker = this.get(project, b);
        if (blocker.status === "open" && !this.blockerOk(project, blocker.key, t.key)) out.push({ kind: "blocker-cycle", key: blocker.key, target: t.key });
      }
    }
    return out;
  }

  counts(project: string): { total: number; open: number; closed: number } {
    const list = this.threads(project);
    const open = list.filter((t) => t.status === "open").length;
    return { total: list.length, open, closed: list.length - open };
  }
  // Ids of open threads whose blockers are all closed.
  readyIds(project: string): string[] {
    const list = this.threads(project);
    return list
      .filter((t) => t.status === "open" && t.blockers.every((b) => this.get(project, b).status === "closed"))
      .map((t) => t.id)
      .sort();
  }
}
