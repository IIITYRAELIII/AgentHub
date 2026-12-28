# SYS-002 — Workspace cards and permanent archive

## Local file links

The existing authenticated local-file APIs resolve links independently of the
Workspace/project folder roots, including when no roots are configured. Location
does not require a folder allowlist, per-file grant or confirmation. Local browser
download/copy and local/trusted-device runtime reveal retain their current
authentication modes. Trusted-device downloads retain their existing one-time
File Bridge tickets. Direct Workspace file download remains local-browser only.
Android WebView requests the same one-time ticket using its HttpOnly device
session, fetches the bytes from the same origin, and passes them to the
existing Android document picker within its 20 MiB save limit. The native
save port selects the destination flow; it grants no server authority.
Content transfer retains its existing real-file and size checks. Reveal
resolves the existing path, opens a directory or selects a file, and reports a
missing path. It reads no file contents and accepts empty and oversized files.
The VS Code bridge uses the same folder and file behavior for local links.
Path syntax and authentication are preserved. Workspace roots may still
resolve relative link text; they are not an access boundary for these actions.
Creating a public external share is a separate action with its existing owner
and publication policy. See [ADR-HUB-689](../decisions/ADR-HUB-689-reveal-local-path.md).
See [ADR-HUB-447](../decisions/ADR-HUB-447-local-file-location.md).

Chat previews for image files share the existing GET path resolver.
The image response is available to protected local browsers, verified local
VS Code webviews and server-verified trusted-device sessions. Hub checks the
session on each request. Domain and forwarding headers convey no proof.
Image responses are non-cacheable and restricted to same-origin embedding.
Direct navigation retains attachment disposition and CSP sandbox, including
for SVG. See [ADR-HUB-604](../decisions/ADR-HUB-604-trusted-device-image-preview.md).

Chat document previews use the same session and path resolution as image
previews. An explicit document preview mode accepts supported document formats
and classifies bounded files outside that set by content. For a recognized
plain-text file it returns the same bytes it classified. Successful previews
use non-cacheable sandboxed attachment responses as octet-stream. Direct
Workspace file downloads and tickets keep their original authorization.
See [ADR-HUB-641](../decisions/ADR-HUB-641-chat-links-and-document-preview.md)
and [ADR-HUB-730](../decisions/ADR-HUB-730-text-file-preview.md).

## Runtime command transport

Local runtime command files belong to the installation's runtime data and are
independent of a Stream's cwd or registered Git checkout. The original command
ID, authorization and durable receipt remain authoritative across the upgrade.
The preceding server's configured spool remains an input only for its former
owner's pending work and already launched clients. See
[ADR-HUB-537](../decisions/ADR-HUB-537-runtime-command-spool.md).

## Archive and deletion

The Dashboard closes a Task card independently of its delivery workflow.
The card moves to the closed archive and retains its workflow status, Git
references, requirements, checklist, attachments, and activity history.
Ordinary Dashboard Close removes the Task's managed branches and working
directories. Explicit archive with artifact retention keeps them. The Tasks
archive displays cards under their retained workflow status. A user can reassign
an archived card without reopening it.
The exact retained Codex Thread and its history remain selectable after Close.
A retained binding keeps its original path and identity even when that checkout
has been removed. Selection does not create, resume or replace a Thread.
See [ADR-HUB-723](../decisions/ADR-HUB-723-codex-cwd-after-close.md).
After explicit Delete, the terminal Delete outcome can prove ownership of the
absent checkout for a retained Codex Thread in the recorded Stream and
Workspace. A continued Delete can use its original confirmed cleanup plan.
A Delete of an archived card with no checkout left to clean can use the
same checkout's confirmed Close outcome between the Thread binding and Delete.
Opening the history leaves deferred input pending. An explicit retry uses the
original deferred command and Thread under the normal admission rules.
See [ADR-HUB-745](../decisions/ADR-HUB-745-codex-cwd-after-delete.md).
When cleanup leaves paths or branches, the confirmation asks
"Всё равно закрыть?" and lists the remaining items. A second confirmation is
required if unexpected leftovers first appear after cleanup, and the user can
cancel without closing the card. The agent instruction is emitted only through
the MCP result adapter. The user interface never displays it.

