import { git } from "./git";

export type IdentityRole = "author" | "committer";

// Asks git which identities it would commit with in the vault, via `git var`. This honors
// every source git does (vault config, global/system config, GIT_AUTHOR_*/GIT_COMMITTER_*
// environment variables, `user.useConfigOnly`) and writes nothing — no test commit. The
// parent project's config is never consulted and never copied. Returns the roles git
// cannot resolve; empty means both are usable. Output is discarded so identity values and
// auto-detected host details never reach marrow's messages.
export async function failedIdentityRoles(vault: string): Promise<IdentityRole[]> {
  const probes = [["author", "GIT_AUTHOR_IDENT"], ["committer", "GIT_COMMITTER_IDENT"]] as const;
  const codes = await Promise.all(probes.map(([, variable]) => git(["var", variable], vault).then((r) => r.code)));
  return probes.flatMap(([role], i) => (codes[i] === 0 ? [] : [role]));
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function configCommands(vault: string): string[] {
  const q = shellQuote(vault);
  return [`git -C ${q} config user.name "Your Name"`, `git -C ${q} config user.email "you@example.com"`];
}

function summary(vault: string, roles: IdentityRole[], where: string): string {
  return `git has no usable ${roles.join(" and ")} identity in the ${where} at ${vault}`;
}

// The error attach prints before changing any project file, branch or worktree. It never
// prints identity values and never suggests deleting a branch or discarding files.
function identityErrorMessage(vault: string, roles: IdentityRole[]): string {
  return [
    `${summary(vault, roles, "marrow vault")}; no project files, branches or worktrees were changed`,
    "marrow commits in the vault, a separate git repository. Git config in the project does not apply to it.",
    "Set a name and email for the vault, then re-run this command:",
    ...configCommands(vault).map((c) => `  ${c}`),
    "GIT_AUTHOR_NAME/GIT_AUTHOR_EMAIL and GIT_COMMITTER_NAME/GIT_COMMITTER_EMAIL also work.",
  ].join("\n");
}

export async function requireVaultIdentity(vault: string): Promise<void> {
  const failed = await failedIdentityRoles(vault);
  if (failed.length > 0) throw new Error(identityErrorMessage(vault, failed));
}

// One-line form for `doctor`: null when usable, otherwise the FAIL text.
export async function identityFailure(vault: string): Promise<string | null> {
  const failed = await failedIdentityRoles(vault);
  if (failed.length === 0) return null;
  const commands = configCommands(vault).map((c) => `\`${c}\``).join(" and ");
  return `${summary(vault, failed, "vault")}, so marrow cannot commit; run ${commands} (project git config does not apply to the vault)`;
}
