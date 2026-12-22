# The .agents/ convention

Canonical structure and maintenance rules for `.agents/` directories. Per-project
`.agents/README.md` files route locally and point here. If they disagree, this file wins.

## Purpose

`.agents/` is private per-project working memory: resumption context, plan lifecycle,
deferred work, agent guidance, and research records. It is gitignored by the parent repo
and backed by the private marrow vault as a git worktree.

Ownership boundary:

1. Marrow preserves private working memory. It does not define or replace a project's
   shared sources of truth.
2. Project instructions identify the authoritative sources for accepted requirements,
   contracts, intended behavior, architecture, operational rules, and team policy when
   those sources are not obvious.
3. `.agents/` owns private working history, progress, plan lifecycle (status, next
   step, dependencies, discovered work), investigations, deferred work, working
   decisions, and resumption context.
4. A task-local decision may remain in `.agents/`. A constraint future contributors
   must honor must be canonized in the appropriate shared source before the work is
   considered complete.
5. Route by what landing the work would change, not by what the document is called: if
   finishing work forces an edit to it — progress, status, next step, in-flight
   sequencing — it is stateful working memory and belongs in `.agents/` or the tracker;
   if only a changed decision would force an edit, it is stateless and a candidate to
   canonize under the rule above. Catching yourself editing a committed document
   because work finished, not because a decision changed, means the document is
   misplaced. Stateful memory never goes in git; a committed spec stays canonical.
6. If `.agents/` conflicts with a designated authority, the designated authority wins.
   If code/tests and a designated authority conflict, treat that as a mismatch to
   reconcile; `.agents/` never adjudicates it.
7. Link from `.agents/` to authoritative material rather than maintaining a second copy
   when practical.
8. Working history may remain private. Historical rationale needed by the wider project
   must be canonized in a shared record. Canonizing is never a license to quote private
   notes verbatim.
9. Project instructions designate that project's authorities; `CONVENTION.md` governs
   `.agents/` structure and maintenance. When the two disagree, the project's
   instructions win on authority designation and `CONVENTION.md` wins on `.agents/`
   itself.
10. Placement, not only precedence: put a rule in the narrowest shared source that
    everyone who must honor it already reads.
11. Audience gate for the stateless half: commit only what the committed doc's actual
    audience must honor — the same test as the rule above, applied to how much of a
    plan's content to commit, not just where one rule goes. A solo maintainer is often
    that whole audience, so the full stateless plan can be committed and designated
    authoritative (personal-project case). A broader audience — a team, or consumers who
    never need execution detail — usually gets only the decisions and contracts; work
    breakdown stays stateless but moves to a narrower shared source (a team doc, the
    issue tracker) instead of the audience-facing one, with embedded decisions still
    canonized individually as they're made.

Examples of shared sources: specs, schemas, ADRs, docs, issue trackers, code/tests, and
project instructions. None is required universally, and no rule here assumes a `spec/`
directory or any other fixed project layout.

**Canonize** a decision or its rationale when future contributors must honor or
rediscover it: move it out of `.agents/` into a durable home that binds them. Future need
decides what gets canonized — not every planning decision becomes project documentation.
The destination is named each time and is usually a shared source above, but not always: a
procedure in `agent-notes.md` is canonized as a harness skill once it is operational enough
to reuse. Same boundary, same test, different home.

A substantial plan is two documents fused: the stateless spec of the work (decisions,
work breakdown, acceptance criteria) and the stateful state of the work (done, next,
discovered). Split them on landing the same way — content to the project's designated
shared source, naming one first if none exists yet for plans; lifecycle to
`.agents/plans/` or the tracker.

## Parent instruction block

Every committed parent instruction file that points at `.agents/` uses this canonical
block. The source template is `templates/agents-block.md`. A material wording change
updates the template and tests in the same commit.

```markdown
> [!NOTE]
>
> **Agent working memory:** Read [`.agents/README.md`](.agents/README.md) before
> non-trivial work — coding or not — and keep it current as you go. It holds private
> working state; it does not replace the project's designated shared sources of truth.
```