Native release membership references preserve the unique checklist decomposition
owner and archived Task rows (ADR-HUB-415). Their nullable checklist columns are
migrated by the existing schema owner without rebuilding Tasks or relinking history.
A referenced Task cannot be physically deleted or individually split from its
reference's Workspace. Existing atomic whole-Workspace reassignment/merge remains
valid when both endpoints move together. Deferred composite foreign keys with
update cascades check the complete transaction; they also fence older writers.
An archived release reference cannot be edited or unlinked by normal metadata
operations. These references do not project a second `checklistParent`.

Explicit Task reassignment changes the Stream in the Task transaction. The
previous Stream's active turn and queue do not block assignment. The old
provider binding retains its history and loses authority to supersede the
current Task result. Only a safely available previous executor allows the
existing automatic launch. Otherwise launch is a separate explicit action.
See [ADR-HUB-564](../decisions/ADR-HUB-564-manual-task-card-controls.md).

Catalog mutations composed inside one synchronous catalog transaction retain
that outer SQLite owner. Nested operations use savepoints: an inner refusal
rolls back its own writes, and an outer refusal rolls back all nested writes.
Workspace layout migration therefore retains one atomic backed-up application,
including Thread rebinding and its migration marker. No second queue, connection
or migration authority is introduced.

- Archiving a user Workspace is reversible and has no deadline. Startup clears
  every legacy `purge_after_ms` value before archive data is projected, and no
  elapsed-time cleanup remains.
- System Workspaces cannot be archived or permanently deleted.
- The archive dialog opens from the last row of the Workspace list, even
  when the archive or the filtered list is empty. The mobile drawer uses
  the same row.
- Permanent deletion is available only from the archive UI and requires the
  complete current Workspace name with exact case.
- The catalog reads the current row after `BEGIN IMMEDIATE`, validates its name,
  user kind and archived state, and repeats the current name and update revision
  in the delete compare-and-swap. Rename or restore before the transaction makes
  stale confirmation fail closed.
- The production run coordinator owns a bounded in-memory marker from entry into
  direct, deferred, or durable client-input admission through persistence,
  preflight and launch. A scheduled durable item revalidates that its Stream
  still exists immediately before run registration, so a delete that wins the
  scheduler gap prevents provider launch. The marker and active-run registry are checked immediately before the
  synchronous catalog transaction. The JavaScript event loop cannot admit a new
  local run between that final check and commit. Agent Hub's single-instance
  owner remains the authority for local run admission; this feature introduces
  no parallel lease, receipt or recovery engine.
- Workspace deletion and Dashboard Task assignment share one SQLite writer
  boundary. A Task committed first blocks deletion. A deletion committed first
  leaves a durable Workspace fence whose insert/update triggers reject later
  Task attachment. Failure rolls back both fence and deletion.
- Exact retry after deletion returns the same `{id, name, deleted: true}` result;
  a different confirmation name fails. A permanently deleted Workspace ID is
  not reusable.

## Workspace folder catalog

The existing Workspace catalog owns one-level declared folders, including empty
ones. Schema 16 assigns a stable ID and revision to each live folder while
membership remains in the original `settings.catalogFolder` field. Rename and
member/name changes invalidate the revision; deleted identities remain
tombstoned. A same-name replacement is a different destination.

Schema 17 adds a non-null optional comment, defaulting existing folders to ""
without changing their identity/revision. The existing folder command owner
updates name (the existing 80-character normalization) and comment (at most
1000 characters, matching Workspace) together under one identity/revision CAS
and the same transaction/receipt. Comment-only edits and clearing are supported;
comment changes advance the folder/catalog revision. Checked legacy rename
preserves the comment and its original receipt identity. There is no second
comment store, connection, transport route or mutation queue.

Schema 18 adds the folder's visible Workspace minimum, defaulting to 3 while
preserving existing identities and revisions. The catalog projects the value
alongside the folder metadata. The existing checked update saves a supplied
nonnegative safe integer under the same CAS, transaction and receipt. Checked
rename and updates by clients that omit the field preserve the stored value. A
changed minimum advances the folder and catalog revisions, including the
Workspace source revision for Desktop snapshots.
See [ADR-HUB-836](../decisions/ADR-HUB-836-folder-visible-workspace-minimum.md).

