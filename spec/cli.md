# CLI

Authoritative on command syntax, options, output, and exit codes.

Global behavior: plain text output, one line per project where applicable. `MARROW_HOME`
names the vault parent directory; every command that touches the vault's git history
actually runs `git` against `<MARROW_HOME>/vault.git`, the bare repo (see
`architecture.md` → Env overrides), initialized by [`init`](#init). Every command except
[`init`](#init), [`convention`](#convention), and [`update`](#update) requires that bare
repo to already exist. `marrow` checks before dispatch and prints `no vault at <path> —
run \`marrow init\`` to stderr, exit `1`, rather than letting the command fail with an
uncaught error.
`templates/`, `CONVENTION.md` and `package.json` are resolved relative to the running
tool's own install location, never relative to `MARROW_HOME`.

**Global flags.** `-h`/`--help` prints the usage block to stdout and exits `0`;
`<command> --help` (or `-h`) prints that one command's usage line, its one-line summary,
any documented options (one line each, in command-table order), and the
command's own help paragraph if it has one — all to stdout, exit `0`, and generated from
the same command table that drives dispatch. `-v`/`--version` prints `marrow <version>`,
read from the tool's own `package.json`, and exits `0`. [`grep`](#grep) is the exception: its
arguments are never parsed by marrow, so `-h`/`--help` after `marrow grep` reach `rg`
verbatim.

**Dispatch errors.** No command, an unknown command, a required argument missing, too
many positional arguments, a missing required option, or an unrecognized/malformed option
prints usage to stderr and exits `2`. Option errors print the parser's message first, then the command's usage
line. Usage text is generated from a single command table in `src/cli.ts` (dispatch and
help generation live in `src/cli-core.ts`); the per-command syntax below must match that
table.

| Command                     | Purpose                                                                                   | Writes                                      |
| --------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| [`init`](#init)             | initialize the local vault, empty or from an existing remote                              | vault (create/clone/configure/fetch)        |
| [`publish`](#publish)       | publish the vault to a new private GitHub remote                                          | GitHub, vault remote refs                   |
| [`status`](#status)         | show attached memory that needs attention                                                 | no                                          |
| [`sync`](#sync)             | commit and push project worktrees                                                         | project worktrees, vault                    |
| [`attach`](#attach)         | bring a project's `.agents/` under marrow — adopts if one exists, creates fresh otherwise | project directory, vault                    |
| [`refresh`](#refresh)       | reconcile every attached project's parent-repo footprint against the current templates    | project directories                         |
| [`detach`](#detach)         | end attachment, keeping ordinary files by default or parking them in the vault             | project worktree                            |
| [`doctor`](#doctor)         | verify marrow's setup and safety                                                          | vault remote refs (`fetch --prune` only)    |
| [`grep`](#grep)             | search across all project worktrees                                                       | no                                          |
| [`history`](#history)       | find deleted files and earlier versions in one project's memory, by path                  | no                                          |
| [`links`](#links)           | find links to a file or directory in one project's memory                                 | no                                          |
| [`thread`](#thread)         | create, inspect, and update tracked work records in a project's `threads/`                | one thread file per mutation; ignore rule   |
| [`convention`](#convention) | print `CONVENTION.md`                                                                     | no                                          |
| [`update`](#update)         | update the managed install from its tracked `main` branch                                 | managed install                             |

`status` and `doctor` have separate contracts. `status` answers “What memory needs
attention now?” from local attached-worktree state. Its findings are informational; it
does not fetch or use the network. `doctor` answers “Is marrow configured and operating
safely?” It verifies installation, vault, worktree, remote, and convention mechanics;
it may fetch and classifies findings as `OK`, `WARN`, or `FAIL`. In short: `status`
reports the state of memory; `doctor` verifies the machinery preserving it.

## `init`

```
marrow init [--from <vault-url>] [--dry-run]
```

Without `--from`, ensures `<MARROW_HOME>/vault.git` exists with `git init --bare -b
main`. It creates `<MARROW_HOME>` if needed. It is idempotent: if the vault already
exists, it prints `vault already exists: <path>` and exits `0`. This local path never
configures `origin`, fetches, pushes, or creates a remote.

An existing vault path must be a bare git repository. Live and dry-run invocations refuse
an existing file, ordinary directory, non-bare repository, or unreadable path instead of
reporting it as initialized.

With `--from`, initializes this machine from an already-created private vault remote.
`<vault-url>` is a generic Git URL. There are only two accepted local states:

| Local state                                                                                            | Behavior                                                                                               |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `<MARROW_HOME>/vault.git` does not exist                                                               | Bare-clone `<vault-url>` into that path, fetch remote refs, and verify reachability/private visibility |
| `<MARROW_HOME>/vault.git` exists, has no local branches, has no project worktrees, and has no `origin` | Configure `origin`, fetch remote refs, and verify reachability/private visibility                      |

Every other local state is refused before mutation: an existing `origin`, any local
branch, any project worktree, or a non-bare/non-git file at the vault path. `init --from`
never merges histories, reconciles two populated vaults, replaces an origin, pushes, or
creates a remote.

**`--dry-run`.** Without `--from`, prints whether the local empty-vault init would run.
With `--from`, checks the vault path state and prints whether it would clone or hydrate
the local vault. It may run read-only Git checks against `<vault-url>`, but it does not
create directories, configure remotes, fetch into the local vault, or push.

**Live `--from` run.** After clone or hydrate, fetches `origin`, verifies `git ls-remote
origin` (no `--exit-code`: that flag treats a remote with zero refs as unreachable, which
would misreport a freshly created, still-empty remote — exactly what `--from` points at
before the first `marrow publish`), and applies the same private-visibility policy used by
[`doctor`](#doctor): a successful `gh` visibility result must be `PRIVATE`; missing `gh`
or an unsupported non-GitHub URL is a warning, not a failure. A successful `gh` result of
`PUBLIC` or `INTERNAL` is a failure.

**Output.** Without `--from`, prints `initialized vault: <path>` or `vault already
exists: <path>`. With `--from`, prints whether it cloned or hydrated the vault, the
configured origin URL, fetched branch count, and private-visibility result or warning.

**Exit codes.** `2` (from `marrow` dispatch): an unrecognized option or a missing value
for `--from`. `1`: `<MARROW_HOME>` could not be created; `git init`, clone, origin
configuration, fetch, or reachability failed; the local state was refused; or a
successful visibility check reported a non-private remote. `0`: local vault exists or
was created, or the remote vault was cloned/hydrated, fetched, reachable, and not known
public.

## `publish`

```
marrow publish <owner>/<repo> [--dry-run]
```

Publishes the local vault to a new private GitHub repository, configures it as `origin`
on `<MARROW_HOME>/vault.git`, pushes every local vault branch, fetches remote refs, then
verifies reachability and private visibility. Before the remote is created, `publish`
ensures the vault has a minimal `main` branch containing only a README for GitHub's
default branch. This command is GitHub-specific because it uses `gh`.

Calling `publish` live is the explicit authorization to create the GitHub repository
named by `<owner>/<repo>`. The slug must contain exactly one slash, non-empty owner and
repo segments, and only GitHub repository slug characters (`A-Z`, `a-z`, `0-9`, `.`,
`_`, and `-`). `publish` requires `gh` on `PATH`, an initialized local vault, and no
configured `origin`. It refuses to replace an existing origin. It never force-pushes and
never deletes a GitHub repository, including after partial failure.

**`--dry-run`.** Checks the local vault path, existing-origin precondition, slug syntax,
and local branch list. It prints the intended repository, the origin URL that would be
configured, and the branches that would be pushed, including the `main` landing branch if
it would need to be created. It does not invoke `gh` and does not run any Git mutation.

**Live run.** The steps are:

1. Ensure local branch `main` exists with the standard vault README if it was absent.
2. Create the GitHub repository as private.
3. Read the repository's canonical Git URL.
4. Add that URL as `origin` on the local vault.
5. Push all local vault branches with ordinary `git push origin --all`.
6. Fetch remote refs.
7. Verify `origin` is reachable.
8. Verify GitHub reports the repository visibility as `PRIVATE`.

If GitHub creation succeeds but a later step fails, the command exits `1` with a partial
failure report naming the created repository, whether `origin` was configured, whether
any push completed, and the exact safe next command to run after fixing the reported
problem. When `origin` is configured but the push did not complete, it names `git -C
<MARROW_HOME>/vault.git push origin --all && marrow doctor`. After a completed push, it
names only `marrow doctor`. When the URL was read but origin configuration failed, it
names `git remote add`, the push, and `marrow doctor`. When the URL was not read, it names
`gh repo view`, then manual origin configuration and `marrow doctor`. The command must not
suggest deleting the repository, replacing an origin, force-pushing, or rewriting
history.

**Output.** In live mode, prints `publishing vault to private GitHub repository
<owner>/<repo>...` before the first external mutation. On success, prints the created
repository, configured origin URL, pushed branch count, and private-visibility
verification. With no project branches, the push still includes the `main` landing branch
and the branch count is `1`.

**Exit codes.** `2` (from `marrow` dispatch): missing `<owner>/<repo>` argument or an
unrecognized option. `1`: invalid slug, missing `gh`, missing local vault, existing
origin, landing-branch creation failure, GitHub creation failure, origin configuration
failure, push failure, fetch failure, reachability failure, or non-private visibility.
`0`: remote created, configured, pushed, fetched, reachable, and private.

## `status`

```
marrow status
```

`status` is the local, informational view of attached memory. It never fetches, uses the
network, or treats a finding as a health failure.

It writes `checking project status...` as a transient terminal status while it walks
every attached worktree, then replaces it with a grammatical summary, a blank line, and
an aligned table with `PROJECT`, `KEY`, `STATUS`, and `LAST COMMIT` columns. `PROJECT` is
the parent directory of the `.agents` worktree, abbreviated with `~` under the user's
home directory and shortened from the left when needed. `KEY` is the stable project
identity. `STATUS` combines local changes and sync state. Examples are `clean, synced`,
`1 uncommitted change, synced`, and `clean, 1 commit to push`. It appends memory signals
when present: `stale (parent 2 commits past stamp)`, `stale (parent distance from stamp
unmeasurable)`, `freshness unknown (missing or malformed As of stamp)`,
`large current-state.md (418 lines)`, `large current-state.md (40960 bytes)`,
`large current-state.md (418 lines, 40960 bytes)`, `heavy memory (5.6M)`,
`large ignored files (20.1M)`, `size unavailable`,
`2 invalid thread records`, `1 thread record naming a renamed thread by its old phrase`
(see [`thread`](#thread)), `conflicted (2 files)`, or `conflict check failed (<reason>)`.

`conflicted` means the worktree holds conflicted files, as [`sync`](#sync) → Conflicted files
defines them, so committed marker lines report on an otherwise clean, synced checkout. If the
files cannot be checked, the row says `conflict check failed (<reason>)` and keeps its other
signals. The reason is the first non-empty line of the error, cut to 60 characters. The summary
counts `<n> with conflicted files` and `<n> with conflict check failed`, and either one omits
`all clean`.

`LAST COMMIT` prints the branch's current commit date and subject. It is shortened so one
long subject does not dominate the table, but never below a floor that preserves part of
the subject. An exact leading `<KEY>: ` is omitted from the displayed subject only.
"Uncommitted changes" counts files from `git status --porcelain`, not diff hunks.
Ahead/behind compares `HEAD` with the existing local `origin/<branch>` ref, so it may lag
the actual remote until another command fetches. The summary names project count,
missing worktrees, projects with uncommitted changes, sync work, stale projects,
projects with freshness unknown, oversized `current-state.md` files, projects with heavy memory, large ignored files, or an
unavailable size, and blocked-on-you items. Zero signal counts are omitted, preserving the prior output when no signals exist.

Staleness compares the first `@<short-sha>` in a `.agents/current-state.md` line beginning
`As of YYYY-MM-DD (@<short-sha> + <parent commit subject>)` with the parent repo's
`HEAD`. Text after that first SHA on the same line is ignored. A descendant `HEAD` reports the number
of commits past the stamp. A stamp that no longer belongs to the parent `HEAD` history
reports an unmeasurable distance. `@no-HEAD` never reports stale. The comparison runs
only for a parent that the parent-changes check measures as a work tree. A bare-repository
container, a plain directory, and a directory ignored by an enclosing repository stay
neutral, and a parent whose measurement failed skips the comparison and keeps its
`unknown` line in the parent section. The probes ignore inherited `GIT_DIR`,
`GIT_WORK_TREE`, `GIT_INDEX_FILE` and related variables. If the file exists
but its stamp is missing or malformed, `status` shows
`freshness unknown (missing or malformed As of stamp)`. A missing file or a valid
stamp with no parent Git history stays neutral. [`doctor`](#doctor) checks for a
missing file and gives the required stamp format.

A `current-state.md` over 300 physical lines or 32 KiB (32,768 bytes) reports as
large, with the measurements that exceeded their limits. The signal is informational.

Size is the current on-disk bytes of regular files in the working tree, not Git history or
staged content. Git's standard ignore rules split it into two tallies that are never added
together. Memory is tracked paths, including ignored ones, plus untracked paths that are
not ignored. Over 5 MiB (5,242,880 bytes) it reports `heavy memory`. Ignored files over
5 MiB on their own report `large ignored files`. Both signals are informational. `.agents/`
is designed for prose and the research records around it: heavy memory is content `sync`
commits and pushes, and large ignored files are local disk use. The threshold is
deliberately far above ordinary prose growth. `doctor` does not duplicate this: file size
is a memory-state fact, and this document assigns those to `status`.

Symlinks are not followed or counted, Git metadata is not counted, and a path removed
during the measurement is skipped. A nested repository adds nothing to memory; an ignored
one counts its files without `.git`. Any other failure to list or read reports
`size unavailable` in place of both signals. The listing writes no index. After the table, a `Blocked on you:` section is printed
when any attached worktree has a line beginning exactly `Blocked on you:` in a direct
`plans/*.md` child, or an `open` or `active` thread with a `user_blocker`. A plan item
prints the project key and that marker's first physical line; a thread item prints
`<key>#<id>: <user_blocker>`. `deferred` and `closed` threads are not listed. Thread
items count toward the summary's `blocked on you` total. The section is omitted when empty. `status` reads only these convention-guaranteed
markers, the canonical filename, and the stamp format; it does not interpret prose.

A project whose memory probes throw (for example a corrupt index in its worktree) does not
stop the report. Its row shows `unavailable (<reason>)` in `STATUS` and `-` in `LAST COMMIT`.
The reason is the first non-empty line of the error, shown in `STATUS` cut to 60 characters (ending in `...`), and appears once.
The project's row, blockers and counts are published together only when all of its probes
complete, so a failure late in collection adds no partial counts or blockers. The summary
counts such projects as `<n> unavailable (blockers not counted)`, because their blockers are
not in the `blocked on you` total or the `Blocked on you:` section. While any project is unavailable, the summary omits
`all clean` and `all synced`, since those claims cover unmeasured projects. Healthy
projects keep their rows, counts and blockers. Parent rows are measured independently of
memory probes and are unaffected. `status` still exits `0` and writes nothing to the
worktrees.

`STATUS` and the summary describe memory. After the table, a `Parent worktrees:` section
reports uncommitted changes in each project directory, one indented line per project key:
`<key>: 2 tracked entries, 1 untracked entry`. Zero counts are omitted. A tracked entry is
a path with staged changes, unstaged changes, or both. A rename is one entry. Untracked
entries follow Git's normal untracked reporting, so a new directory is one entry. The
query covers the project directory without its `.agents/`. In a repository rooted above
the project directory, other files of that repository are not counted. It disables
optional Git locks, so `status` does not rewrite an index. A parent with no commits is
measured.

The query ignores inherited repository and pathspec variables: the
`git rev-parse --local-env-vars` set, `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`,
`GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS`. `GIT_CONFIG_COUNT` (with its keys and
values) and `GIT_CONFIG_PARAMETERS` are kept, so config passed that way applies.

A parent that cannot be queried prints `<key>: unknown (parent directory missing)` or
`<key>: unknown (git status failed: <line of Git's error>)`. The line is Git's first
`fatal:` or `error:` line, else its first line. A directory that Git cannot open makes the
parent unknown, even when other entries were listed. The section is omitted when no parent
has changes or is unknown.

Two kinds of project directory are supported attachments and do not cause the section. One
is outside any Git work tree, including a directory whose `.git` file points to a bare
repository. The other is ignored by an enclosing repository and has no entries to count.
When the section is printed, it names them `<key>: not a Git repository` and
`<key>: not tracked by Git (ignored by an enclosing repository)`. A project absent from a
printed section is clean.

The table covers attached worktrees only. When the vault holds project branches with no
worktree here, a blank line and note follow the table — `2 project branches not attached
on this machine (normal — each machine can attach a different subset):` with one branch
per following indented line — so a partially attached machine is not read as a complete
view. With zero project worktrees, prints `No projects attached on this machine. Run
\`marrow attach <project-path>\` to get started.` instead, followed by `The vault has <n>
project branches not attached on this machine (normal — each machine can attach a
different subset):` and one branch per following indented line when any exist. An empty
vault and an unattached one do not print the same result.

A registered worktree whose directory no longer exists on disk (deleted outside marrow
rather than detached through it) still gets a row: `STATUS` prints
`missing` and `LAST COMMIT` prints `-`. After the table and any unattached-branch note,
a blank line precedes this remediation. Every post-table section and note has a blank line
before it. One line names every such project and its remediation. For exactly one, the branch name
is interpolated into a copy-pasteable command: `1 project missing its worktree directory;
run marrow detach <branch> to clear the registration`. For more than one, the line names
branches after a generic command: `2 projects missing their worktree directories; run
marrow detach <project> to clear the registration: <branch>, <branch>`.

A worktree with no branch checked out counts as a project and gets a row: `STATUS` prints
`no branch checked out`, `LAST COMMIT` prints `-`, and `KEY` prints the branch being rebased, or
`-`. The summary counts it and withholds `all clean` and `all synced`. A `No branch checked out:`
section after the table gives the state and the commands to fix it, as `sync` does.

**Exit codes.** `0` after dispatch, regardless of findings. The global no-vault guard
exits `1`; malformed options exit `2` before `status` runs.

## `sync`

```
marrow sync [project...] [-m <message>]
```

Targets: the named local project directory basenames (or exact branch names), or every
attached project worktree if none are named. Each target resolves independently to exactly
one worktree; a target matching none prints `unknown project: <target>`, one matching more
than one prints `ambiguous name <target> matches: <path1>, <path2>`, and either way the
remaining targets still proceed. Two targets that resolve to the same worktree sync it
once, not twice.

**Conflicted files.** A file is conflicted when the index holds unmerged entries for it
(`git ls-files -u`, any file type), or when it is Markdown (`.md`, `.markdown`, `.mdx`, root
or nested) with a line starting `<<<<<<< `, then a later line starting `=======`, then a later
line starting `>>>>>>> `. A lone `=======`, a setext heading underline, does not count. The
marker scan reads tracked and untracked files on disk, so it finds committed markers too, and
it reads staged content that differs from the file on disk. It does not read ignored untracked
files or follow symlinks: `git add -A` commits neither an ignored file nor the content behind a
link. Markdown that quotes all three markers at line starts is reported, inside a code fence
included. Indent the quoted lines to avoid that.

`sync` checks each target for conflicted files before any other step on it. A conflicted
target gets one `ERROR` that names the files and the next step, including how to keep a quoted
marker example. `sync` does not fast-forward, stage, or commit it, and prints no
reconciliation steps for it. When the checkout is clean and only behind `origin/<branch>`, the
fix may already be there, so the `ERROR` also prints `cd <path>` and
`git merge --ff-only origin/<branch>`, quoted like the reconciliation steps. `sync` does not
run them. Other targets proceed. The push is unchanged: it still covers that project's branch,
so commits already on it are sent. Markers that arrive in a fast-forward are reported by the
next `sync`.

A conflict can appear while `sync` runs, from a `git stash pop` in another process. `sync`
repeats the check immediately before `git add -A`, and refuses with the same `ERROR`. After
the add, and before the commit, it checks the index: staged Markdown that differs from `HEAD`
must hold no markers, and no conflict may have appeared since the second check. A refusal at
this last step is the one that does not leave the index as it found it: the `ERROR` says the
changes are left staged. A conflict that the add resolved is made unmerged again
(`git update-index --unresolve`), so the next `sync` reports it too. A change to the index
between this check and `git commit` is not covered.

If a check cannot run (for example, a file cannot be read), the `ERROR` names the project,
says the conflict check failed and nothing was committed, gives the cause, and prints the
command to re-run once the cause is fixed. It also says when changes are left staged.

**Ignored files in the way.** Git overwrites an ignored file when a merge brings in a tracked
file at the same path, and `git stash` does not save it. Before `sync` fast-forwards a worktree
that is behind, or prints manual steps for it, it looks for ignored files on disk at paths that
`origin/<branch>` has and `HEAD` lacks. If there are any, the target gets one `ERROR` that names
them and says to move them aside, and nothing is pulled or committed. The fast-forward also runs
with `--no-overwrite-ignore`.

`sync` fetches first. A clean worktree behind its upstream fast-forwards. A dirty or
diverged worktree with remote changes is left untouched, and one error line prints exact
manual reconciliation steps. The steps are guidance only; marrow never merges, rebases,
or stashes on its own (`architecture.md` → Non-goals). Dirty and diverged are
independent. The steps cover whichever combination applies: dirty-and-behind (not
diverged) names `git stash push --include-untracked`,
`git merge --ff-only origin/<branch>`, `git stash pop`; diverged (local and remote both
hold commits the other lacks) names `git pull --no-rebase origin <branch>`, which resolves
the divergence with an ordinary merge commit on the project's own branch; dirty *and*
diverged at once names both, in order — stash, pull, pop — so the uncommitted changes
survive the reconciliation rather than being silently at risk under a bare pull. The stash
step includes untracked files, since a new file alone makes a worktree dirty. The path,
branch, and re-run target are shell-quoted where needed. A dirty refusal also says what to
do when a step fails: stop, do not re-run `sync`, recover from the stash that git keeps
(`git stash list`, `git show 'stash@{0}^3:<path>'` for an untracked file), merge by hand,
then drop the entry. `git stash pop` fails this way when origin added the same path as a
local untracked file, or changed the same lines. When also diverged, it says to resolve and
commit a conflicted pull, then `git stash pop` before re-running `sync`. For each
remaining dirty target,
`git add -A` then `git commit -m "<message>"`. Commit message is `<project>: <text>`, where
`<text>` is the `-m` value if given, else `sync <ISO-8601 local timestamp, second
precision>`. A clean project is skipped — its last commit is untouched. Bare `marrow sync
-m "<message>"` (no targets, more than one project dirty) prints one notice line first,
since the same message is about to land on every dirty project's commit.

After committing a project, `sync` warns on stderr if the commit includes a
`current-state.md` with a missing or malformed stamp. If the commit leaves the file
alone and its stamp is valid, `sync` compares the stamp's commit with the parent repo's
`HEAD` (`status` → staleness):

- Stamp is an ancestor of `HEAD`: `WARN`, naming the project, the number of commits past the
  stamp, and the action — reconcile `current-state.md` against those commits, then update the
  stamp. Refreshing the stamp alone certifies state nobody checked.
- Stamp is not in the parent's history (rebased, unpulled, another branch): a quieter `note:`
  line, since this is not evidence that work landed unrecorded.

A changeset that includes `current-state.md` skips the comparison with the parent.
A valid `@no-HEAD` stamp, a parent without Git history, a bare or ignored parent, and a
parent that could not be measured also skip the comparison.
These messages leave the exit code, commit, and push unaffected.

After fast-forwarding a project, `sync` prints one `note:` line on stderr for each thread
prefix that two or more `threads/<id>.md` files now share and did not share before the
fast-forward. The line names the full ids. Refer to those threads by full id
(`thread` → Refs). A prefix that was already shared is not repeated; `doctor` keeps reporting
it while the records are valid. The note leaves the exit code, commit, and push unaffected.

After committing a project, `sync` also warns on stderr when `current-state.md` exceeds
either of the size limits reported by `status`. The `WARN` names the project and each
measurement that exceeds its limit, whether or not the commit touched the file. It leaves
the exit code, commit, and push unaffected. A clean project stays silent.

After every target has been processed (regardless of per-project failures), `sync` pushes
every project branch attached on this machine that has something to send — `git push origin
<branch>...` over the full local worktree list, not just the named targets — run once from
`<MARROW_HOME>/vault.git`. Naming a project therefore doesn't limit what leaves the machine.
This is scoped deliberately: `init --from`'s bare clone mirrors
every branch as a local head, including branches this machine has never attached, and
pushing `--all` would push those stale local heads too, failing non-fast-forward the
moment another machine has advanced one of them. If `origin` isn't configured, the push is
skipped with a warning (not a failure); with no project worktrees attached, it is skipped
as well. Concurrent syncs of the same project serialize on git's own lock. A lock failure
is reported as an error and makes the command exit `1`. Retrying it is safe.

A branch has nothing to send when `origin` has exactly one push URL equal to its fetch URL
(`git remote get-url --push --all origin` against `git remote get-url origin`), `origin/<branch>`
exists, and the local tip, read after this run's commits, equals it or is its ancestor. With a
different push URL, several push URLs, or a failed URL query, every attached branch is pushed,
because the tracking ref says nothing about the push destinations. Such a branch is left out of the push, because
git rejects a branch that is only behind as non-fast-forward. A branch with no remote ref (not
yet pushed, or pruned) is pushed, as is one whose ancestry query fails. If the fetch failed,
every attached branch is pushed and the command still exits `1`. When no attached branch has
anything to send, `git push` is not run and `sync` prints `push: ok`.

The push runs after the targets whatever happened to them: an unknown name or a missing
worktree still exits `1`, and the push still runs and prints `push: ok` when it succeeds.
Each branch is pushed on its own ref, so when origin rejects one branch the command exits
`1` without `push: ok` and the other attached branches still land. A branch that exists
in the vault but was never attached on this machine is not pushed by named or bare `sync`.
`sync` does not check the remote's visibility.

A target whose worktree directory has been deleted out from under its registration (a
`missing` worktree, `architecture.md` → Design model) is skipped rather than crashing:
its branch and history are untouched either way. Naming it as an explicit target is an
error (the same as naming an unknown project); appearing only because no targets were
given is a warning. Either way the printed line names the path and
`marrow detach <branch>` as the remediation. It is still included in the final push, since
pushing only touches the branch ref, not the worktree directory.

A worktree with no branch checked out (`architecture.md` → Design model), usually a stopped
`git rebase`, gets one `ERROR` line: what state it is in, and the commands that finish or undo
the rebase, or that switch back to the branch. It is reported when no targets are given and when
a target names it, by directory name or by the branch being rebased. `sync` does not stage,
commit, or push it. Other targets proceed.

**Exit codes.** `0`: nothing failed. `1`: an unknown or ambiguous project name was given, an
explicitly named target's worktree directory was missing, the fetch failed, a target had
conflicted files or a conflict check that failed, a target had no branch checked out or an ignored file in
the way of a pull, a target needed manual reconciliation, a target's `git add`/`git commit`
failed, or the push failed. The push runs even when an earlier target caused the `1`.

## `attach`

```
marrow attach <project-path> [--id <stable-id>] [--dry-run]
```

`<project-path>` resolves to its parent Git repository's top-level directory, `--id` or
not — a subdirectory of a repo always lands `.agents/` at the repo root, not the
subdirectory. The one exception is a `<project-path>` that isn't inside a git repository
at all (including one that doesn't exist yet): with `--id` given, that path is kept
literally, since this is the fresh-create case (`marrow attach /path/to/new-project --id
local/new-project`) and there's no repo root to resolve to. Without `--id`, that same case
still aborts — deriving an identity requires an existing repo's `origin`. Its default
identity is the normalized repository name from the GitHub `origin`, and its branch is
exactly that identity (`notes`, `docs`, `marrow`). SSH and HTTPS forms produce the same
identity. `--id` supplies a stable identity for a project without a supported origin, or
for a GitHub project that needs a non-default name. The path basename is a display name
only.

Before deciding, `attach` fetches `origin` when the vault has one; a fetch failure aborts.
This also happens under `--dry-run`, so a preview may refresh vault remote-tracking refs.
It then reconciles the local path and matching branch: an ordinary `.agents/` with no
branch is adopted; no `.agents/` with no branch is created fresh; no `.agents/` with a
branch attaches that branch. A matching worktree already at the path succeeds without
changing it — unless its directory is missing (`architecture.md` → Design model): reporting
success there would be a false one, since nothing would exist on disk despite the `0` exit,
so this aborts instead and names `marrow detach <branch>` as the remediation. The same
applies when the branch is already attached at a different path whose directory is missing.
An ordinary `.agents/` plus an existing branch, a different worktree at the path, or the
same branch attached (and present) elsewhere on this machine aborts without mutation.

**Git identity precondition.** After the fetch and after the target is validated, and
before any mode runs or any parent file changes, `attach` checks that git can resolve both
an author and a committer identity in the vault: `git var GIT_AUTHOR_IDENT` and `git var
GIT_COMMITTER_IDENT`, run in `<MARROW_HOME>/vault.git`. Git's own sources apply (vault,
global and system config; `GIT_AUTHOR_*` and `GIT_COMMITTER_*` environment variables;
`user.useConfigOnly`). Global `user.name` and `user.email` are not required. marrow never
copies an identity from the project's repository and never writes one. The check applies
to every successful mode, including reattachment and an already-managed project, and
under `--dry-run`. An invalid target keeps its own error: the identity check does not run
for a target that fails validation. When a role cannot be resolved, `attach` exits `1`
before creating the project directory, ignore rule, backup, branch, worktree, or any
parent file. The message on stderr names the vault, names the failing role (`author`,
`committer`, or `author and committer`), states that git config in the project does not
apply to the vault, and gives `git -C '<vault>' config user.name "Your Name"` and `git -C
'<vault>' config user.email "you@example.com"` with the vault path shell-quoted. It prints
no identity values and suggests no deletion or discard.

To finish an attachment that an earlier marrow version left uncommitted after a missing
identity (the worktree exists and its files are staged or untracked), do not delete
anything: configure the vault identity as above, run `marrow sync <id>` to commit the
retained files, then re-run `marrow attach <project-path> [--id <id>]` with the original
arguments. `attach` then reports the project as already managed and completes the parent
project footprint. marrow performs no automatic cleanup or retry.

The existing-branch reattachment mode never regenerates or rewrites the persistence
block itself, and by itself never writes a README, commits, or pushes. The one exception
is downstream of the parent-instruction-block step below: when that step adds or updates
the `.agents` note, it also records the note's version in the README's ledger and commits
that one-line change immediately (see "Parent instruction block" below) — the same as it
would for any other outcome that needed the note fixed.

**Parent-repo `.gitignore` (both paths).** `.agents/` must end up ignored by the project's
own repo: `doctor` checks it on every run, and the persistence block `attach` writes into
`.agents/README.md` states it outright. So whenever `.agents/` is not already ignored,
both paths append `.agents/` to `<project-path>/.gitignore`, creating that file if absent
— and neither ever commits it. `attach` never commits in a repo it doesn't own, so the
parent-repo commit of that change is the user's to make; the line printed says so. The
adopt path makes and verifies its backup before appending this line. The
fresh path appends even when `<project-path>` is not a git repository yet, so that a later
`git init` there cannot pick `.agents/` up; the adopt path instead treats a non-repo parent
as a precondition failure (see the state table below). A parent that already **tracks**
`.agents/` in its index aborts on either path, with the untracking steps printed.

**Parent instruction block (successful and dry-run paths).** After any successful attach
mode, including a no-op result for a project marrow already manages, `attach` checks
`<project>/AGENTS.md` and `<project>/CLAUDE.md`. A note is recognized by its opener
(`> [!NOTE]`, case-insensitive) and a markdown link to `.agents/README.md` anywhere in the
maximal run of consecutive `>`-prefixed lines starting at that opener. The formatter-folded
opener `> [!NOTE] > **Agent working memory:** …` (or v1's `**Agent memory:**`), where the
first two lines were joined, also starts a block. The link alone qualifies only the first
`[!NOTE]` block in a file. A later block qualifies only if it also carries one of those two
leads at the start of its first content line (folded or not, with at most one empty `>` line
above it), so a user's own note that links
the README is not overwritten. A block with both lead and link is preferred over a link-only
first block. At most one note per file is read and written: the first with both, else a
linked first block. Blocks inside a ``` or ~~~ code fence are skipped, so "first" means first outside a fence; a
fenced first block with the link qualifies only when no block outside a fence does. There is no
trailing version tag in the note itself; the version it was last written against lives in
`.agents/README.md`'s `marrow-versions` ledger instead (`CONVENTION.md` → Version ledger).
This match is a superset of the old tag-anchored shape, so an already-attached project's
note with a legacy trailing `> <p align="right">v<N></p>` line is still fully recognized
and replaced, tag included. A recognized note whose text matches `templates/agents-block.md`
exactly is left unchanged. Any other recognized note is stale, whether its content differs
by a version's worth of change or only by wording drift: live `attach` replaces just that
note in place with the current template text, leaving the rest of the file untouched, and
prints `Project instructions:`, an indented relative path, and `marrow .agents note updated
(v<old> -> v<new>)` — or `(v<version>, not verbatim)` when the version is unchanged and only
the wording drifted, since `v2 -> v2` would say nothing. `<old>` reads a legacy trailing tag
when the note being replaced still has one, else the ledger's existing `agents-note` entry,
else the literal `unknown` (a project whose note has never been recorded in the ledger).
When neither file has a recognized note at all, live `attach` instead prepends the
current block to `AGENTS.md` when it exists, otherwise to `CLAUDE.md` when it exists,
otherwise to a new `AGENTS.md`, printing `marrow .agents note added`. A written note takes
the line ending of the note it replaces, or the file's predominant ending when that note is
one line or the note is prepended. If either checked
file contains `.agents` references outside a recognized marrow note, it prints one count
row per file, such as `2 existing .agents references found; review for inconsistent
guidance`. References inside the one recognized note per file are excluded from this
review count; a duplicate note counts. The row prints only when a note is added or updated,
so a duplicate below a current note is silent until then. Arbitrary `.agents` prose with no recognized note is never interpreted as
an agents block.
`--dry-run` prints the same target and review note, with `would update`/`would add`
phrasing matching which case applies, without writing.

Whenever this step actually adds or replaces the note (live only, never `--dry-run`),
it also records the current template version under the `agents-note` key in
`.agents/README.md`'s ledger and, if that changed the file's on-disk bytes, commits that
one-line change on the vault branch immediately (`<project>: record marrow .agents note
version`) and pushes when the vault has an `origin` — the same as every other write
`attach` makes to the vault worktree. A same-value rewrite (the ledger already recorded
the version being written again) leaves nothing to commit.

**Claude Code redirect (successful and dry-run paths, after the parent instruction block
step).** Claude Code auto-loads `CLAUDE.md`, never `AGENTS.md` directly, so a project
carrying the marrow note only in `AGENTS.md` silently strands Claude Code agents — the
note, and the `.agents/README.md` pointer inside it, never reaches context regardless of
wording. Whenever `<project>/AGENTS.md` exists (including one this same attach just
created) and `<project>/CLAUDE.md` does not, live `attach` creates `CLAUDE.md` from
`templates/claude-redirect.md` — a two-line stub whose `@AGENTS.md` import syntax Claude
Code actually resolves (a plain markdown link does not) — and prints `Claude Code
compatibility:` followed by `CLAUDE.md                 redirect to AGENTS.md added`. A
`CLAUDE.md` that already exists is never modified, however it does or doesn't redirect:
only a fully missing file is created. `--dry-run` prints `would add redirect to AGENTS.md`
without writing. For a project that starts with neither file, `--dry-run` also previews the
redirect, because the note would create `AGENTS.md` first.

**Parent agent memory config (successful and dry-run paths).** After any successful attach
mode, including a no-op result for a project marrow already manages, `attach` disables
agent-managed memory in parent project config files so `.agents/` remains the
marrow-managed persistent working-memory channel. It writes `<project>/.codex/config.toml` with
`[features] memories = false`, `[memories] use_memories = false`, and
`[memories] generate_memories = false`. It writes `<project>/.claude/settings.json` with
`"autoMemoryEnabled": false`. Existing files are updated in place and unrelated keys are
preserved. The live command prints `Updated project settings:`, one indented line per
changed file using paths relative to `<project-path>`. When no setting needs to change,
it prints `Project settings already up to date.` instead. `--dry-run` prints a matching
`Would update project settings:` block without writing.

For a project that is already managed, live `attach` also creates a missing
`.agents/current-state.md` from `templates/current-state.md`, commits it to that project's
vault branch with `<project>: add current-state`, and pushes when the vault has an
`origin`. Existing `current-state.md` files are never overwritten. `--dry-run` prints the
same existing-attachment summary plus `.agents/current-state.md would be created` without
writing.

When live `attach` changes any parent project file in the instruction or agent memory config
steps, it prints one final `marrow did not commit these project files.` reminder after
those sections.

**Success summary.** Successful attach modes identify the managed project with three fields:
`project` is the absolute parent project path, `location` is the absolute `.agents` path,
and `key` is the stable marrow identity. An existing attachment starts with
`<project> is already managed by marrow`. Attaching an existing branch starts with
`attached <project> to marrow`.

**Vault push preview.** With an `origin`, `--dry-run` prints
`vault: would push to origin/<branch>` when the live run creates or adopts
`.agents/`, or repairs a missing `current-state.md` in an existing attachment.
When a parent-instruction update is the only possible vault write, the preview
names the same destination and says the push depends on whether the README
has changes to commit after recording the note version. Without `origin`, a
preview that would or may commit reports that the commit stays local. A preview
with no anticipated vault commit omits the push line. The preview itself creates
no commit and pushes nothing.

### Adopting an existing `.agents/`

**Preconditions** (checked before any project or project-branch mutation; the initial
origin fetch described above may refresh remote-tracking refs; first failure aborts with
a message on stderr and exit `1`, `--dry-run` included):

1. `<project-path>/.agents` must be a directory (not e.g. a plain file).
2. `<project-path>/.agents/.git` must not exist (i.e. it isn't already a marrow worktree).
3. The deterministic `<identity>` branch must not already exist.
4. `<project-path>` must be a git repository, and `.agents` must not be **tracked** by it (see
   the state table below).
5. No Markdown file that would be committed may hold conflict markers (`sync` → Conflicted
   files). The message names the files. Files that an ignore rule excludes are not read.

| Parent-repo state of `.agents`       | Precondition result | What happens                                                                                                                                                                                                                      |
| ------------------------------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ignored (matched by `.gitignore`)    | pass                | proceeds silently                                                                                                                                                                                                                 |
| untracked, not ignored               | pass                | appends `.agents/` to `<project-path>/.gitignore` (creating the file if absent); prints a reminder that _the parent-repo commit of that `.gitignore` change is the user's to make_ — `attach` never commits in a repo it doesn't own |
| tracked (in the parent repo's index) | **abort**           | prints the exact untracking steps (`git rm -r --cached .agents`, add `.gitignore`, commit) and tells the user to re-run `attach` after — this is a manual, attended step; see `safety.md`                                            |
| not a git repository                 | **abort**           | reports that the parent directory isn't a git repo                                                                                                                                                                                |

**`--dry-run`**: runs preconditions (including the git identity precondition above) and the
`.gitignore`-state check (reporting what it _would_ append, without writing), prints `would attach <project> to marrow` with `project`,
`location`, and `key` fields, prints the planned adopt mode, then runs the parent config
checks described above and exits `0`. It does not write project files, alter the worktree
registry, or change a project branch. The initial fetch may update vault remote-tracking
refs. It is safe to run against a real project.

**Live run**, once preconditions pass:

1. **Backup.** `tar -czf <MARROW_HOME>/backups/<project>-<UTC-timestamp>-<uuid>.tar.gz -C <project> .agents`, where `<UTC-timestamp>` is a sub-second ISO timestamp (colons and the decimal point replaced with `-`) and `<uuid>` is a random UUID — collision-proof across same-basename projects, explicit `--id` values, and repeated or concurrent adoptions on the same day. The generated path is checked against disk before `tar` runs, and the tarball's size and `tar -tzf` listing are both checked after; any failure aborts before the project is changed.
2. **Ignore.** If needed, append `.agents/` to the parent `.gitignore`. The verified backup exists before this first project write.
3. **Move aside.** `<project>/.agents` → `<project>/.agents.pre-marrow` (rename, same volume — not a copy).
4. **Create the worktree.** `git worktree add --orphan -b <identity> <project>/.agents` runs against `<MARROW_HOME>/vault.git`. On failure, step 3 is undone (`.agents.pre-marrow` renamed back to `.agents`) before erroring out — the project directory is never left without a `.agents/`.
5. **Restore contents.** Every entry under `.agents.pre-marrow/` — including dotfiles — is moved into the new (currently empty) worktree, then `.agents.pre-marrow` is removed.
6. **Working-memory files.** `templates/persistence-block.md` (`{{project}}`/`{{branch}}` substituted, read from the tool's own install location) is appended to `.agents/README.md`; if no `README.md` existed, one is created first from `templates/readme-seed.md`. Either way, the block's current version is recorded under the `persistence-block` key in the README's frontmatter ledger (`CONVENTION.md` → Version ledger) in the same write. If `current-state.md` is absent, marrow creates it from `templates/current-state.md` with the current date, parent `HEAD` short SHA (or `no-HEAD` when the parent has no commit), and a truncated summary of that commit's subject line (blank when there is no commit). An existing `current-state.md` is never overwritten.
7. **Commit and push.** `git add -A`, commit `<project>: adopt into marrow`. If the vault has no `origin` remote, the commit is left local; otherwise `git push -u origin <project>`.

**Verification.** After the push succeeds, or after the commit when there is no origin, a
recursive file-count/size snapshot of the new worktree (excluding `.git`) is compared
against the snapshot taken before step 1. The command prints `attached <project> to marrow`
with `project`, `location`, and `key` fields; an `Adopted existing .agents` block with
the backup path, `files: <before> before, <after> after`, and `size: <before>B before,
<after>B after`; then `vault: pushed origin/<project>` or `vault: not pushed (no origin
configured)`. If the after-count or after-size is _smaller_ than before, the commit (and
push, if any) have already happened, but the command then prints a `WARNING possible
content loss` naming the backup tarball and exits `1` — a human needs to look.
Otherwise it runs the parent config steps described above and exits `0`. Those files are
parent-repo changes, and marrow prints that the user must commit them. The
persistence-block append and required-file creation account for the normal small size
increase; the count only decreases in an actual loss.

**Conflicted files.** Adoption refuses them (precondition 5), so `attach` never commits a
half-merged file. On a project that is already attached, `attach` does not write a
`.agents/README.md` that holds conflict markers or has an unmerged index entry (`refresh` →
Conflicted README). It prints a `WARNING` naming the file and the `refresh` command to run after
resolving it, and the exit code is unchanged. A conflicted file anywhere in the memory also
leaves the note-version commit unmade, for `sync` to pick up, and stops `attach` from creating a
missing `current-state.md` (exit `1`).

**Exit codes.** `2` (from `marrow` dispatch): missing `<project-path>` argument. `1`: any
precondition failure, backup failure, project-file write failure, worktree-creation
failure, commit/push failure, or a post-adoption content-count/size shrink. `0`: adopted
cleanly.

### Creating a fresh `.agents/`

Used automatically when `<project-path>/.agents` and its identity branch do not exist. It
creates the project directory if needed, then runs the same worktree-creation, README, and
`current-state.md` seeding (from templates read from the tool's own install location),
and commit/push steps as the adopt path (steps 4, 6, 7 above), plus
the shared `.gitignore` handling and parent config step described above — which here runs
against a directory that may have just been created and need not be a git repo at all. The
commit message is `<project>: init via marrow attach`. There is no backup step — there is
nothing to back up. As with adopt, a missing `origin` remote on the vault leaves the commit
local and reports `vault: not pushed (no origin configured)` after the attach result.
`--dry-run` reports the `.gitignore` and parent config steps it would take, prints the
same `project`, `location`, and `key` fields with `plan: create new .agents`, then runs
the parent instruction-block check described above and exits `0` without changing the
project, worktree registry, or project branch. Its initial fetch may update vault
remote-tracking refs.
Exit `2` on a missing `<project-path>` argument, `1` on the branch-exists failure above, a
project-file write failure, or a worktree/commit/push failure, and `0` on success.

## `refresh`

```
marrow refresh [project...] [--dry-run]
```

Reconciles every attached project's marrow-managed footprint — the `.agents` note in
`AGENTS.md`/`CLAUDE.md`, the `.agents/README.md` working-memory persistence block, the
`CLAUDE.md` redirect stub, and the `.codex`/`.claude` memory-disable settings — against
whatever the current templates say. The note and redirect/settings concerns are the batch
form of `attach`'s already-attached path (see `attach` → Parent instruction block, Claude
Code redirect, Parent agent memory config above), calling those same functions per project
rather than redefining them; the persistence-block concern mirrors `doctor`'s own
`persistenceBlockStatus` check and reuses `attach`'s `writeReadme` as its mutator. It never
touches `.agents/current-state.md` (creation or staleness — that stays `sync`'s and
`attach`'s remediation) and never fetches, commits, or pushes any vault git state — unlike
`attach`, a `refresh` that updates the note or the persistence block leaves the resulting
`.agents/README.md` ledger edit uncommitted, for a later `marrow sync` to pick up.
The README's sync command uses the vault branch name so it works across checkouts
with different directory names.

**Where the block ends.** The block ends after its `marrow status` bullet, and the thread hint
or old closing fence that may follow it. Everything below that is the user's and is kept, with
or without a heading. If that bullet was edited, the block ends with its first list. Edits
inside the block are replaced.

**Conflicted README.** `refresh` does not write a `.agents/README.md` that holds conflict
markers (`sync` → Conflicted files, the marker sequence) or has an unmerged index entry.
Replacing the managed section there can delete only some of the marker lines, and `sync`
would then commit the half-merged file. When the block or the note-version ledger is due, the
project gets one `ERROR` line that names the file, says to resolve it first, and prints the
command to re-run, in dry-run and live mode alike. The file stays byte-equal. The note,
redirect, and settings fixes still run, and so do other targets. A project whose only pending
fix is the block counts as neither updated nor unchanged. A project with no README write due
is not reported here; `doctor` and `sync` report its conflict.

The managed README block includes `marrow thread list --ready` when `threads/`
contains a Markdown file named for a thread record. An empty directory does not
add the hint. The status check and writer use the same rendered block. The first
`marrow thread create` adds the hint itself to an unedited block (`thread` → Write protocol,
step 6); `refresh` covers the other ways the block falls behind, including an edited block and
a failed update there.

**Targets.** Resolved exactly like [`sync`](#sync): the named local project directory
basenames (or exact branch names), or every attached project worktree if none are named.
Every target this command can name is by definition already attached — there is no
create/adopt path to gate. Each target resolves independently to exactly one worktree; a
target matching none prints `unknown project: <target>`, one matching more than one prints
`ambiguous name <target> matches: <path1>, <path2>`, and either way the remaining targets
still proceed. A target whose worktree directory is missing is skipped rather than
crashing: naming it explicitly prints `ERROR` and fails the command, appearing only because
no targets were given prints `WARN` and continues — either way the line names the path and
`marrow detach <branch>` as the remediation, matching `sync`'s equivalent case exactly.

**Per project.** Whether a resolved, present project needs anything is checked first and
silently, using the same read-only checks `doctor` already uses (`agentsBlockStatus`,
`persistenceBlockStatus`, `needsClaudeRedirect`, and the equivalent settings check). A
project that is already fully current is counted and skipped without printing anything for
it. A project needing at least one of the four concerns fixed gets one `<name>:` heading,
then `refresh` runs `ensureAgentMemoryDisabled`, `ensureAgentsBlock`, `ensureClaudeRedirect`,
and (if the persistence block needs it) `writeReadme`, printing whatever each step itself
prints (including a concern that turns out to already be fine, such as `Project settings
already up to date.` when only the note was stale) underneath the heading — a labeled
`.agents/README.md ... would add/update working memory block (v<old> -> v<new>)` line for
the persistence-block concern, mirroring the note's own labeling. `--dry-run` previews every
needing-work project's plan without writing anything. `refresh` writes plain files in the
parent project directory exactly as `attach` does, plus `.agents/README.md` in the vault
worktree for the note-version ledger and the persistence block — never `current-state.md`,
and never a commit. A final `refresh: <n> project(s) updated, <m> unchanged` line closes
the run, where `<n>` counts projects that needed at least one fix (live or previewed) and
`<m>` counts only successfully checked projects that needed none — skipped or
target-resolution-failed projects count toward neither (see also Conflicted README).

**Duplicate notes.** A file that holds a second unfenced managed note (same detection as
`doctor`: the managed lead and the exact `.agents/README.md` link, outside code fences)
gets one warning line under the project's `<name>:` heading, in dry-run and live mode alike.
This applies when the primary note is current, so the project prints its heading and the
warning but still counts as unchanged. When the primary is stale, `refresh` repairs it in
place as usual, counts the project as updated, and prints the warning after the other
output. `refresh` never edits or removes an additional block; it keeps its bytes. The
warning leaves the exit code at `0`.

**Exit codes.** `0`: every resolved target was checked (whether or not anything needed
fixing). `1`: an unknown or ambiguous project name was given, or an explicitly named
target's worktree directory was missing, or a README write was due and the README is
conflicted.

## `detach`

```
marrow detach <project> [--vault-only] [--dry-run]
```

Ends a project's attachment while retaining its vault branch. `<project>` resolves like a
`sync` target: the local project directory basename, or the exact branch name; exactly one
match is required — no match is `unknown project: <project>`, more than one is `ambiguous
name <project> matches: <paths>`. Neither mode deletes a branch or touches a configured
remote.

The registered worktree's state and the file-disposition flag decide what happens:

| Transition | Command and behavior |
| --- | --- |
| Attached → unmanaged, files kept | Bare `detach` removes the marrow persistence block — recognized by its heading and identifying sentence, including an older differently-headed historical form — and the frontmatter version ledger — delimiters included, if nothing else remains in them — from `.agents/README.md`. It commits only that removal from the prior branch tip, releases the worktree registration, removes the `.git` pointer, and leaves `.agents/` on disk as ordinary files. Dirty worktrees are allowed because disk is the record; the uncommitted-change count is reported and unrelated README edits remain only in the retained files. |
| Attached → branch-only | `detach --vault-only` removes the worktree directory and retains its branch. It refuses a dirty worktree, and a worktree holding ignored untracked files (matched by `.gitignore`, repository excludes, or `core.excludesFile`), because the branch becomes the only copy and cannot hold either. It also refuses when Git cannot answer the ignored-file check. Tracked files that match an ignore rule are on the branch and do not block it. This is reversible parking. Re-running `marrow attach <project-path>` later picks up exactly where it left off. |
| Directory already missing (`architecture.md` → Design model) | Either form clears the stale registration only with `git worktree remove --force <path>`. There is no directory to keep or remove, so the flag is ignored. |

The default is a one-way exit rather than parking. It leaves an ordinary `.agents/`
directory while the same branch remains in the vault, so a later `attach` refuses the
local-content-plus-existing-branch conflict and tells the user to inspect both sources.
No mode is provided to merge them automatically.

Default detach does not edit the parent repository. It leaves `.agents/` ignored, leaves
the `.agents` instruction note in `AGENTS.md`/`CLAUDE.md`, and leaves `.codex`/`.claude`
memory settings unchanged. Those files express the working-memory convention rather than
vault backing. The command prints each retained artifact and how to change it. The marrow
persistence block inside `.agents/README.md` is different: its worktree, sync, status, and
doctor claims become false after detachment, so the default removes it before releasing the
worktree — along with the frontmatter version ledger, since a detached project's retained
files should carry no marrow bookkeeping at all. No backup tarball is needed: the default
deletes no content, and `--vault-only` refuses unless the retained branch already holds all
content.

**`--dry-run`.** Prints the full plan for the selected disposition and writes nothing.
The default previews a dirty worktree successfully and says its changes remain in the
retained files. `--vault-only --dry-run` still refuses a dirty worktree or ignored untracked
files; dry runs preview a plan, not a bypass of that mode's safety boundary.

The ignored-file refusal lists up to 10 paths with the total count and names plain
`marrow detach <project>` as the recovery option: it keeps the files on disk and retains the
branch. Moving or deleting the ignored files and retrying also works. Paths are read from
NUL-separated Git output, so unusual file names are reported exactly.

**Output.** Both modes print the retained branch. The default names the retained file path,
warns when it began dirty, and lists the parent artifacts left unchanged. `--vault-only`
prints any unpushed commit count still held on the branch. For an already-missing worktree,
the output notes that nothing was pushed or deleted.

**Exit codes.** `2` (from `marrow` dispatch): missing `<project>` argument. `1`: unknown or
ambiguous project name, a dirty or ignored-files `--vault-only` refusal, persistence-block commit failure,
or worktree-release failure. `0`: detached cleanly, or the dry-run preview printed.

## `doctor`

```
marrow doctor [--verbose]
```

`doctor` verifies the machinery that preserves memory: the installation, vault,
worktrees, remotes, and mechanical convention requirements. Unlike `status`, it may use
the network and refresh `origin/*` refs. It never writes project files, working memory,
or vault project branches. It checks whether a stamp is well formed. See `status`
for freshness, file size, and blocked-on-you signals, and `sync` for write-time warnings.

It writes `checking vault and project worktree health...` as a transient terminal status,
then runs the fixed checks below in order. `WARN` and `FAIL` lines always print. `OK`
lines print only with `--verbose`/`-v`; a clean default run prints only the summary.
Per-project `WARN` and `FAIL` lines remain explicit. Checks that pass for every attached
project are summarized as one `OK` line rather than one per project. Output ends with
`doctor: OK`, `doctor: OK (<n> warnings)`, or `doctor: FAIL (<n> failures[, <n> warnings])`:

| Check                                                                                                                                                                                                                         | Result on failure                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git --version` is at least 2.42, the release that added `git worktree add --orphan`                                                                                                                                         | FAIL below 2.42 — `attach` and `publish` cannot run at all. WARN if the version string cannot be parsed, so an exotic build is never blocked. Checked first, before any vault finding |
| `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT` both resolve in `<MARROW_HOME>/vault.git`. Inspection only: no test commit is written, and the vault's refs are unchanged. An empty vault with a usable identity passes | FAIL — marrow cannot commit. Names the vault and failing role and gives the `git -C '<vault>' config user.name`/`user.email` commands |
| Every locally registered worktree is named `.agents`                                                                                                                                                                          | FAIL                                                                                                                                                                    |
| Every registered worktree's directory still exists on disk                                                                                                                                                                    | WARN per missing worktree, naming the path and `marrow detach <branch>` as the remediation |
| Every registered worktree has a branch checked out | FAIL per worktree, giving the state (usually a stopped rebase) and the commands to fix it. The other per-project checks skip it |
| Project branches in the vault with no worktree on this machine are listed by name                                                                                                                                            | Never fails — reported as an `OK` line. Attaching a subset is a deliberate choice, not drift; it is surfaced only because it bounds what `grep` and `status` can see    |
| Every project worktree's parent repo ignores `.agents` (`git check-ignore -q -- .agents` in the parent dir). A parent with no work tree passes (not a git repository, or a bare container whose `.git` file points to a bare repository) — there is nothing it could commit `.agents/` into | FAIL                                                                                                                                                                    |
| Every project worktree's parent `AGENTS.md`/`CLAUDE.md` carries the current marrow `.agents` note, recognized the same way `attach`'s parent instruction block check recognizes it                                              | WARN per project missing or carrying a stale note, with `marrow refresh <project-dir>` as the remediation. Home-directory paths in the command may print with `~`            |
| No parent `AGENTS.md` or `CLAUDE.md` holds a second marrow `.agents` note: an unfenced `[!NOTE]` block, separate from the one `attach` would repair, with the managed lead and the exact `.agents/README.md` link. Fenced examples and ordinary linked quotations do not count | WARN once per file, naming the copy count and asking for manual cleanup. marrow does not choose which copy to keep and never edits the extra. A project with a duplicate is left out of the `OK` count of current notes |
| Every project worktree's `.agents/README.md` carries the current working-memory persistence block, by the same exact-content comparison `attach` uses                                                                          | WARN per project missing or carrying a stale block, with `marrow refresh <project-dir>` as the remediation |
| Whenever a project worktree's parent `AGENTS.md` exists, its parent `CLAUDE.md` also exists (so Claude Code, which only auto-loads `CLAUDE.md`, actually loads the note) — a parent with no `AGENTS.md` at all passes, since there is nothing to redirect | WARN per project with `AGENTS.md` but no `CLAUDE.md`, with `marrow refresh <project-dir>` as the remediation |
| No `*-plan.md` file sits directly in a project worktree's root. This catches only the legacy `-plan.md` naming: current guidance places plans at `plans/<slug>.md` (`../CONVENTION.md` → Files — the suffix stutters, though existing `-plan.md` files stay valid). `status`'s blocked-on-you scan reads only a direct `plans/*.md` child, so a root-level plan is invisible to it | WARN per project, naming the count and `move them into plans/` as the remediation. Never FAIL — misplaced plans degrade one `status` signal; they do not break marrow or risk data |
| No other `.md` file sits directly in a project worktree's root outside the four names `../CONVENTION.md` → Files recognizes there (`README.md`, `current-state.md`, `deferred-items.md`, `agent-notes.md`); a root `*-plan.md` file is reported separately, by the check above, never by this one | WARN per project, naming the count and file names, with recasting into `plans/`, `research/`, or `analysis/`, canonizing, or deleting as the remediation — marrow cannot say from a name alone which applies. Never FAIL, same reasoning as the plan-file check above |
| Every project worktree contains the required `current-state.md` resumption record with a well-formed line beginning `As of YYYY-MM-DD (@<short-sha> + <parent commit subject>)` (`@no-HEAD` is also valid)                                          | WARN per project missing `.agents/current-state.md` or carrying a malformed stamp, with `marrow sync <project>` after correction                                        |
| No `threads/*.md` record is invalid and no reserved `threads/.tmp-*` file remains (`thread` → Status and doctor). A project with no `threads/` directory passes                                                                 | WARN per project, naming the file count and names, with editing or deleting them by hand as the remediation. Never FAIL — it blocks only `thread` mutations, not marrow    |
| No two thread records in one project share a five-character prefix (`thread` → Refs)                                                                                                                                            | WARN once per shared prefix per project, naming the full ids, with referring to them by full id as the remediation. Never FAIL — full ids still work                       |
| No project worktree holds a conflicted file (`sync` → Conflicted files), whether uncommitted or committed                                                                     | FAIL per project, naming the count and file names; `marrow sync <project>` refuses the project and prints the next step. FAIL with the reason if the files cannot be checked |
| `origin` remote is configured on `<MARROW_HOME>/vault.git`                                                                                                                                                                    | WARN if absent                                                                                                                                                          |
| `origin` is reachable (`git ls-remote origin`; no `--exit-code`, so a reachable remote with zero refs — e.g. before the first `marrow publish` — is not misreported as unreachable) | FAIL if unreachable                                                                                                                                                     |
| `origin` refs can be refreshed (`git fetch --prune origin`)                                                                                                                                                                   | FAIL if fetch fails                                                                                                                                                     |
| `origin` visibility is `PRIVATE`, checked via `gh repo view --json visibility` when `gh` is on `PATH`                                                                                                                         | FAIL if a successful `gh` call reports non-`PRIVATE`; WARN (not FAIL) if `gh` is absent or the call itself fails for any other reason (e.g. not a GitHub-hosted remote). The check runs `gh repo view` from the vault; a separate push URL (`remote.origin.pushurl`, `pushInsteadOf`) is not examined, so the repository checked can differ from the one pushed to |
| Each project worktree isn't more than 20 commits ahead of `origin/<branch>`, and has an `origin/<branch>` to compare against at all                                                                                           | WARN only; missing refs may be aggregated with `marrow sync` as the remediation                                                                                         |
| No tarball under `<MARROW_HOME>/backups/` is older than 30 days                                                                                                                                                               | WARN only, aggregated to one line naming the count, the directory, the files and when to delete them (never one line per tarball — backups are never auto-deleted, so that would only grow)            |
| `marrow` resolves on `PATH` (`Bun.which("marrow")`)                                                                                                                                                                           | WARN only                                                                                                                                                               |

`doctor` checks the **vault's** origin only — the tool repo's own git hygiene is not
marrow's concern, the same as it is not marrow's job to audit attached projects' parent repos.

A worktree reported missing is excluded from every other per-project check that needs its
directory (`.agents`-ignored, ahead/behind) — there is nothing on disk to check — so those
checks' `OK` summaries count only present worktrees.

The vault's worktree registry is the source of each path; marrow does not require a common
projects root.

**Exit codes.** `1` if any check produces `FAIL`; `0` otherwise. `WARN` never affects the
exit code. Malformed options exit `2` before `doctor` runs.

## `grep`

```
marrow grep <pattern> [rg-args...]
```

Runs across every project worktree path (not the tool repo's own files, not anything
under `MARROW_HOME` directly), via
`rg --hidden --no-ignore -g '!.git' <pattern> [rg-args...] <worktree paths...>`. `rg` is a
hard requirement: without it on `PATH`, `marrow grep` prints `rg is required for marrow
grep` and exits `1` rather than falling back to a different search — a prior BSD `grep`
fallback changed match semantics silently and was removed. The `-g '!.git'` exclusion is
deliberate and load-bearing: `rg --hidden --no-ignore` on its own still descends into
`.git` directories (verified empirically — `--no-ignore` only disables `.gitignore`-based
filtering, it does not by itself keep `rg` out of VCS internals the way plain `--hidden`
alone would). `rg-args` are passed through verbatim after the pattern, before the worktree
paths, so ordinary `rg` flags (`-i`, `-C3`, …) work as expected. marrow does not parse them
at all — that includes `-h`/`--help`, which `rg` receives rather than marrow (see "Global
flags" above).

marrow adds **no content-based default exclusions** beyond `-g '!.git'`, which exists to
keep `rg` out of VCS internals rather than to filter project content. A mature `.agents/`
can hold scripts, fixtures, and generated output alongside its prose, and skipping those
by default would make `grep` report a partial search as a complete one — the exact failure
the unattached-branch caveat above exists to prevent, one level down. Scoping is the
caller's, and `rg`'s own globs already do it: `marrow grep "TODO" -g '*.md'` searches prose
only. Because `rg-args` land after marrow's own flags, any glob given this way composes
with the `.git` exclusion rather than replacing it.

When the vault holds project branches that have no worktree on this machine, `grep`
writes one caveat line to **stderr** before running the search, naming the count and the
branches:

```
marrow grep: searched 4 of 7 project branches; 3 branches in the vault not attached on this machine (attach with `marrow attach <project-path>`): docs, notes, scratch
```

This is stderr, never stdout, so it does not contaminate the match stream callers pipe,
and it does not affect the exit code. It exists because a partial search that reports as
a complete one is a false negative — the searcher concludes the note isn't there. The
same line appears (worded `no project branches are attached here`) in the zero-worktree
case, where the bare `No project worktrees.` would otherwise read as "the vault is
empty".

A registered worktree whose directory is missing (`architecture.md` → Design model) is
excluded from the search rather than passed to `rg`/`grep` as a nonexistent path. One
stderr line names the skipped branches and `marrow detach <project>` as the remediation,
same channel and same non-contamination rule as the unattached-branches caveat above. If
every remaining worktree is missing, `grep` prints `No project worktrees.` to stdout after
reporting the missing registrations and exits `0`, the same as the zero-worktree case.

Output streams directly to the terminal (not buffered/parsed by marrow). With zero
project worktrees, prints `No project worktrees.` to stdout and exits `0` without
invoking `rg` at all (this also means `rg`'s absence is never reported in that case).
Otherwise, once `rg` is confirmed on `PATH`, the exit code is whatever the `rg` process
returns — conventionally `0` (match found), `1` (no match), `2` (usage/other error). `1`
also results if `rg` isn't on `PATH`; `2` also results from `marrow`'s own dispatch if
`<pattern>` is omitted entirely.

## `history`

```
marrow history <path-fragment> [--project <project>]
```

Looks up paths in the commits of one project's local branch in the vault. `grep` searches
current worktree contents. `history` searches past and present paths, not contents.

**Project selection** is the same as [`thread`](#thread): `--project`, else the worktree
containing the current directory. Naming a vault branch that is not attached on this
machine exits `1` and says to attach it. A worktree with a detached `HEAD` names no branch.
While one exists, a project that does not resolve is reported with the detached paths, and no
attach is advised. A missing worktree directory is an error.

**Matching.** `<path-fragment>` is a case-insensitive substring of the path relative to
`.agents/`, not a glob. A leading `./` is dropped. So is a leading `.agents/`, in any case,
unless the history has a `.agents/` directory inside the memory. An absolute path inside
`.agents/` is made relative to it. Any other fragment, such as `.agent` or `.env`, is matched
as typed. An empty fragment lists every path. Earlier names of a matching
path are listed too. They are linked by the renames in any diff, including a merge's diff
against each parent, so a listed name can be only loosely related. Renames are git's
similarity detection: a file renamed and heavily rewritten in one commit shows as a removal
and a new path. Empty files are never paired.

**Output.** Paths in sorted order. Each path has a header line, then one line per version:
commit date, commit, and a command that writes that version's original bytes to stdout.
The command names the vault by absolute path.

```
notes/old plan.md  (not in the current tip; removed in 2026-03-04 5f0c2a9d1b7e)
  2026-03-02  9b1e4c77a0d2  git --git-dir=/home/me/.marrow/vault.git cat-file blob 3c9a51e0f2b8
  2026-03-01  0d4f8a216c35  git --git-dir=/home/me/.marrow/vault.git cat-file blob a17be93d4c60
```

**Header.** It starts with `current` or `not in the current tip`, decided only by whether
the branch's last commit has a file at the path. The rest are statements about single
commits:

- `renamed to <path> in <date> <commit>` and `removed in <date> <commit>`, only for a path
  not in the tip. Every such commit is listed.
- `renamed from <path> in <date> <commit>`.
- `a merge diff pairs it with <path>`: a rename seen only between a merge and some of its
  parents. It does not say which name came first or which was kept.

A merge commit counts as removing or renaming a path only when its diff against every
parent shows that change.

**Versions.** Every distinct content committed at the path, listed once, dated at the
newest commit that wrote it: a commit none of whose parents had that content at that path.
The content in the tip is first for a current path. The rest are newest first.

**Merges.** The line `history crosses a merge: order and dates do not show which content
was kept` follows the header when a merge's diff against any parent lists the path, or when
the commits that changed the path are not all ancestors of one another. Without that line
the order is the order in which the contents were written. `history` does not work out
which content a merge kept.

`history` writes nothing: no fetch, no checkout, no lock files. Commits not yet merged
into the local branch and uncommitted changes are not searched. Git settings that change
log output, such as `diff.renameLimit` and `diff.orderFile`, are overridden.

**Exit codes.** `0`: at least one path matched. `1`: no path matched, the branch has no
commits, the project did not resolve, or a git command failed. A failure prints one
`history:` line. `2`: usage error.

## `links`

```
marrow links <path> [--project <project>]
```

Reports what in one project's memory points at a file or directory there. Run it before
deleting or moving that path, or afterwards to find the links that broke. It writes nothing.

**Project selection** is the same as [`history`](#history).

**Target.** `<path>` is relative to `.agents/`, not to the current directory. A leading
`.agents/` is dropped, in any case. An absolute path inside `.agents/` is accepted. A path outside it, or
`.agents/` itself, is refused. The path need not exist. A target covers the path and
everything under it. Matching ignores case and Unicode normalization form.

**Files checked.** Every `.md`, `.markdown` and `.mdx` file on disk under `.agents/`,
committed or not, except files at or under the target. `.git` is skipped. Symlinked files and
directories are not read and are named in the output. Link destinations and the target
are also resolved through symlinks, so a link through a symlinked directory counts.

**Links.** Inline links and images, reference definitions (used or not), and `href`/`src`
attributes. A destination is resolved from the linking file's directory. Anchors, queries,
titles, `<...>` destinations, percent-encoding, backslash escapes, `&amp;` and numeric
character references are handled. A destination starting with `/` is tried as a filesystem
path and as a path from `.agents/`. `file:` URLs are paths. Other URLs are not links to the
target. This is not a Markdown parser: links are reported wherever they appear, including
inside code blocks, code spans, HTML comments and front matter.

**Other lines naming its path.** Lines without a reported link that contain the target's
path relative to `.agents/` as text, in code or not. A target with no `/` or `.` in it is
searched with a trailing `/`.

**Output.** The resolved target and whether it exists. Then each link as `file:line` and
destination, and each other line as `file:line` and its text. Then the number of files
checked and what was not checked: non-Markdown files, the parent project, other projects,
trackers and other external places, and references by file name or id without the path.

```
target: plans/old.md  (file) in alpha
Markdown links to it (1):
  README.md:12  plans/old.md#goal
Other lines naming its path (1):
  current-state.md:5  Next: finish `plans/old.md`.
Checked 14 Markdown file(s) in /home/me/code/alpha/.agents, leaving out 1 inside the target.
Not checked: 2 non-Markdown file(s); the parent project; other projects; trackers and other external places; references by file name or id without this path.
```

**Exit codes.** `0`: at least one line was listed. `1`: nothing was listed, the target was
refused, the project did not resolve, or a file could not be read. A failure prints one
`links:` line. `2`: usage error.

## `thread`

```
marrow thread create <title> [--slug <words>] [--parent <ref>] [--priority <0-4>] [--blocked-by <ref>]... [--body <text>|-] [--project <project>]
marrow thread show <ref> [--json] [--project <project>]
marrow thread list [--ready] [--state <state>] [--blocked-on-user] [--parent <ref>] [--all] [--json] [--project <project>]
marrow thread set <ref> [field options] [--expect <sha256>] [--project <project>]
marrow thread close <ref> --kind <kind> --reason <text> [--duplicate-of <ref>] [verification options] [--expect <sha256>] [--project <project>]
marrow thread rename <ref> [<phrase>] [--expect <sha256>] [--project <project>]
marrow thread tidy [--project <project>]
```

`thread` manages `threads/<id>.md` records (`../CONVENTION.md` → Threads for the format,
lifecycle, and graph rules). It is a command group: `marrow thread --help` lists the seven
verbs and `marrow thread <verb> --help` prints that verb's usage, options, and help
paragraph. Both are generated from the command table, which nests one level for this
group. Existing commands' help and error output do not change. A missing or unknown verb
prints the group's usage to stderr and exits `2`.

**Project selection.** `--project <project>` names a project the way `sync` does (stable
identity or unique directory name). Without it, the project is the registered worktree
that contains the current directory, or whose parent project directory contains it. If
neither resolves to exactly one worktree, the command exits `1` naming the problem. It
never falls back to another project, and a missing worktree directory is an error.

**Refs.** `<ref>` is a thread `id`, its five-character prefix, or the start of either,
optionally written `<project>#<ref>` (the project part must match the selected project).
A ref resolves in this order: an exact id, an id that starts with the ref, an id whose
phrase (the part after the first `-`) starts with the ref, then the one id whose prefix
equals the ref's text before its first `-`. The two start-of-id forms need at least three
characters. The last form is how a renamed thread is found by its old name: `ar389-old-title`
resolves to `ar389-new-title`, and the command prints `thread: ar389-old-title is now
ar389-new-title` to stderr. A ref that matches several threads exits `1` and lists them.
That includes a prefix that two threads share (the same day code and `RR` chosen on two
machines, or reused after a day's 100 pairs are taken): the full id still works.
`doctor` reports a shared prefix, and `sync` notes one that a fast-forward brought in.
An unknown ref exits `1`. Mutations resolve every ref against the graph loaded under the writer
lock (Write protocol), not against an earlier read. A rename or a new thread that lands before
the lock is taken is therefore seen: the ref resolves again, or is refused as unknown or
ambiguous. Reads take no lock.

**`create`** writes a new record with `status: open`, the given `--priority`
(default `2`), and `created_at` set to the current local time with its UTC offset. `<title>` is one line of at
most 200 characters. `--parent` and `--blocked-by` set the matching fields;
`--blocked-by` repeats. The body is a single `Context` heading, plus the `--body` text when given. It prints
`created <project>#<id>` to stdout. A project's first thread also updates the persistence block
in `.agents/README.md`, uncommitted like the record (Write protocol, step 6). The id is built as `../CONVENTION.md` → Threads
describes. `--slug <words>` sets the id's phrase instead of taking it from the title; a
value that is not one to four lowercase words joined by hyphens, at most 32 characters, is
a usage error (`2`), as is a title with no usable words when `--slug` is absent. A new record that would create a cycle, an unknown or
self reference, or an existing full id is refused. A prefix no thread has used for the day is
chosen first; once all 100 are used, prefixes are reused. `create` exits `1` only when every id
for the day with that phrase already exists.

`--body <text>` puts the text under the `Context` heading, after one blank line. It is part of the
one file `create` publishes. `--body -` reads the text from stdin to end of input; `create` never
reads stdin otherwise. A value that starts with a dash, such as a Markdown list, is written
`--body=<text>`; `--body "- item"` is a usage error. Carriage returns directly before a line feed
are dropped, so CRLF becomes LF. Leading lines holding only spaces and tabs are dropped. All
trailing whitespace is removed, and the body ends with one newline. Other text is stored as written.
There is no size limit. A body that is empty or only whitespace is a usage error (`2`), as is stdin
that is not valid UTF-8. A stdin that cannot be read, such as a directory, exits `1` with one line.
None of these writes a record. An argument is decoded by the runtime before marrow sees it and is
not checked. stdin is read before the writer lock is taken.

**`show`** prints the record's metadata, its body, the ancestor chain from the root,
its children with their statuses, each blocker with its status, and a version: the
SHA-256 of the whole file's bytes, which changes on any edit including body edits. The
text form labels it `(pass as --expect to set/close)`.
`--json` prints one object with `record` (the metadata), `body`, `ancestors`,
`children`, `blockers`, `blocked` (boolean), and `version`. `body` is the text after the
closing fence with up to one blank line of separator removed. The record's
exact framing after the fence is not part of the output.

**`list`** prints one line per thread: `<id>  P<priority>  <status>  <title>`, followed
by `  [blocked]` and/or `  [user]` when the thread has an unfinished blocker or a
`user_blocker`. Results sort by priority, then `created_at` (oldest first), then id. By default `closed` threads are
omitted and `--all` includes them. Filters combine with AND: `--ready` (open,
unblocked, and with no unfinished child), `--state <open|active|deferred|closed>`, `--blocked-on-user` (has a
`user_blocker`), and `--parent <ref>` (direct children). `--state closed` includes closed
threads without `--all`. `--json` prints an array of the `record` objects plus `blocked`. An empty text result
prints `No threads.`. There is no stored index or cache; every read parses the files.

**Conflict markers.** `show` and `list` print one line on stderr for each thread record file
that holds conflict markers (`sync` → Conflicted files, the marker sequence):
`thread: WARN threads/<id>.md has conflict markers; resolve them by hand`. It names every such
record file in the project, whatever ref or filter was given, and also a file that does not
parse. It covers the bytes the command loads, so it follows a symlinked record and does not
report an index entry that differs from the file. The line changes nothing else: stdout and the
exit code are the same as for a read without it.

**`set`** changes structured fields and takes at least one field option, else exits `2`.

| Field          | Options                                                                  |
| -------------- | ------------------------------------------------------------------------ |
| title          | `--title <text>`                                                         |
| status         | `--status <open\|active\|deferred>`; `closed` is rejected, use `close`    |
| priority       | `--priority <0-4>`                                                       |
| parent         | `--parent <ref>` or `--no-parent`                                        |
| blockers       | `--add-blocker <ref>` and `--remove-blocker <ref>`, both repeatable      |
| user blocker   | `--user-blocker <text>` or `--no-user-blocker`                           |

`set` prints `updated <project>#<id>` and `close` prints `closed <project>#<id>`, both to
stdout. A clearing option together with its setting counterpart is a usage error (`2`). Blocker
edits compare resolved full ids, so a prefix and a full id name the same blocker. Naming one
thread in both `--add-blocker` and `--remove-blocker` is a usage error (`2`), whether or not it
is a current blocker and in either flag order. Nothing is written. The conflict is decided on
resolved ids after the lock and before `--expect` (Write protocol, step 3), so it exits `2` even
when `--expect` is stale. An unknown or ambiguous ref exits `1`. A prefix and the full id of one
thread repeated within one option count once.
Removing a blocker the thread does not have is refused (`1`), to catch typos. Adding one it
already has changes nothing. `set --status open` on a `closed` thread reopens it and clears
`resolution` and `verification`. `set --status active` or `deferred` on a `closed` thread is
refused. Entering `active` with an unfinished blocker or a `user_blocker` is refused. Every
relationship edit and every reopen re-runs the cycle and wait-graph checks.

**`close`** sets `status: closed`. `--kind` is `completed`, `declined`, `duplicate`,
`limitation`, or `cancelled`. `--reason` is required, non-empty, and may be long.
`--duplicate-of <ref>` is required for `duplicate` and refused for other kinds.
Verification options, all optional: `--verify-command <text>`, `--verify-result <text>`,
`--verify-commit <sha>` (must name a commit in the parent repository), and
`--verify-dirty`. Closing a thread with a child that is not `closed` is refused, naming
the children. Closing an already `closed` thread is refused. marrow does not run the
command or judge the evidence.

**`rename`** changes a thread's phrase and keeps its prefix. `<phrase>` is one to four
lowercase words joined by hyphens, at most 32 characters (a usage error otherwise); without
it the phrase comes from the current title, and a title with no usable words is a usage
error. Renaming to the current phrase is refused. It publishes the record under the new
file name with the new `id`, then removes the old file, then rewrites `parent`,
`blocked_by`, and `resolution.duplicate_of` in every record that named the thread. A
record that cannot be rewritten (a failed temp write, or a change since it was read) gets
a stderr warning naming it and the error, is left as it was, and keeps working, because its
reference still resolves by prefix while no other thread shares it. The records before
it stay rewritten and the records after it are still attempted. A phrase that makes the
id of an existing thread is refused. It prints `renamed <project>#<old> to <project>#<new>`,
plus `(updated references in <n>)` when records were rewritten, where `<n>` counts only the
records actually rewritten. `--expect` applies to the
renamed record. A crash between publishing and removing leaves two files for one thread, which
nothing reports; delete the old file by hand.

**`tidy`** rewrites every record that names a thread by an old phrase so it names the
current id. A record that cannot be rewritten gets the same stderr warning as in `rename`,
the other records are still attempted, and a later `tidy` retries the rest. It prints
`updated references in <n> records`, counting the records actually rewritten, or
`no references updated (<k> failed)` when every rewrite failed (after the warnings), or
`no stale references` when there was nothing to rewrite and nothing failed. With nothing to rewrite it changes nothing,
including `.gitignore`. Its exit code is `0` whenever the command ran, warnings included.
Reads and other writes already treat such references as pointing at the current id, and a
write of that record saves the current id.

**Writes and versions.** `set` and `close` accept `--expect <sha256>`, a `version` from
`show`. When given, the write is refused with exit `3` if the file's current hash
differs. Without it, the command still refuses if the file changed between its own read
and its write. Exit `3` means the record changed under the caller: run `show` again,
review the latest record, and retry only if the change still applies. `set`, `close` and
`rename` print the same advice on stderr: "thread: <id> changed since it was read; run
`marrow thread show <id>`, review it, then retry if the change still applies". A body edit
changes the version. Only `create` accepts body text. There is no bulk update interface and no way
to replace a body; edit an existing body in an editor.

**Write protocol.** All mutations follow this sequence:

1. Resolve the worktree's git directory with `git rev-parse --absolute-git-dir` run in
   `.agents/`. Acquire `marrow-threads.lock` there by exclusive create, writing the
   owner's pid, hostname, start time, and command as JSON. If it exists, exit `1` with
   `thread: writer lock held (pid <n> on <host> since <time>): <path>. If no writer
   remains, delete it by hand.` marrow never evicts a lock and never queues. The lock
   file is outside the tracked tree. Release removes only a lock this process created.
   Nothing is read from `threads/` before this step: refs reach it as typed.
2. Parse every `threads/*.md` record and validate the whole graph. If any record is
   invalid, or the graph has a cycle or an unresolved reference,
   exit `1` and write nothing: `threads/<id>.md: <problem>; no records changed. Repair
   the file by hand, then retry.` One line per problem.
3. Decide the operation against that graph, in this order; the first failure ends it.
   Nothing has been written yet.
   1. Resolve the target, then each relationship ref, using the Refs rules. An unknown
      or ambiguous ref exits `1`. A ref that matched by an old phrase adds its
      `thread: <old> is now <new>` line to stderr, which is printed on success and on
      failure. Output names the resolved id.
   2. Usage errors that need resolved data, exit `2`: for `set`, a thread named in both
      `--add-blocker` and `--remove-blocker`; for `rename` without a phrase, a title with
      no usable words. They come after resolution and before `--expect`, so a stale
      `--expect` does not hide them.
   3. `--expect`: a mismatch exits `3`.
   4. The operation's own rules (lifecycle, `close` children and commit, `rename` phrase
      collisions), then the new graph validated again: cycles, wait graph, unknown or
      self references. A refusal exits `1`.
   A `tidy` with no stale reference finishes here: it succeeds, prints `no stale
   references`, and changes nothing, including `.gitignore`.
4. Prepare for writing, once, before the first temp file of the mutation. Ensure
   `.agents/.gitignore` contains `/threads/.tmp-*`, adding the line if needed. Verify
   with `git check-ignore` that a reserved temp path is ignored and that no tracked file
   already matches, then create `threads/` if it is absent. A failure exits `1` before
   any record is touched; a failure to write `.gitignore` or create `threads/` exits `1` as
   `thread: cannot write <path>: <error>` or `thread: cannot create <path>: <error>`, after any
   `thread: <old> is now <new>` notices, and a retry continues from what was installed. The
   first successful write in a project performs this step, and that is the opt-in. The new `.gitignore` is an ordinary working-memory change that
   `sync` commits.
5. Write the complete new file to `threads/.tmp-<id>-<pid>-<nonce>` and close it. A new
   record has the metadata block, a blank line, and the body. An existing record keeps
   its text after the closing fence exactly (the newline after the fence, the separator,
   the body, trailing newlines, or nothing), and only the metadata block is
   re-serialized in canonical form, including for `rename` targets and rewritten
   references. When the block was already canonical and nothing changed, the new file
   has the same bytes and hash as the old one.
   - If the temp file of the record the command is changing (the one `create`, `set`,
     `close` or `rename` names) cannot be written, the command exits `1` with
     `thread: cannot write <temp>: <error>` after any notices. The record is untouched and
     the lock is released, so the same command can be retried. If the partial temp cannot be
     removed, a second line `thread: could not remove <temp>: <error>` says so and the file
     stays for the user to delete.
   - `create` then publishes with `link(temp, final)`, which fails if `<final>` exists.
     On collision it tries the next candidate id: another unused `RR` for the day. If none
     is free it exits `1`. It never renames over an existing record.
   - `set`, `close`, `rename`, and `tidy` compare each target's current hash with the one read in step 2
     (and `--expect` if given), then rename the temp file over the target. A mismatch
     removes the temp file and exits `3`.
6. Unlink only the temp name. If that fails after a `create` link, the record is
   published: stdout still prints `created <project>#<id>`, stderr prints
   `thread: published <project>#<id>; could not remove <temp>: <error>`, and the exit
   code is `0`. Do not retry `create`. The leftover temp is ignored by git, excluded
   by readers, and never modified later.
   - A project's first thread also updates the README block. `create` found no record in the
     graph it loaded in step 2, so after publishing, and before releasing the lock, it re-renders
     the recognized persistence block in `.agents/README.md` in its thread form (`refresh`) and
     updates the block's ledger entry. It does so only when the recognized section is the
     current block without the thread hint, ignoring trailing blank lines. Lines added under
     the block are not part of it and are kept (`refresh`). An edited block, or one from an older template, is left byte-equal with
     no warning; `doctor` reports it and `refresh` replaces it. It never seeds or appends
     a block: a missing README, or one with no recognized block, is left alone. The new
     README is written to `threads/.tmp-README-<pid>-<nonce>`, given the old file's mode,
     and renamed over the old one, or over its target when the README is a symlink. The
     README is read again just before the rename; changed bytes count as a failure. If
     that fails, the old README stays, the thread stays, the exit code is `0`, and stderr
     prints one line:
     `thread: WARN could not update the working-memory block in <path>: <error>; run \`marrow
     refresh <branch>\``. A temp file that cannot be removed is named in that line. Later
     `create`s do not retry.

   Release the lock.

A refusal in steps 1 to 3 changes nothing: not `.gitignore`, not a record, and not the
existence of `threads/`. Only the lock file, which is outside the tracked tree, comes and goes. A failure after step 4 can still leave the ignore rule and the
directory behind: a hash mismatch at the final check, a collision on every candidate id,
or a filesystem error. marrow does not roll these back and does not remove the rule after
a failure, because the rule also protects any temp file that failure left. `rename` and
`tidy` write one file at a time and are not transactions: a record that fails after an
earlier one was rewritten gives the warning described above, and the earlier rewrite
stands. A temp file that cannot be removed after a refusal, or after `rename` published
its new name, is reported the same way and left in place; the lock is released regardless.

Each of `create`, `set`, and `close` changes exactly one record; the first `create` also rewrites
the README block (step 6). `rename` changes the
renamed record and then each record that references it, one file at a time under the same lock;
`tidy` changes each record with a stale reference. Readers never take the lock. A reader sees each
record as absent or complete, and a scan of several files is not a snapshot. The
rename in step 5 narrows but does not close the window in which an editor's save of the
same file can be overwritten: a body edit landing after the final hash comparison and
before the rename is lost. The lock coordinates marrow processes on one machine only. It
does not coordinate machines. `sync` never refuses because of a temp file or a held
lock, so a backup is always possible.

**Incomplete reads.** `show` and `list` parse every record. They print usable results
and name each invalid record on stderr as `threads/<id>.md: <problem>`, then end with
`thread: incomplete — <n> invalid records` and exit `1`. They never present a queue as
complete when a record was skipped. `show` of an unknown or invalid target exits `1`.

**Status and doctor.** `status` appends a `<n> invalid thread records` signal to a
project's `STATUS` when `threads/` contains any, and a `<n> thread records naming a renamed
thread by its old phrase` signal when records refer to a renamed thread by its old phrase. `doctor` adds one `WARN` check per
project naming invalid records and leftover reserved temp files (`threads/.tmp-*`), with
the repair stated as editing or deleting them by hand. It adds a second `WARN` naming
records that refer to a renamed thread by its old phrase, with `marrow thread tidy` as the
repair. It adds one `WARN` per five-character prefix that two or more records share, naming the
full ids. A project with no `threads/`
directory is neither flagged nor required to have one. Neither command validates
anything beyond record structure and graph rules.

**Exit codes.** `0`: success (including a published `create` whose temp cleanup failed).
`1`: failed operation or validation, invalid records, lock held, no or ambiguous
project, unresolved ref, or a filesystem error while preparing or writing the record being
changed. `2`: usage error, including a missing verb, unknown verb or
option, a missing required argument, and conflicting options. Every `2` from `create`, `set`,
`rename` and `close`, including one decided under the writer lock, prints
`marrow thread <verb>: <reason>` followed by the verb's `usage:` line, after any
`thread: <old> is now <new>` notices. `3`: stale version, from
`--expect` or the write-time recheck.

## `convention`

```
marrow convention
```

Reads and prints `CONVENTION.md` from the tool's own install location, not from
`MARROW_HOME`. Exits `0`. A missing or unreadable install copy surfaces as an unrecovered
I/O error and exits nonzero.

## `update`

```
marrow update
```

Updates the managed install (the checkout `bin/install` creates at
`~/.local/share/marrow`) from its tracked `main` branch. Takes no arguments or options
and does not require a vault.

There is one updater implementation: `update` locates the managed checkout, then spawns
that checkout's own `bin/install` with inherited stdout/stderr and returns its exit code.
It never re-implements the fetch/reset logic in TypeScript.

`toolRoot` (the currently running checkout, physically resolved) is compared against the
expected managed-checkout path `$HOME/.local/share/marrow`, itself physically resolved so
a symlinked `$HOME` is still recognized — the same handling `bin/setup`/`bin/uninstall`
use. Two outcomes:

- **Running from the managed checkout:** spawns `<managed>/bin/install`.
- **Running from a local development checkout, or any other checkout:** refuses, prints
  that this is a local checkout and must be updated with git, and exits `1` without
  touching anything.

`bin/install` itself remains authoritative for the origin check, the dirty-checkout
refusal, the fetch, and re-running `bin/setup` — `update` surfaces whatever it reports.
Missing `HOME`, a managed checkout with no `bin/install`, or the installer's own failure
(wrong origin, dirty checkout, fetch failure, setup failure) all exit nonzero with one
actionable message.

**Exit codes.** `2` (from `marrow` dispatch): an unexpected extra argument. `1`: `HOME`
unset, not the managed checkout, missing installer, or the installer's own nonzero exit.
`0`: the installer ran and reported success — either `already up to date` or `updated
<old-short-sha> -> <new-short-sha>`.

## Typical workflow

```bash
marrow init                            # one-time: create the vault's bare repo
marrow init --from git@github.com:example-owner/marrow-vault.git --dry-run # alternative: preview existing remote setup
marrow publish example-owner/marrow-vault --dry-run # optional after local init: preview private remote creation
marrow status                          # attached memory needing attention
marrow sync                            # commit + push everything dirty
marrow sync notes -m "weekly review"   # one project, a real message
marrow attach /path/to/project --dry-run   # preview before touching a real project
marrow attach /path/to/project             # for real; attended when adopting existing memory
marrow attach /path/to/new-project --id local/new-project # no prior .agents/ — created fresh instead
marrow detach old-project               # keep ordinary files; branch stays in the vault
marrow detach old-project --vault-only  # remove clean local files; branch stays in the vault
marrow doctor                          # verify marrow's setup and safety
marrow grep "TODO" -C2                 # cross-project search, rg flags pass through
marrow thread create "Ship the importer" --priority 1   # new tracked work in the current project
marrow thread list --ready             # ready work (see list) in priority order
marrow thread show kt237              # record, ancestors, children, blockers, version
marrow thread close kt237 --kind completed --reason "merged in abc1234"
marrow convention                      # what should be inside .agents/
marrow update                          # update the managed install (refuses a dev checkout)
```
