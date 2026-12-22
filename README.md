# marrow

marrow privately versions and syncs per-project agent working memory without putting that
memory in each project's own git history. Attached projects get a vault-backed worktree
for their local memory directory, one private branch per project.

marrow preserves private working memory. It does not define or replace a project's
shared sources of truth.

This repo is the CLI tool. The vault is a separate repo under `MARROW_HOME` (default
`~/.marrow`) that holds the memory branches and must stay **private**.

## User Guide

### Requirements

- [Bun](https://bun.sh) and git 2.42+ (needed for `git worktree add --orphan`).
- [`rg`](https://github.com/BurntSushi/ripgrep) (ripgrep) — needed for `marrow grep`.
- [`gh`](https://cli.github.com) (GitHub CLI) — needed for `marrow publish`, which creates
  the vault's private GitHub remote. `marrow doctor` also uses it, when present, to
  confirm that remote is actually private; without `gh` on `PATH`, doctor still runs, it
  just WARNs instead of confirming visibility. See "Remotes and visibility" below for
  what each command checks.

Developed and tested on macOS and Linux. Native Windows is not supported or claimed — WSL
should work like Linux but is untested.

### Install

```
curl -fsSL https://raw.githubusercontent.com/gxxcastillo/marrow/main/bin/install | bash
```

Clones the tool to `~/.local/share/marrow`, then symlinks `bin/marrow` onto
`~/.local/bin` and creates the vault at `MARROW_HOME` (default `~/.marrow`). Safe to
re-run — it updates the existing clone in place, reporting `already up to date` or
exactly what changed. `bin/uninstall` reverses it: removes the clone and its
`~/.local/bin/marrow` symlink, but leaves the vault (your project data, under
`MARROW_HOME`) untouched. `bin/uninstall` refuses, and removes nothing, when the vault is
at or inside the clone (compared by physical path, so symlinks and `..` count). Move the
vault outside, or set `MARROW_HOME` to a path outside, then rerun. The tool checkout and the vault
intentionally live on separate deletion boundaries — one is disposable, the other is not (`spec/architecture.md` → "Two
repos: tool and vault").

Confirm the install:

```
marrow --version
marrow doctor
```

`doctor` on a brand-new vault reports a clean, empty state — that's expected before you've
attached anything.

If the shell answers `marrow: command not found`, `~/.local/bin` is not on its `PATH`
(`bin/setup` prints a warning when that is so). Run this in the current shell:

```
export PATH="$HOME/.local/bin:$PATH"
```

To keep it, add the same line to your shell startup file: `~/.zshrc` for zsh, `~/.bashrc`
for interactive bash. Bash login shells read `~/.bash_profile` or `~/.profile` instead, so
that file must source `~/.bashrc`. Neither the installer nor `bin/setup` edits shell files.

### Keeping marrow itself up to date

```
marrow update
```

Re-runs the managed install's own updater (`bin/install`) — one updater implementation,
whether you invoke it through `marrow update` or by re-running the curl command above.
It refuses to run from a local development checkout (see Contributing, below); update
that with `git pull` instead. It never resets a checkout with local changes, and it
doesn't require a vault to exist.

### Git identity

marrow commits in the vault (`<MARROW_HOME>/vault.git`), a separate git repository. Git
must resolve an author and a committer identity there. Config in a project's own repo does
not apply to the vault, and marrow never copies it. If your global git config already sets
`user.name` and `user.email`, nothing more is needed. Otherwise set them for the vault:

```
git -C "${MARROW_HOME:-$HOME/.marrow}/vault.git" config user.name "Your Name"
git -C "${MARROW_HOME:-$HOME/.marrow}/vault.git" config user.email "you@example.com"
```

`GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL` and `GIT_COMMITTER_NAME`/`GIT_COMMITTER_EMAIL` also
work. `attach` (including `--dry-run`) and `doctor` check this first. A failing `attach`
changes no project file, branch or worktree, and its error prints these commands with
the vault path.

If an earlier marrow version attached a project and then failed to commit for lack of an
identity, the project's `.agents/` still holds its files uncommitted. Delete nothing. Set
the identity as above, run `marrow sync <id>` to commit them, then re-run the original
`marrow attach` command to finish the project changes.

### Five-minute local trial

This walkthrough attaches a scratch directory to a new trial vault, edits it, syncs, and
detaches. It uses no existing project and no GitHub remote. It is safe to copy from a shell
that already uses marrow. The scratch directory and the trial vault live under one fresh
temporary directory, `$base`. `MARROW_HOME` and the git identity are set only inside the
parenthesized subshell, so your environment, your vault, its `origin` and your global git
config are not changed. It needs the project id `marrow-first-try`, which is free
in the trial vault.

```
base="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/marrow-trial.XXXXXX")" && pwd -P)"
trial="$base/marrow-first-try"
mkdir "$trial"

(
  export MARROW_HOME="$base/vault"
  export GIT_AUTHOR_NAME="Marrow Trial" GIT_AUTHOR_EMAIL="trial@example.invalid"
  export GIT_COMMITTER_NAME="Marrow Trial" GIT_COMMITTER_EMAIL="trial@example.invalid"
  cd "$trial"
  marrow init
  marrow attach "$trial" --id marrow-first-try --dry-run
  marrow attach "$trial" --id marrow-first-try
  echo "- first trial note" >> "$trial/.agents/current-state.md"
  marrow status
  marrow sync marrow-first-try -m "trial: first note"
  marrow doctor
  marrow detach marrow-first-try
  ls -A "$trial/.agents"
  tail -n 1 "$trial/.agents/current-state.md"
)

git --git-dir "$base/vault/vault.git" log --format=%s marrow-first-try
```

Afterwards, delete the whole trial with `rm -rf "$base"`. Keep `$base` set until then, or
run `rm -rf` on the path it printed.

What to expect:

- `pwd -P` gives the physical path. On macOS, the temporary directory is under `/var/...`,
  which git registers as `/private/var/...`. An attach given the `/var` spelling succeeds,
  but a retry with that spelling prints `<id> is already attached at /private/var/...`.
  The physical spelling prints `already managed by marrow` instead.
- `marrow init` creates the trial vault at `$base/vault/vault.git`. It is a bare git
  repository with no remote. The identity variables apply only inside the subshell.
- The dry run lists what a live run would write, then exits without writing. It previews
  the parent files below: `.codex/config.toml` and `.claude/settings.json` (memory
  disabled), `AGENTS.md` (note added) and `CLAUDE.md` (redirect to `AGENTS.md`). It ends
  `vault: any commit would stay local (no origin configured)`. The live run creates
  `.agents/` on the new vault branch `marrow-first-try`. It also writes `.gitignore`,
  `AGENTS.md`, `CLAUDE.md`, `.codex/config.toml` and `.claude/settings.json` in the trial
  directory, as described under [First attach](#first-attach).
- `current-state.md` begins `As of <date> (@no-HEAD + no commits yet)`. The trial directory
  is not a git repository, so there is no parent revision to stamp.
- `status` shows `1 uncommitted change, not pushed`. `sync` then prints
  `marrow-first-try: committed (1 change(s))`.
- The trial uses the local vault. No remote is created and none is needed. These messages
  are expected: `vault: not pushed (no origin configured)` from `attach`, `push: skipped
  (no origin)` from `sync`, and `WARN  no 'origin' remote configured` from `doctor`, which
  still ends `doctor: OK (1 warning)`. The trial vault never has an `origin`, whatever your
  own vault has.
- `detach` keeps the files. `ls -A` lists `README.md` and `current-state.md` with no `.git`
  entry, and `tail` prints the note. The vault keeps the `marrow-first-try` branch and its
  history, in the trial vault. The final `git log` lists the branch's commit subjects,
  newest first: `detach from marrow`, `trial: first note`, `record marrow .agents note
  version` and `init via marrow attach`, each prefixed `marrow-first-try: `. `detach`
  leaves the trial directory's `.gitignore`, `AGENTS.md`/`CLAUDE.md` and
  `.codex`/`.claude` files as they are and prints how to reverse each. Reversing them is
  up to you.
- To run the trial again, use a new id such as `marrow-first-try-2` in the commands. The
  id stays reserved in the vault after `detach`. With `--id marrow-first-try` in a new
  directory, `attach` succeeds and checks out the retained branch, so the earlier note is
  in `.agents/current-state.md`. In the original directory, `.agents/` still holds the
  detached files, and `attach` (with or without `--dry-run`) exits with `.agents has local
  content but marrow-first-try already exists; inspect both sources before continuing`.

### First attach

marrow starts with only a **local** vault — nothing has been pushed anywhere yet. A
local-only vault is fully usable for a single machine; `marrow publish <owner>/<repo>`
is a separate, explicit step for when you want a private GitHub remote (for backup or a
second machine). Nothing in a first attach requires it.

**Remotes and visibility.** With an `origin` on the vault:

- `marrow sync [name]` commits only the named worktrees. It then pushes every project
  branch attached on this machine that has something to send to `origin`, so naming a
  project does not limit what is pushed. Branches never attached here are not pushed. An
  unknown name or a missing worktree still exits 1, and the push still runs.
  If `origin` rejects one branch, `sync` exits 1 and does not print `push: ok`, and the
  other attached branches still land.
- `marrow attach` pushes its own branch.
- With no `origin`, nothing is pushed.
- `sync` and `attach` do not check visibility. Privacy is checked in three places:
  `marrow publish` (after its push; the repository is created with `gh repo create
  --private`), `marrow init --from`, and `marrow doctor`. A public or internal result
  fails. An unknown result or a missing `gh` is a warning in `init --from` and `doctor`,
  and a failure in `publish`.
- The check runs `gh repo view` from the vault. It does not examine a separate push URL
  (`remote.origin.pushurl` or `pushInsteadOf`), so the repository checked can differ from
  the one `git push` sends to.
- Visibility can change after a check. Only `doctor` re-checks, and only when you run it.

Preview before touching a real project. The dry run prints the project changes below
without writing them:

```
marrow attach /path/to/project --dry-run
```

Then for real:

```
marrow attach /path/to/project
```

**Parent project changes (every successful attach, fresh or adopted).** These are edits
in the project directory, outside the vault. marrow prints each one and commits none of
them; review and commit them in the parent repo yourself.

- `.gitignore`: appends `.agents/` when it is not already ignored, creating the file if
  needed. This happens even when the directory is not a git repository yet.
- `AGENTS.md` or `CLAUDE.md`: adds, or updates in place, a short note pointing agents at
  `.agents/README.md`. With neither file present, marrow creates `AGENTS.md`. When
  `AGENTS.md` exists and `CLAUDE.md` does not, marrow also creates a `CLAUDE.md` containing
  `@AGENTS.md`, because Claude Code loads only `CLAUDE.md`. An existing `CLAUDE.md` is
  never modified by that step.
- `.codex/config.toml` and `.claude/settings.json`: created or updated to turn off the
  agents' built-in memory (Codex `memories`, `use_memories` and `generate_memories`;
  Claude Code `autoMemoryEnabled`), so `.agents/` is the one place working memory
  accumulates. Unrelated keys are preserved. A file marrow cannot parse is skipped with a
  message.

A project whose parent repo already tracks `.agents/` is refused, with the untracking
steps printed.

**The memory directory** depends on what the project has:

- No existing `.agents/` (a fresh attach): creates the project directory if needed, then a
  vault-backed worktree at `.agents/` on a new private branch, seeded with `README.md` and
  `current-state.md` and committed in the vault. There is no backup step because there is
  nothing to back up.
- An existing `.agents/` (adoption): writes a verified backup tarball under
  `<MARROW_HOME>/backups/` (`spec/safety.md` → "Backup before mutate"), then moves the
  directory's contents into the new worktree. The project must be a git repository.

**Adopting an existing `.agents/` is attended-only** — run it yourself, watching the
output; don't script or automate that step (`spec/safety.md` → "Attended operation").

### Everyday commands

```
marrow attach /path/to/project         # bring a project's .agents under the vault
marrow refresh                         # reconcile every attached project's footprint
marrow status                          # attached memory needing attention
marrow sync                            # commit + push everything dirty
marrow grep "TODO" -C2                 # search across every attached project
marrow history "old plan"              # deleted files and earlier versions, by path
marrow links plans/old.md              # what links to a memory file, before retiring it
marrow doctor                          # verify marrow's setup and safety
marrow update                          # update the managed install (refuses a dev checkout)
marrow --help                          # command list; <command> --help for one
```

### Getting out

Detach one project while keeping its `.agents/` files:

```
marrow detach <project>
```

The directory becomes ordinary files and the vault branch is retained. marrow removes
its persistence block from `.agents/README.md`. It leaves the parent repo's `.gitignore`,
agent instruction note, and `.codex`/`.claude` memory settings unchanged and prints how
to remove or reverse each one.

To park clean memory in the vault and remove its local `.agents/` checkout instead:

```
marrow detach <project> --vault-only
```

That mode refuses uncommitted changes and preserves the reattach round trip. `bin/uninstall`
removes the managed tool checkout and PATH symlink, but never removes the vault. It refuses
to run, removing nothing, if the vault is at or inside the checkout.

Full command reference, including multi-machine and remote setup: `spec/cli.md`. Design:
`spec/architecture.md`. Safety guarantees: `spec/safety.md`. Working-memory convention:
`CONVENTION.md`.

### Limits

marrow does not canonicalize symlinked paths before writing (no symlink hardening), and
it has no concept of secrets — it never scans or redacts anything. Don't put credentials
in `.agents/`. Full accepted-gaps list: `spec/safety.md` → "Known gaps".

## Contributing

Clone the repo and set up a dev checkout:

```
git clone https://github.com/gxxcastillo/marrow.git
cd marrow
bin/setup
```

`bin/setup` symlinks `bin/marrow` onto `~/.local/bin`, pointing at this checkout, and
creates a vault at `MARROW_HOME` (default `~/.marrow`) — same as the managed install.
Safe to re-run. Update a dev checkout with `git pull`; `marrow update` refuses to run
against one on purpose, so it never resets local changes you're in the middle of
(`spec/architecture.md` → "Two repos: tool and vault").

Development checks need Bun 1.4.4 or newer. This is separate from the runtime
requirements above. Install the dev dependencies, typecheck, and run the test suite:

```
bun install --frozen-lockfile
bun run typecheck
bun test
```

Tests run against throwaway fixture repos in a temp directory and never touch a real
project repo or your real vault — `MARROW_HOME` is overridden for the run.

`bun run typecheck` runs Bun's built-in checker (`bun check`) over `src` and `test`, using
`tsconfig.json`. No `typescript` package is installed. `@types/bun` provides the Bun API
declarations. VS Code uses its bundled TypeScript language service when the workspace has
no TypeScript package. Its diagnostics come from that service, not from `bun check`.

Read `AGENTS.md` before making changes: it covers build discipline (no runtime
dependencies, the ~250-line file budget, how commands are wired into `src/cli.ts`) and the
rules specific to building and migrating with marrow. `spec/safety.md` is authoritative on
marrow's durable safety guarantees themselves.

## License

MIT — see `LICENSE`.