The catalog snapshot carries the shared folder placements as an ordered array of
folder IDs and nonnegative slots. A slot counts standalone Workspace rows, whose
relative order continues to follow activity. Slot ties use array order. The
existing folder command commits a reorder and its receipt together against the
expected catalog revision. Stale commands require a fresh drop. Old databases
have an empty placement list until the first explicit reorder. Browser-local
positions from previous installations are ignored, including when the server
order is empty. See [ADR-HUB-740](../decisions/ADR-HUB-740-server-folder-order.md).

Folder deletion requires an exact server preview of the folder identity,
revision and all member IDs/names, including archived Workspaces. Confirmation
removes only the folder and moves every member to the root, «Без папки».
Workspace/Stream/Thread/Task data, settings, files and history are preserved.
A stale preview rejects with a new preview and requires another explicit
confirmation. Unknown or recursive structure cannot authorize deletion.

Move and rename retain their existing command aliases but require request ID
and checked identity/revision inputs; name-only old clients fail closed and
must reload. Moves also bind the source folder ID. No generic settings update
may overwrite membership; the dedicated checked move owns it. Workspace
creation into a selected folder checks the exact captured destination.

The same existing SQLite transaction/savepoint and asynchronous mutation owner
commit each folder effect with its exact terminal domain receipt. Duplicate
request/argument bindings read that result; a changed binding refuses.
Unexpected transaction/persistence failure rolls back the whole transaction
and cannot be presented as a known rejection by the client. A lost reply stays
UNKNOWN until an addressed read of the original request confirms a terminal
receipt. Absence of that receipt or a matching snapshot grants no replay or
success authority.

Migration seeds identities once from all retained membership rows. Existing
browser-local declared names have one explicit import boundary: the client
submits its bounded legacy list once, then clears it only on confirmed success.
Retired names cannot be resurrected by stale legacy imports. Explicit later
creation may reuse a name with a fresh identity. The legacy import adapter can
be removed when supported installed clients no longer retain those local lists;
it is never a parallel catalog after the canonical snapshot is present.

See [ADR-HUB-121](../decisions/ADR-HUB-121-workspace-folder-catalog.md).

## Hub instruction management

The Workspace catalog owns Folder, Workspace and Stream rule associations.
Folder rule identity follows the canonical folder ID through rename; moves
change inheritance on the next resolve, and folder deletion removes only its
own context data. The existing Workspace and Stream revision history and rule
commands remain valid. Context Management edits those same records with an
expected revision. Shared rules retain their identities across edits, and
association changes affect one exact rule and scope.

The four predefined policies, Spec-Driven Development and three link-only instructions
have stable identities and precede authored rules
in the library. Spec-Driven Development appears immediately below the release
workflow in rule lists. It uses ordinary shared-rule links and remains off
until explicitly connected. See
[ADR-HUB-805-SDD](../decisions/ADR-HUB-805-spec-driven-development.md).
Their names and text can be edited or restored. Catalog startup refreshes
changed defaults in place unless a manual name, text or scope edit protects the
rule. Pre-flag entries start unmodified. Restore resumes updates. Association
changes leave that choice intact. See
[ADR-HUB-805-refresh](../decisions/ADR-HUB-805-rule-refresh.md). Scope
restrictions apply to direct connections. Narrowing the scope and detaching
incompatible direct connections require confirmation of the exact connection
set and commit in one transaction. Existing inherited connections stay active.
Folder and Workspace release workflow and auto-review propagate downward.
An inherited switch is read-only at lower levels. See
[ADR-HUB-743](../decisions/ADR-HUB-743-context-management.md).

