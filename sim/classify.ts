// Non-zero exits that are known marrow behavior, not surprises. Anything else is unexpected.

// The branches `git push` rejected as non-fast-forward, when that is the only thing wrong: the
// output has exactly one `push: ERROR` line, no other WARN or ERROR line (a `fetch:` one included)
// and every rejection is a branch other than `own`, the project's own vault branch.
// `sync <project>` pushes every attached branch but only fast-forwards the named one, so a branch
// the other machine moved is rejected.
export function rejectedBranches(output: string, own: string): string[] | undefined {
  const lines = output.split("\n");
  const flagged = lines.filter((l) => /\b(WARN|ERROR)\b/.test(l));
  if (flagged.length !== 1 || !/^push: ERROR/.test(flagged[0])) return undefined;
  const marked = lines.filter((l) => /^\s*!\s/.test(l));
  const rejected = marked.flatMap((l) => {
    const m = /^\s*!\s+\[rejected\]\s+(\S+)\s+->\s+(\S+)\s+\(non-fast-forward\)\s*$/.exec(l);
    return m ? [[m[1], m[2]]] : [];
  });
  if (rejected.length === 0 || rejected.length !== marked.length) return undefined;
  return rejected.some((pair) => pair.includes(own)) ? undefined : rejected.map((pair) => pair[1]);
}

// The detail to record when a failed call is a known marrow behavior.
// `branch` is the project's own vault branch; without it a sync failure cannot be judged.
export function expectedFailure(args: string[], r: { code: number; stdout: string; stderr: string }, bare: string[], branch?: string): string | undefined {
  if (r.code !== 1) return undefined;
  if (args[0] === "doctor" && r.stderr.trim() === "") {
    // A FAIL on the bare container's ignore check: `FAIL  <bare project>: parent repo (<path>) does not ignore .agents`.
    const fails = r.stdout.split("\n").filter((l) => l.startsWith("FAIL"));
    const parsed = fails.map((l) => /^FAIL {2}(\S+): parent repo \(.+\) does not ignore \.agents$/.exec(l));
    return fails.length > 0 && parsed.every((m) => m !== null && bare.includes(m[1])) ? fails.join(" | ") : undefined;
  }
  if (args[0] === "sync" && args[1] && branch) {
    const rejected = rejectedBranches(`${r.stdout}\n${r.stderr}`, branch); // marrow prints the push failure on stderr
    if (rejected) return `push rejected (non-fast-forward) for other branches: ${rejected.join(", ")}; ${branch} was pushed`;
  }
  return undefined;
}

// A sync that did its job for `project` even though the exit code is 1.
export const syncDone = (project: string, r: { code: number; stdout: string; stderr: string }, branch?: string): boolean =>
  r.code === 0 || expectedFailure(["sync", project], r, [], branch) !== undefined;