The empty `>` line keeps Prettier 2 from joining the first lines.

This text is strict-verbatim; project-specific policy lives outside this block. `attach` keys
off the text itself: a note matching the template exactly is left alone, any recognized note
that differs is replaced in place with the current text, and prose with no recognizable note
at all is treated as missing. A note is recognized by its opener and its link to
`.agents/README.md`, not by a version tag — it carries none; see `## Version ledger` for
where its version lives instead. Limits: a block other than the first `[!NOTE]` also needs
the managed lead, fenced examples are normally skipped, and one note per file is handled
(`spec/cli.md` → `attach`).

## Files

Every `.agents/` directory contains:

- `README.md` — routing guide, the version ledger, and the Persistence block. It is the
  entry point and marrow's own bookkeeping, not an artifact: the types below do not
  classify it, and `detach` strips its ledger and block.
- `current-state.md` — shortest resumption context: what landed, where it lives, next
  step.

### The six types

The convention admits six artifact types. A file's type is its home, never its content:
marrow recognizes a type only by where the file sits, and a reader gets the same answer
the same way.

| type       | home                                    | shape       | holds                                          |
| ---------- | --------------------------------------- | ----------- | ---------------------------------------------- |
| `state`    | `current-state.md`, `deferred-items.md` | named files | where the work is now                          |
| `guidance` | `agent-notes.md`                        | named file  | how to work in this repo                       |
| `plan`     | `plans/<slug>.md`                       | directory   | the stateful half of substantial active work   |
| `thread`   | `threads/<id>.md`                       | directory   | one unit of tracked work and its lifecycle     |
| `research` | `research/<slug>.md`                    | directory   | evidence generated to answer an open question  |
| `analysis` | `analysis/<slug>.md`                    | directory   | judgment reached over evidence already in hand |

The two shapes behave differently, and the difference is what keeps this vocabulary from
prescribing anything. `state` and `guidance` are named files: one file, one job, and only
`current-state.md` is required. `plan`, `thread`, `research`, and `analysis` are
directories holding many. A directory a project has never needed is **absent, not missing** — a project that
has done no research is not out of compliance, and `doctor` never fails a project for a
type it does not have.

- `deferred-items.md` — accepted limitations and deliberately deferred work, each with
  the reason. Remove items once done, canonized upstream, or dropped.
- `agent-notes.md` — private agent-facing guidance that is not code, spec, or build
  discipline.
- `plans/<slug>.md` — a plan's stateful half only: status, next step, dependencies,
  discovered work. Link to the stateless half (decisions, work breakdown, acceptance
  criteria) in its designated shared source rather than duplicating it here. Use only for
  substantial active work. A plan waiting on the user also carries the blocked-on-you line
  below. Delete or collapse it when the work lands and any rationale future contributors
  need has been canonized. The filename carries the subject, not the type — the directory
  already says `plan`, so a `-plan` suffix only stutters. Files that already carry one are
  fine and need no rename.

### What each file is for

Each entry gives the purpose, the uses it supports, and how it is read and written.

- `README.md` — tells a reader where to start and where to look for a particular need.
  Orients a new agent, names the current resumption record, and routes to an active
  workstream, evidence, guidance, or project authority. Short pointers, each with the
  reason to follow it. Read first. Work status stays with its owner; the README does not
  copy a queue or an implementation ledger. New seeds are titled
  `<project> — working memory`; existing titles are kept.
- `current-state.md` — gives a new session enough context to continue correctly. Supports
  resuming after an interruption, finding recently landed work, and seeing a blocking
  decision, outstanding verification, current limits, and the next action. Holds the
  required `As of` stamp, short current facts, relevant commits, and links to whoever owns
  the detail. Read at startup and check against actual repository state. Distinguish
  implemented, committed, pushed, deployed, and verified. An unrun check is recorded as
  unrun. It is not a project manual.
- `deferred-items.md` — separates forgotten work from deliberate deferral. Supports
  knowing when a limitation matters and reconsidering an option when its stated trigger
  occurs. Each item has the current reason, the impact, a revisit condition where one
  exists, and a pointer to supporting context. Do not invent a deadline or a trigger. Read
  when prioritizing related work or meeting the same limitation. Work a thread or tracker
  already owns is not tracked a second time here.