Every saved library entry has a stable editor link. Explicit MCP reads by link
resolve its latest saved text and revision. Link-only rules are absent from
connection choices, preview and dispatch unless their text was separately
authored there. The 32 KiB UTF-8 limit applies to assignable rules. Saving
a link-only rule skips that limit. Switching it to an assignable scope checks
the submitted text before changing the saved rule or its connections.
A link in another rule stays literal. The connected repository
owner can collect changes to all eight predefined entries in one Dashboard
Task without publishing them. Context links to the active card by ID. Explicit
refresh replaces only its generated block. Close, Delete or Done ends the
binding. See [ADR-HUB-805](../decisions/ADR-HUB-805-rule-links.md) and
[ADR-HUB-805-card](../decisions/ADR-HUB-805-rule-change-card.md).
The release workflow links to Task Operations. Spec-Driven Development links
to Task Requirements and Task Specification. See
[ADR-HUB-805-operations](../decisions/ADR-HUB-805-task-operations.md).

The folder editor can submit its rule draft with the normal checked folder
update. The owner commits metadata, changed text, exact connection changes and
the original receipt in one catalog transaction. A stale text revision rolls
back the whole edit. Local and paired domain owners share this path.

Context has two pages. Editing groups the packaged Guide, Global instructions,
root AGENTS.md, the Folder → Workspace → Stream tree, and common rules.
The owner can toggle each Guide section. All are on by default. Toggle choices
are saved with Hub data and the packaged Guide remains read-only.
Preview selects a Workspace first, then a Stream in that Workspace.

The provider instruction resolver and the owner preview use the same assembly
for the enabled Guide sections, Global, Folder, Workspace, and Stream in that
order. Within a scope, generated
workflow policy comes first, then authored text and associated shared rules
in connection order. A shared rule connected at several levels is sent once
at the most specific level. Existing provider envelopes and per-turn context
remain owned by dispatch. The preview creates no MCP capability and makes no
provider request. The Global and root AGENTS.md editors retain their existing
permissions and persistence. See
[ADR-HUB-743](../decisions/ADR-HUB-743-context-management.md).

## Cards and menus

- The new Stream form owns its draft until explicit save. The catalog commits
  the Stream and its initial rules in one transaction using the creation identity.
  A retry of that identity can recover its committed result without creating
  another Stream. Thread creation remains on the existing first-send path.
  See [ADR-HUB-706](../decisions/ADR-HUB-706-provider-model-default.md).

- The Codex Stream model dropdown ends with the separate action
  **Обновить доступные модели** after all model values. It invokes the existing
  catalog refresh owner without changing or saving a model. Pending refresh
  disables that action; catalog failure preserves the saved model and permits
  an explicit retry, including when no selectable catalog is available.

- Workspace creation and editing show independent release workflow and
  auto-review switches. The Stream card shows effective release workflow as
  read-only and supports directly enabled auto-review when its scope allows it.
  The Workspace card sends only edited settings. The catalog merges those edits
  into the current direct settings in the write transaction, so inherited
  display values and changes from another window stay separate. Settings updates
  that omit a direct flag preserve it. Built-in instructions
  remain separate from authored Workspace rules.

- Workspace and Stream cards use native click and double-click events without a
  click-delay timer. Double-click is accepted only for the original connected
  node and stable identity; removed, replaced or reordered cards fail closed.
- A known Codex or Claude Stream menu contains Edit, Rotate and exactly one
  opposite-provider continuation command. Missing or unknown provider exposes
  no enabled continuation command.

## Server account cards

The Codex, Claude and OpenCode account cards open collapsed. Their summaries
show the provider, the current CLI version when known, and the current account
or saved API provider names. Version display is independent of permission to
update the CLI. Login, configuration and eligible CLI actions are available
when the card is expanded. An account snapshot preserves its expanded state
and keyboard focus on the summary.

Sign-in replies carry the initiating attempt and allowlisted account display.
The client updates account cards before opening the initiation URL and
preserves unrelated state without a second snapshot request. Protected
session and WebView proof takes precedence over device credentials on the
existing unforwarded local boundary. A paired session for the Hub owner
can administer server accounts over direct HTTPS. Codex uses a device code
when the initiating browser belongs to a paired device and keeps its
loopback callback for local sign-in. Claude uses its existing code submission.
GitHub uses regular authenticated Hub control (ADR-HUB-610). See ADR-HUB-683.

- Account cards display the provider's current account email or authentication
  method, separately from the state of a login attempt. Idle/succeeded attempt
  history never proves current authentication. Missing or failed account reads
  are unknown; only an explicit provider response establishes signed-out state.
- The existing login service owns this ephemeral display projection. Codex uses
  account/read without token refresh; Claude uses auth status --json in the same
  configured invocation as login. Reads are bounded, coalesced per provider and
  refreshed on snapshot access after 30 seconds, without blocking snapshots.
  Account-change notifications invalidate earlier reads before refreshing.
- Shared snapshots contain only allowlisted display state, email and method,
  never credentials, login URLs, device codes, account IDs or raw CLI output. This projection
  is not usage-attribution evidence and does not alter running turns or auth.

See ADR-0067.

## Provider Thread names

Exact Thread resolution reads its current durable Thread/Stream/Workspace binding
without loading their settings or counting every sibling Stream. An unnamed
Stream still displays an ordinal only when more than one live sibling exists;
archive, rename and rebinding changes are visible on the next point read.
Provider catalog projection does not admit historical pricing repair. The
existing startup coordinator owns that optional work after readiness.

- A new Hub-created Thread uses `Workspace - Stream N` (ASCII hyphen). An
  explicitly named Stream contributes its name; an unnamed Stream uses
  `Поток <Stream ordinal>`. N is the exact binding's durable `position`, not the
  Stream ordinal or a number parsed from a title. Whitespace is normalized and
  the 80-character bound preserves the numeric suffix.
  Workspace/Stream UUIDs, the first message and transport timestamps are not
  naming sources. Creating a Thread never renames its Workspace implicitly.
- The catalog allocates position, advances its high-water and persists the exact
  naming intent in one transaction before a provider name write. First allocation
  initializes high-water from max confirmed current positions (new Stream: 0).
  This explicit legacy baseline cannot recover unknown deleted/moved history.
  Replay of an exact binding consumes nothing. Rebind/split preserve source
  high-water and allocate target positions through the same catalog owner;
  gaps remain valid ordering keys. Moving an existing Thread is not creation
  and supersedes an unfinished intent without automatically renaming it.
  Naming revalidates that exact binding/intent after each asynchronous step and
  before another provider dispatch or title projection. Supersession cancels
  further effects with an explicit authority-changed error, not a pending retry.
  A provider write dispatched while authority was valid cannot be recalled;
  its late acknowledgement/readback does not authorize stale local projections
  or an automatic corrective rename. No SQLite transaction spans provider I/O.
- The existing naming service owns create, rotation and pending-name recovery
  on normal resume or before first input. Codex requires `thread/name/set` and
  exact metadata-only `thread/read` name/identity confirmation before completion.
  Lost replies retain the intent and read back that same Thread, never create
  another or increment N. An unconfirmed name blocks provider input and remains
  a visible naming error; independent settings/projection errors are preserved.
  Resume timeout or post-resume naming failure does not authorize replacement;
  definitive resume-not-found or wrong-project evidence retains legitimate
  startup recovery. No timer, table sweep or second recovery owner is added.
- Pinned/expected titles remain projections. Claude receives the same canonical
  Hub name with explicit `providerRename=unsupported`, not a false native-rename
  success, transient error or permanent pending retry. No provider DB/transcript
  writes are introduced. Legacy/discovered bindings without an intent and
  completed explicit custom titles are not automatically renamed. Bounded
  legacy correction requires an exact preview and explicit supported rename.
- Rotation transfers the compaction result and only the ordered suffix of the
  compacted turn after that exact compaction: turn items before it are already
  represented by the compaction and are never transferred again. The boundary
  is the single rollout `compacted` record whose replacement history carries the
  transferred compaction item. An empty suffix is valid; a missing or
  non-unique boundary refuses the transfer before a new Thread exists.
- Rotation proves readiness before any authoritative switch: create the new
  Thread, inject the bounded compaction transfer, then freshly read that exact
  Thread and require its status to be `idle`. These steps never start a model
  turn or request a generated measurement. Only that successful read permits
  catalog binding, selection and deferred-input retargeting. Failure keeps the
  source authoritative, attempts to delete the unbound target, and releases the
  maintenance reservation through its existing owner. A failed automatic
  rotation is not retried for the same compaction.