- `agent-notes.md` — private agent-facing preferences and procedures that apply across
  tasks, inside the project's shared rules. Supports applying a maintainer's collaboration
  preferences, avoiding a known operational trap, and following a recurring local
  procedure. Actionable guidance with enough context to apply it, linking to shared rules
  instead of copying them. Read when orienting and before the operation it governs. Task
  status and one-off execution logs go elsewhere.
- `plans/<slug>.md` — coordinates substantial unfinished work: status, next step,
  dependencies, discovered work, and decisions still needed from the user. Supports
  resuming a multi-session effort, coordinating prerequisites, and holding an unscheduled
  or blocked proposal without treating it as approved implementation. Holds pointers to
  the authority for the work, current progress, remaining work, and the blocked-on-you
  line when it applies. Link to the stateless design, work breakdown, and acceptance
  criteria in their designated source. Mark an option no one has accepted as a proposal.
  When the project uses threads, the thread owns lifecycle, priority, blockers, next
  action, and resolution; a companion plan links to it and does not repeat those fields.
- `threads/<id>.md` — owns one coherent outcome: its next action, relationships, and
  resolution. See Threads.
- `research/<slug>.md` — records how an investigation generated evidence and what it
  found. Supports running a spike, survey, pilot, or experiment; comparing candidates;
  recording failed or inconclusive attempts; and showing why a promising approach should
  not be repeated under the same conditions. Holds the question, method, source and input
  versions, relevant code and configuration, findings, limits, and links to evidence.
  Observed results are kept apart from interpretation. An investigation can end with no
  recommendation. It is read when the question, its inputs, or a dependent decision comes
  up again. A finding becomes a shared requirement only through an accepted decision.
- `analysis/<slug>.md` — explains an assessment, recommendation, or reconciliation and
  its basis. Supports auditing a codebase, reviewing options, explaining a rejected
  approach, reconciling contradictory evidence, assessing readiness, and keeping a dated
  review that still serves an identified audience. Holds the question and scope, evidence
  links, the snapshot date and versions, reasoning, conclusion, uncertainty, and
  implications. A recommendation is not an accepted decision, and the record says which it
  is. Read when making or revisiting that decision, not at every session start.

### Threads

A thread is one coherent outcome with its immediate context, next action, lifecycle,
and resolution. Threads are optional and opt-in per project (see Transition below). A
parent thread coordinates a larger outcome; its children are independently selectable
work. A checklist small enough to stay inside one thread stays in its body. There is no
separate initiative type.

**Ownership.** A thread is the single owner of its work's lifecycle. Other documents link
to it and do not copy its status, priority, or next action. A parent's progress and any
queue are derived by `marrow thread`, never kept in prose tables. Edit the body to the
current understanding and leave history to git. Extract a `research/` or `analysis/`
record only when the material is useful independently of the thread. A closed thread
can record an accepted limitation. A constraint future contributors must honor still
needs canonizing in a shared source (rule 4 above). Closing a thread does not replace a
spec or an ADR.

**File.** `threads/<id>.md`. A thread is displayed as `<project>#<id>`. Relationships stay
inside one project. The full id is the thread's identity and is unique in the project. The
five-character prefix at its start is a shortcut: it normally names one thread, but two
threads can share one. The phrase after it can be changed with `marrow thread rename`, which
renames the file and the record's `id` and rewrites the references to it. Editing the title
does not change the id. Close a thread rather than deleting it.

An id is `<LL><N><RR>-<phrase>`, for example `kt237-fleet-compaction`:

- `LL` and `N` give the creation day (the author's local day) as a day count within a
  ten-year cycle. Cycles start on January 1 of 2001, 2011, 2021, 2031, and so on; day 0
  is the first day of the cycle. `LL` is the count divided by 10, written as two letters
  of the 22 Crockford letters (`a b c d e f g h j k m n p q r s t v w x y z`, index 0 to
  21, first letter times 22 plus second). `N` is the count modulo 10. There are 4,840 day
  codes and a cycle has at most 3,653 days. 2026-11-13 is day 2,142 of the cycle that
  began 2021-01-01, which is `kt2`. 2030-12-31 is `tq1`; 2031-01-01 is `aa0` again.
- `RR` is two random digits, `00` to `99`. A new id uses a pair that no existing thread
  with the same day code has, whatever its year, so the prefix normally names one thread.
  When all 100 pairs are used, pairs are reused and only the full id must be unused. Two
  machines creating threads on the same day can also pick the same pair; the merge is clean
  and both threads keep their ids.
- The phrase is the first four words of the title, at most 32 characters: lowercase ASCII
  letters and digits joined by hyphens, with accents removed, a possessive `'s` dropped,
  and the words `a an the of to for in on and or with as` skipped. It is chosen at creation
  and may no longer match the title. `marrow thread create --slug <words>` sets the phrase
  directly: one to four lowercase words joined by hyphens, at most 32 characters, used as
  written.
- A title with no usable words (for example one made only of the skipped words) needs
  `--slug`; `create` refuses it otherwise.

Ids sort in creation-day order within a cycle only. A day code repeats every ten years, so
the day code alone does not identify a day; `created_at` does. Within one day ids sort by
`RR`, so `created_at` decides the order of threads created the same day. Ids are at most 48
characters. Nothing checks an id's date against `created_at`.

A stored reference (`parent`, `blocked_by`, `resolution.duplicate_of`) is a full id.
`marrow thread rename` rewrites the references it finds. A reference that still spells an old
phrase resolves through its prefix while only one thread has that prefix, and marrow tells
the user. `marrow thread tidy` rewrites those references, and `marrow doctor` reports them.
If the prefix is shared, the reference does not resolve and the project is invalid until it
is corrected. A ref typed to `marrow thread` may be a prefix; if it matches several threads
the command exits `1` and lists them. In prose, write the prefix or the full id.

The file begins at byte zero with one fenced JSON metadata block, then a blank line, then
the Markdown body (a new record uses exactly this separator):

````markdown
```json
{
  "schema": 1,
  "id": "kt237-short-statement",
  "title": "Short statement of the outcome",
  "status": "open",
  "priority": 2,
  "parent": null,
  "blocked_by": [],
  "user_blocker": null,
  "resolution": null,
  "verification": null,
  "created_at": "2026-11-09T21:00:00-08:00"
}
```

Body: context, reasoning, next action.
````

The block is JSON with two-space indentation and the key order shown. The opening line is
the three-backtick `json` fence and the first following line made of exactly three
backticks closes it. marrow rewrites the block in this form. Unknown keys are preserved on rewrite and written after
the known keys in lexicographic order. marrow changes only the metadata block. Everything
after the closing fence stays as the file has it on every rewrite: the newline after the
fence, the separator (a blank line, none, or several), the body, and its trailing newlines.
A record that ends at the fence stays that way. marrow does not reject or normalize that
spacing. When the block is already in canonical form and no field or reference changes, a
rewrite leaves the whole file byte for byte as it was.

Records written before 2026-11-13 may carry an `aliases` key. marrow
no longer reads it and preserves it like any unknown key. A record is invalid when the block is missing or
malformed, has duplicate keys, has a `schema` other than `1`, has a field of the wrong
type, or has an `id` that differs from its file name.

| Field          | Type and rule                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| `schema`       | integer `1`                                                                                                        |
| `id`           | the file name without `.md`, in the form `<LL><N><RR>-<phrase>` described under File                              |
| `title`        | required one-line string, at most 200 characters                                                                   |
| `status`       | `open`, `active`, `deferred`, or `closed`; default `open`                                                          |
| `priority`     | integer 0 to 4, lower first; default `2`                                                                           |
| `parent`       | thread `id` or `null`; at most one parent                                                                          |
| `blocked_by`   | array of thread `id`s, unique, sorted; a blocker releases when it is `closed` in any way                           |
| `user_blocker` | one-line string, at most 500 characters, or `null`; the request the user must act on, never proof it was approved   |
| `resolution`   | `null`, or when `status` is `closed` an object `{kind, reason, duplicate_of?}`                                     |
| `verification` | `null`, or when `status` is `closed` an object with optional `command`, `result`, `commit`, `dirty`                |
| `created_at`   | `YYYY-MM-DDTHH:MM:SS` plus `Z` or a `±HH:MM` offset, immutable. New records carry the writer's local offset, so the date is the author's own day. There is no `updated_at`; git records when a record changed |

Structured fields change through `marrow thread` so its checks run. The body can be edited
directly. A checklist in the body is prose: it never changes lifecycle or counts as a gate.

**Lifecycle.** `open`, `active`, and `deferred` move freely among each other, with one
rule: a thread enters `active` only with no unfinished blocker and no `user_blocker`.
A blocker added later does not change an `active` thread's status. A thread is *blocked*
when it has an unfinished (not `closed`) blocker or a `user_blocker`. Blocked is derived
and never stored. A thread is *ready* when it is `open`, not blocked, and has no
unfinished (not `closed`) child: a parent waits on its children. `deferred` threads are
never ready until explicitly returned to `open`.

`closed` is entered only by `marrow thread close`, with a `resolution.kind` of
`completed`, `declined`, `duplicate`, `limitation`, or `cancelled`, and a non-empty
`reason`. A `duplicate` also names `duplicate_of`, an existing different thread. Reopening
moves `closed` to `open` and clears `resolution` and `verification`. The cleared values
remain in git.

`verification` is supplied evidence, never a finding. `command` and `result` are
strings the closer reports, `commit` is a commit SHA that must exist in the parent
repository, and `dirty: true` means the checked source state is unspecified. marrow does
not run commands, capture a tree, or judge whether the evidence is adequate.

**Graph rules.** `parent` and `blocked_by` entries must resolve to a different thread in
the same project. marrow rejects a cycle in `parent`, a cycle in `blocked_by`, and a
cycle in the *wait graph*, in which each unfinished parent waits on its unfinished
children and each unfinished thread waits on its unfinished blockers. The wait graph
catches a child that is blocked on its own parent. A parent cannot close while any child is not `closed`.
Resolve or reparent the children first. The same invariant refuses reopening a child, or
adding or moving a child, under a closed parent; reopen the parent first. Closing never cascades, and closed children alone
do not show the parent succeeded; the parent's `resolution.reason` records that
assessment. A `duplicate_of` chain must not be cyclic. These checks are structural. They
are not scheduling.

**Transition.** Adopting threads is per project and explicit. Existing `plans/` and
`deferred-items.md` content stays valid and is not migrated by `refresh`, `doctor`, or any
other command. An agent moves a plan's stateful half or an actionable deferred entry into
a thread when it touches that work, and removes the duplicated lifecycle from the old
document in the same step.

### Research and analysis

Research produces evidence; analysis produces judgment. A pilot, spike, survey, or
experiment is research: the answer is not in hand, so data gets generated. An audit,
review, assessment, or reconciliation is analysis: the material already exists and a
verdict is reached over it.

The two form a loop, not a sequence. Analysis finds the evidence missing, research
generates it, analysis judges what came back — and that may cycle several times or never
start at all. Only the exits are one-way: into a `plan` when judgment is settled enough to
commit to action, into `state` as the record of what happened, and out of `.agents/`
entirely when something must bind future contributors, which is canonizing.

Research is the only type that owns a workspace, and that follows from the definition:
generating evidence needs apparatus, reaching judgment needs prose. A research record may
own one — `research/<slug>.md` alongside a `research/<slug>/` directory holding the
scripts, fixtures, and outputs that record depends on. The workspace is an attachment to
that artifact, not an artifact itself: nothing here defines types for what goes inside it,
and no rule below applies to its contents. Keep it beside the record that explains it,
delete it with that record, and remember that `marrow sync` commits and pushes every file in
`.agents/` that Git does not ignore — a workspace that has become large or purely
generated is a candidate for the project's own repo, ignored scratch space, or deletion.
`sync` refuses a project with unmerged files, or with a Markdown file that has all three
conflict marker lines at line starts. Indent a quoted example of them.
For this reason `marrow status` reports memory (tracked plus addable files) over 5 MiB as
heavy, and reports large ignored files separately.

### Moving between types

Material that changes kind is **recast** — rewritten into the new type's shape, not moved.
A research finding becomes a plan by being written as one.

A file already of its type but in the wrong place is **refiled** — moved, content
untouched. `doctor`'s `move them into plans/` names a refile.

Neither is canonizing. Canonizing leaves `.agents/`; recasting and refiling stay inside it.
`attach` and `adopt` are marrow's own operations rather than movements of material:
`attach` brings a project's `.agents/` under the vault, and `adopt` is the path `attach`
takes when one is already there. A team choosing to use marrow is "adopting marrow" in
ordinary English, unrelated to either.

### `.agents/` holds no spec

Do not create `.agents/spec/`. If the content is a spec it belongs in the project's spec,
committed — see rule 11 for the personal-project case, where a solo maintainer is the whole
audience and the stateless whole can be committed and designated authoritative. If it is
not a spec it belongs in one of the six types above. A directory named for a destination
it has not reached makes stalled canonizing look like conformance, and its contents drift:
they read as authoritative while being neither committed nor current.

### Admitting a seventh type

The six above are the set. `thread` is the sixth, admitted on 2026-11-09 by the
maintainer's decision on the evidence in a conversion trial of two projects' issue
exports, with criterion 4 below treated as met by that trial and not by independent
projects. A seventh is admitted only when all of these hold:

1. **Distinct lifecycle** — a different trigger to create it, to delete it, and to go
   stale. Same triggers as an existing type means it is a variant of that type and lives
   in that home.
2. **Not grouped by origin** — a tool, an agent, or an author is not a type. Every tool
   taken up wants a directory of its own and each request is individually reasonable;
   that is how six types become fifteen.
3. **Not already routed** — if a rule here already says where the material goes, follow
   the rule.
4. **Seen independently in several projects** — grounds to hear the question, never
   grounds to answer it yes.

Default is no. Two worked examples, both declined. A directory holding one tool's issue
export beside a dated log of that tool's trial fails (1) — two lifecycles in one directory
— and (2). A `spec/` directory fails (3) against the rule above.

Do not use harness-provided per-user memory for project memory except as a pointer to
`.agents/`.

## Blocked-on-you line

A plan whose next action belongs to the user, not to an agent, carries one line directly
under its title:

```
Blocked on you: <what is needed, one line> (YYYY-MM-DD)
```

`Blocked on you:` is strict-verbatim so the line stays greppable across projects. The rest
is free text and may wrap, but keep the essential ask on the first physical line, since that
is what a grep prints. The date is when the line was written. It is a separate line from any
`Status:` the plan already keeps — a plan can be in progress and blocked at once, and
overwriting a substantive status to record a blocker loses state. This convention does not
standardize `Status:` itself.

Use the line only when the next action is the user's: it needs credentials or authority
they alone hold, needs physical or judgment verification, or waits on their review. A plan
that merely runs attended does not qualify — being present while an agent works is an
execution mode, not a handoff. Neither does work that is paused, unstarted, or blocked on
something other than the user.

Say what is actually needed. A line the user cannot act on without reconstructing context
is not finished. If the ask is self-contained, the line is enough; if it is not, the line
names the phase or section holding the steps, and that phase is written for the person who
has to run them: what to do, what to expect, what to report back. Delete the line when the
work resumes, leaving any `Status:` line alone. While it stands, `current-state.md`'s next step
names the plan.

## Maintenance

- Update on events, not at session end. When work lands, a decision is made, a plan
  changes status, or a measurement, benchmark, or report is produced, update
  `current-state.md` (and the affected plan) in the same working
  step, then sync: `marrow sync <project> -m "<one-line summary>"`. The task is not done
  until memory agrees with reality. Sessions end without warning — never defer memory
  updates to a wrap-up pass. Producing a measurement includes reading it: record what it
  changed before moving on, since a measurement nobody read is not evidence, and a plan
  written before the numbers arrived is stale the moment they do.
- Stamp freshness. `current-state.md` opens with its title, then
  `As of YYYY-MM-DD (@<short-sha> + <parent commit subject>)`, refreshed with every
  content update. Use `@no-HEAD` only when the parent has no commit to name.
- Anchor regenerable evidence. A plan or research record that treats raw output (a
  rerun, a report file, a sweep) as disposable because it is cheap to regenerate must
  still name what it depended on — commit/tree-state, config, or data/fixture version —
  next to the summarized result. Without that anchor, "just rerun it" stops being a
  checkable claim once the code has moved on.
- Repair on read. At session start, check the stamp against `git log` (parent repo and
  `.agents/`) before trusting `current-state.md`; if reality has moved past it, reconcile
  before building on it. A clean branch can still be stale, and `current-state.md`,
  active plans, and `deferred-items.md` must agree with the latest user decision.
- Apply conventions on touch, not on sight. A `.agents/` directory that predates a rule
  is not out of compliance. When you edit a file the rule governs, bring that file into
  line in the same step — you have already done the reasoning the rule needs. Do not
  sweep a directory to conform it: retrofitting a judgment-bearing rule across files you
  have not reasoned about invents state. Mechanical conformance — canonical blocks,
  required files, stamp format — is `attach`'s and `doctor`'s job, not a reading agent's. A
  deliberate migration is a plan, run attended.
- Edit in place. Git history replaces inline correction ledgers.
- Collapse progress logs when work lands. Keep final state, not round-by-round history.
  Discard pure execution history; git retains it. Move dated evidence that remains useful
  to an `analysis/` record and link that record from `current-state.md` when it still
  matters to resumption.
- Do not leave `.agents/` as the sole copy of a rule future contributors must honor —
  canonize it in the appropriate shared source first.

## Version ledger

`.agents/README.md` opens with a YAML frontmatter block — its literal first bytes,
ahead of the `#` title — recording the version of each marrow-authored template block
present in the file:

```markdown
---
marrow-versions:
  persistence-block: 8
  agents-note: 4
---
```

This ledger holds marrow's own template versions only — never project-specific
metadata. Neither the agents-note nor the persistence block carries an inline version
tag (see `## Parent instruction block` and `## Persistence block`); this ledger is
where each one's version lives instead, updated in the same step `attach`/`refresh`
replaces the block. The recorded version only labels a repair (`v<old> -> v<new>`,
printed by `doctor`/`refresh`) — it does not decide whether one happens, since
recognition is by content match. A template wording fix therefore reaches every
attached project on its next `attach`/`refresh` without a version bump; bump the
version only when meaning changes. `detach`'s default mode removes the whole ledger,
along with the frontmatter delimiters if nothing else remains in them, since a detached
project's retained files should carry no marrow bookkeeping at all.

## Persistence block

Every `.agents/README.md` includes this block, substituting the project name. When
`threads/` contains a file named for a thread record, the block ends its list with
“Find the next ready thread with `marrow thread list --ready`.” marrow recognizes the
block by its heading and the identifying sentence beneath it.

```markdown
## Marrow

This directory is a git worktree of the private marrow vault (branch: `<project>`).
It has its own complete git history, kept separate from the parent repo's: the
parent's `.gitignore` excludes this directory from the parent's history, not from git
itself. Convention: `marrow convention`.

- Updating this directory is part of finishing work, not a wrap-up chore: when work
  lands, a decision is made, or a plan changes status, update `current-state.md` in the
  same step, then `marrow sync <project> -m "<one-line summary of what changed>"`.
- Canonize decisions and rationale that future contributors must honor: move them out
  of here into the appropriate shared source. Collapse or discard task-local planning
  context when it is no longer useful.
- On session start, check `current-state.md`'s `As of` stamp against `git log`;
  reconcile before building on stale state.
- Edit files in place; git history replaces inline correction narrative.
- `marrow status` shows memory needing attention; `marrow doctor` verifies
  marrow's setup and safety.
```

Its own version — a template-boilerplate detail, not something a reader of the file
needs — lives only in the version ledger above, not inline in the block.