- The successful `rebirth` binding owns the target's managed title through normal
  Workspace/Stream naming. Existing explicit custom titles remain preserved;
  discovered foreign Threads are not renamed. Rotation's confirmed naming uses
  the same owner as creation; no measurement-specific repair or startup scan
  is added. Selection, client and deferred titles retain the canonical name.
- The post-compaction percentage is a preliminary provider estimate. It belongs
  to the same exact Thread, turn and current compaction, requires a finite
  observation timestamp at or after the compaction boundary, and is labelled
  `estimated`. The first valid estimate is retained; later normal user-turn
  usage cannot replace that historical value. Missing evidence stays unknown.
  Rotation neither generates nor invents a target after-transfer percentage.

## Quick replies and quote input

- In the main composer, Ctrl+Enter and Shift+Enter insert a newline at the
  caret or replace selected text. Ctrl+Enter does not submit or execute an open
  slash-menu command. Desktop Enter and the send button default to queue, waiting
  behind an active turn or launching normally when idle. Meta+Enter separately
  selects steer to the current Stream: current active turn, otherwise normal
  queue (ADR-0136). Mobile Enter remains a newline. IME composition
  does not submit or select a slash command.
- An explicit browser/WebView-local mapping may assign queue, steer or newline
  to bare desktop Enter, Ctrl-only Enter and Shift-only Enter. Absent settings
  preserve the defaults above. Saved mappings select their explicit actions;
  they do not change the default queue action of the send button, ordinary quote
  send or quick-send. Queue/steer reuse the existing submit actions,
  including existing steer fallback to queue or a new turn when unavailable;
  no exact run/turn protocol is introduced. Meta and unlisted chords stay legacy.
  Ctrl/Shift mappings precede slash selection; bare desktop Enter retains
  autocomplete priority. Repeated send keydown and IME confirmation never submit.
  Phone bare Enter is always newline. Its disabled settings display cannot
  overwrite the stored desktop preference. Saving is one atomic localStorage
  write in this browser or WebView, with no account sync or user-isolation claim.
  See [ADR-0109](../decisions/ADR-0109-personal-composer-shortcuts.md).
- Quick replies persist as ordered `{title, text}` entries. Legacy strings
  migrate to identical title/text values.
- Click inserts reply text at the active quote-comment caret, falling back to
  the composer. Ctrl+click sends only reply text and does not mutate the current
  composition. Quick-send defaults to queue through the same composer owner.
- In quote comments, Enter queues once, Shift+Enter and Ctrl+Enter insert a
  newline at the caret, and Meta+Enter preserves the main composer steer action.
  IME composition, repeated keydown and a pending send cannot duplicate it.

See [ADR-0021](../decisions/ADR-0021-permanent-workspace-archive.md).

## Squash-absorbed Task cards

Exact squash absorption never deletes either Task card or its audit history.
The survivor remains in Test with a new release identity; the source returns to
work and carries the immutable transfer outcome linking it to the survivor.
Both row updates are one SQLite transaction after exact Git readback. Ordinary
edits and lifecycle operations are excluded from both cards while that shared
transition is active. After durable publication, explicit confirmed completion
may close the source and remove only its exact clean branch/worktree; the card
and lifecycle outcome remain available as history.

The bounded local squash bootstrap is the only exception to the ordinary
Test-to-Test admission precondition. It may start with the survivor in Progress
only when that survivor still has its exact previously accepted Integrate result and
the source remains in Test. The pending lifecycle transition does not project a
synthetic Test state. The survivor becomes Test, and the source returns to
Progress, only in the same two-row commit after exact cutover and squash Git
readback. All ordinary public squash calls continue to require two Test Tasks.

## Published duplicate Task cards

A Release Manager may close an open zero-own-delta duplicate into an already
Done survivor only through the explicit published-duplicate absorption mode.
The durable source card and history remain available and link to the exact
survivor; the operation does not assign the survivor's result to the source or
fabricate a squash outcome. The source branch/worktree is preserved. Ordinary
absorption still requires an open tested survivor, and ordinary Complete still
requires workflow Done.
