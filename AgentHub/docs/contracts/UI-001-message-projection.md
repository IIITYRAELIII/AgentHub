# UI-001 — Canonical message projection

## Workspace folder actions

Folder editing uses the existing Workspace editor shell/classes, wrapped name
and optional comment fields and native dialog focus behavior. Desktop menu and
Mobile pencil/menu open the same editor; the bespoke text/rename layer is gone.
The editor also shows the owner's folder rules and shared-rule connections.
One Save submits changed rules and the visible Workspace minimum with the name
and comment through the checked folder owner. The minimum accepts nonnegative
integers within the exact storage range. Clearing the field restores 3. Invalid
input shows an inline error and retains the draft. Cancel/no-change submits
nothing. Snapshots cannot replace an open draft or steal its focus.
A known stale rejection safely rereads the same folder identity, retains the
draft and binds the latest revision; only a second explicit Save may submit a
new identity. Deleted identities cannot be replaced by matching names. UNKNOWN
locks the original fields/command and exposes only its exact receipt readback;
closing/reload retains the notice, without reopening or resubmitting. Explicit
recovery of a rejected edit restores that draft. Closed-editor rejection keeps
a named retained-draft notice without reopening or stealing focus; its explicit
action safely reads the identity before editing. Opening alone retains the draft
until a successful next Save or explicit cancellation. Reload first verifies the
original receipt, and terminal rejection unlocks the entity. Stable folder IDs restore the
surviving edit opener after rename. See ADR-HUB-121-folder-editor.

Dialogs alone owns folder editing. Workspace native drag on Web/WebView and
the keyboard/touch menu chooser use the same checked move owner. A different
existing folder row is the only drop target; foreign payloads and stale,
renamed, deleted or current-folder targets do nothing. A collapsed target stays
collapsed; no hover timer or internal reorder is introduced. Mobile uses the
same menu action without touch drag. Dashboard has no catalog editing; its
separate Task-card drop action retains the board command owner.

Dragging a top-level folder in Dialogs saves its slot through the checked
server catalog. The initiating client projects the drop immediately, then
reconciles with the authoritative snapshot and the original receipt. Success
is silent. Rejection restores the server order and displays the reason. A
lost reply reads the original receipt and retains the pending projection.
An earlier snapshot cannot replace that projection. Both views use the same
order, and other clients receive confirmed positions in the existing snapshot.
Updates to folder placements alone refresh the Dashboard catalog and preserve
the board cards and their active gestures. Compact folder disclosure remains a
local preference. The compact folder includes members with a running turn and
every member in Recent, then fills to the folder's configured minimum when needed.
The default minimum is 3. At 0, the expand control remains available when the
folder has hidden members, including when the compact list is empty. The
visible members retain their relevance order and appear once. The set follows
running turns and Recent across chat switches.
See [ADR-HUB-836](../decisions/ADR-HUB-836-folder-visible-workspace-minimum.md).

Folder deletion uses the shared native confirmation shell, exact server member
list, initial Cancel focus, body-only scroll and a visible footer. No mutation
occurs before confirmation. Pending locks one command; stale content requires
another explicit confirmation. Stable IDs preserve disclosure/focus across
catalog refresh and rename, and deletion clears obsolete collapse state.

Lost responses transition the same modal primary slot to normal-accent
«Проверить результат». Closing retains a labelled persistent catalog notice;
reload restores the original request pointer without resubmission or autofocus.
Readback reuses its exact request and arguments/hash, never a fresh mutation.
Only authoritative terminal success/rejection retires the notice and entity
lock. Unrelated navigation remains available, and canonical snapshot absence
does not create a phantom row. Identical polling states do not repeatedly
announce; terminal outcomes announce once. See ADR-HUB-121.

The Server accounts panel projects the shared GitHub account's public identity and
connected/disconnected/recovering/expired state. While an expired access token
is being recovered, the feedback form shows the selected author and postpones
submission. A confirmed need to sign in shows the sign-in action. Connect,
reconnect and disconnect use the
existing authenticated Hub control. A signed-in Hub client can start, poll or
cancel GitHub OAuth from either a local or a remote session (ADR-HUB-610).
Primary sign-in is GitHub OAuth in the Chromium profile shared by agent Streams,
including when started from VS Code. The existing authorization link remains
available for ordinary browser OAuth. The card reports a confirmed matching
Chromium session, a signed-out session, a different login or an unavailable
check. The owner can refresh that status and open GitHub in the profile without
reconnecting Git. The existing
"?" disclosure next to the GitHub title contains the explanatory text and opens
by hover, keyboard or touch. Actual state, action, errors and pending confirmation
remain visible. The short-lived authorization URL comes only from the authenticated start
response and stays in page memory across snapshot refresh. No manual code is required.
The private PKCE verifier and token never enter the page. Cancellation/replacement fences late responses. Credentials
are never persisted as a client draft, command receipt or shared snapshot. A failed
request is displayed without reflecting response secrets. See ADR-HUB-254.

## Stream preferences and feedback

The shared settings panel holds the Stream appearance preferences, top tabs
and right panel controls. Stream prompt templates and composer shortcuts share
the same section. Moving the controls preserves their existing local and
selection-state owners and the conditions for the width and right panel options.
The Streams section precedes Notifications. Its ready-answer acknowledgement
mode sits immediately below Effect and uses the same width and segmented control
style. The shared voice input language follows the acknowledgement mode in the
same section. See [ADR-HUB-711](../decisions/ADR-HUB-711-settings-layout.md).

Stream and Workspace cards keep field edits in a local draft. Their bottom
Cancel discards the draft immediately. The close button and Escape compare
with the local baseline and ask only when the form has changes. A rejected
save keeps the draft open. The prompt template editor persists independently
and keeps a title-only entry available for text input.

Manual Stream dragging marks the projected insertion before drop. An empty
Workspace is available as a drop destination. Drop projects the new order
while the catalog request is pending. Rejection removes that projection and
shows the error without undoing unrelated changes from newer snapshots.

OpenCode chooses reasoning variants from the selected model's native catalog.
The Stream keeps its stored choices across reopening and catalog changes.
The model menu expands to fit one-line labels up to the viewport width.
Long labels wrap when space runs out in the menu or the selected value.
The menu uses the provider's release date first, then explicit product tiers
for equal dates.
Unknown dates and tiers do not imply a capability score.
An unsupported saved variant is shown as unavailable and the provider uses
its default. Work uses the managed build profile. Plan uses the native plan
profile with shell and file edits disabled even if Work permits them.

The feedback form shows the selected GitHub account and accepts files from the
picker and clipboard into one removable list. It names storage.to and explains
who can open the seven-day links before the explicit publish action.
Publication sends the confirmed title, body and temporary links to the fixed
Agent Hub repository. Before uploading files and again before the GitHub POST,
the Hub checks issue access with the selected GitHub credential. Refused or
unconfirmed requests keep the draft and attachments.
An exact retry after an unknown outcome uses the original report ID and keeps
the Issues link available. A verified issue link remains visible after success.
See ADR-HUB-616.

## Inline Codex visualizations

A standalone visualization reference in a completed Codex answer occupies its
position in both current and retained chat. Markdown code keeps the literal
reference. Ordinary Markdown and HTML file links continue using the existing
safe message and file renderers. Missing, invalid or unauthorized artifacts
have a local unavailable state without displaying the machine path.

The addressed history read joins the Stream, Codex Thread, turn, final item and
exact marker digest. The provider transcript and the configured artifact
directory authorize the read. Neither the browser nor an arbitrary path in
message text can select a file. The sandboxed frame accepts artifact script
execution on an opaque origin, with no Hub API credentials or parent DOM access.
Its only host integration is a source-checked layout measurement. The
browser may reload the artifact when its message is reopened.
See [ADR-HUB-520](../decisions/ADR-HUB-520-inline-codex-visualization.md).

## Addressed queue receipts and deferred Task presentation

An addressed lookup projects the same result as the recent window. The command
ledger takes precedence when it owns the ID. An exact retained runtime receipt
still participates while it has no ledger row, including after it leaves the
recent window. A lookup without a result never replaces a complete receipt.
The client can correlate the visible removal of a provider-accepted queue card
with the existing receipt and paint traces under the original client ID.

The recent receipt window is a bounded projection, not cancellation authority.
The normal client snapshot includes the exact original client message IDs of
unresolved outgoing projections. The snapshot owner reads those receipts from
the canonical ledger in addition to recent receipts. Both local writes and
external committed ledger changes invalidate its revision cache. Different
requested identity sets cannot reuse a cached response for another set.
Explicit canonical cancellation removes the exact queue card and count while
preserving command history and unknown past provider effects. A known canonical
queued receipt keeps its public cancellation action when its RAM item is absent.
Unknown/provider-accepted states do not gain that action. One addressed cancel
holds its queue action slot through the snapshot readback. A receipt-only
card's local display alias requires a known canonical item in that Task.
An exact positive cancel acknowledgement removes that local card immediately
and suppresses another cancel until neither the queue rows nor the queued
receipts retain the item, even if its first readback fails. An unknown cancel
result does not create that suppression. Existing snapshot generation fencing
still rejects late responses.

Desktop snapshots carry the Task title, workflow status and at most 320
characters of the description for the first visible frame. The addressed Task
read provides revisioned details and the full description. Until that read
matches, the Task editor cannot save the preview as a description. Updating the
displayed workflow status refreshes the closed selector without emitting a user
change event. Full Task APIs retain their complete presentation.
See ADR-HUB-422-addressed-queue-receipts.

A queued command is waiting even when its conflict kind is `message-intake`.
The queue's starting count requires actual dispatching/steering state. Hub
admission or a retained intake reason alone cannot present provider launch.
An authoritative provider-accepted or terminal receipt for the same command
retires stale queued intake membership even when its wait reason is retained
and canonical history has not arrived. Explicit identity conflicts cannot
consume another command's wait. Unresolved intake ACKs, unknown outcomes and
manual pause retain their existing queue guards, including after reload.
The original send ACK can arrive after that exact confirmation. Its local queue
membership is derived after the existing canonical entity reducer, so an older
intake result cannot restore a saved card while the entity remains accepted or
terminal. Equal text with a different command identity keeps its own wait.
For a newly saved queue entry the live send reply can provide its exact queue
address to the current document. The client enables queue controls for that
address before the next snapshot. An old durable replay or a Worker relay
acknowledgement alone cannot provide this live queue projection. A later
authoritative read and the existing provider/terminal reducer take precedence.

A visible queued image shares one preview read across snapshots of the same
original and attachment. A slow response can still display the image when it
arrives. After a transient failure, a connected preview retries sequentially
with backoff; this leaves the message, original attachment action, Task
references and delivery state intact. A superseded source cannot render into a
newer card.
For a stored attachment, an unavailable thumbnail does not disable opening
the original. The HTTP preview route distinguishes a missing original from a
failed generator, and a subsequent preview request can recover.
See [ADR-HUB-696](../decisions/ADR-HUB-696-windows-text-boundaries.md).

The Task card's operation action exposes explicit interruption of a bound
claim/workflow attempt, including pending and UNKNOWN. It reaches the same
authenticated owner while the original UI/control mutation waits. Requested
stopping and confirmed stopped are distinct; UNKNOWN past effects are never
presented as undone. Already completed operations retain their completion.
Refreshing the operation panel reads canonical disposition and does not replay
the original action. Legacy rows without a Task binding require exact operator
arguments through the supported owner, never guessed association by timestamp.

"Убрать из чата" is available for outgoing conversation cards with a confirmed
pre-admission refusal. An ambiguous command, a provider failure after acceptance,
or a queued input does not qualify. The browser remembers the choice for the
exact provider, Thread, Stream and original client message ID across refresh
and reload. It leaves the receipt, queue, and history intact. A later exact
provider acceptance is shown normally.

## Retained chat switching

Ordinary selection can replace a single-column layout without immediately
discarding its loaded canonical page. The same existing history maps retain a
four-page recent working set, matching the existing four-column layout size;
visible/open Workspace pages remain protected separately. This is disposable
projection reuse, not another history store or a limit on available chats.
Explicit column close removes its reuse eligibility. Older inactive windows
are evicted with their render windows and invalidate late reads. One scalar reading position per catalog binding survives eviction for the life of the document.
Durable history, outgoing commands, receipts and unresolved read ACKs are not
evicted by that projection policy (ADR-HUB-414).

A matching provider/Thread/Stream page renders before selection or history I/O.
The ordinary selection mutation and known-version background history read keep
their existing owners. A changed binding or exact historical navigation cannot
reuse another page's authority. A session remembers the visible message and its offset
within each Workspace/Stream/provider/Thread. Ordinary entry restores that position.
Without an available position, the oldest queued answer is the opening target, followed
by the tail when the queue is empty. Explicit message addresses, including repeated
journal arrows, take precedence. The first visible chat frame uses the resolved position.
Queued layout work yields to navigation and user scroll intent. Only a previously
pinned reader follows the new bottom. Opening or switching alone preserves the queue.
In an open chat, updates to reasoning and answer text below the viewport keep
the current reading position. When a live answer becomes durable, the same
provider/Thread/turn and body offset locate the reader in its history card.

The Server page exposes the private sync endpoint through its existing
configuration save/cancel flow. Only HTTP(S) URLs without embedded credentials,
query or fragment are admitted. A pending edit does not change the effective
running endpoint; ordinary restart applies the saved value. Private historical
account policy is never part of the client configuration projection (ADR-0329).

Beside that URL, the Server page exposes the independently saved "Синхронизация
журнала" switch. Missing values display as off. Saving the switch applies to the
running Hub without a restart; the URL retains its existing restart semantics.
Both use the same draft, save and cancel controls (ADR-HUB-663).

An external-file owner dialog projects only its exact current opening, including
when the same file is reopened. It captures the path, API and operation revision
before awaiting status/preparation/create/poll/revoke. A late response cannot
change another opening's file/link, issue a follow-up creation, close a new
confirmation or overwrite its clipboard feedback. The original admitted server
effect remains intact; projection invalidation neither cancels nor replays it.
An ambiguous creation retains its original artifact/request/TTL envelope.

Task cleanup confirmation projects ignored local paths directly from the owning
server preview, separately from Git clean/dirty state. The existing scrollable
preview identifies those paths as preserved for preserving cleanup and as removed
for a Delete preview with worktree-contents authority. Delete confirmation names
the whole working folder and its local files. The browser sends no mutation on
cancel and submits the exact server cleanup token on confirmation
(ADR-0126, ADR-HUB-741).

Durable command state and terminal revision override the original intake receipt
on live refresh, SSE reconnect and reload. Historical provider acceptance does
not imply current execution. Known saved/queued/starting/running, structured
provider retry, terminal error and unknown outcomes remain distinct; durations
use observed timestamps and never establish an outcome. No failed input is
automatically resubmitted on an unknown result. A definite ended-target refusal
for a Stream message explicitly submitted as steer returns that same command to
current-or-queue routing instead of the red original-turn decision, including
when its client active-run snapshot is stale. Ordinary Enter, the send button,
quote send and quick-send default to queue; Meta+Enter and saved steer shortcuts
select steer separately. Queue waits behind an active turn and launches normally
when idle. This distinction is recorded in ADR-0136, not a projection-only
suppression. Retained unknown occupancy stays visible in the
activity rail with its exact Stop target and queue reason, without a running
animation or an active claim in Stream history.

## Explicit Codex trace details

Chat history, live snapshots and reasoning pages carry an ordered timeline
of reasoning references and counts for consecutive actions. Comparable
native positions retain the recorded start order. A reasoning or user
follow-up boundary ends an action series. Each series has one "Вызовы
инструментов (N)" disclosure at its original position. Reasoning renders
independently. Action details are read for the exact Stream, provider, Thread,
turn and series only when that series opens. Dots occupy only its action
list until the addressed page arrives. See ADR-HUB-606.
An archived disclosure and its action continuations use the displayed trace
page's verified source prefix. Appending to the source keeps that prefix
readable. Rewriting the prefix makes those detail requests fail.

A shortened rollout preview exposes “All stages” only on explicit expansion.
Detail pages do not replace canonical messages or turn identity. For new trace
quotes, the existing version-1 source locator may carry an exact traceGroupId;
its canonical content hash binds that group's complete reasoning and the
unchanged provider/Thread/turn/item identity. Other preview groups entering or
leaving do not invalidate the quote. The existing surface and selection hashes
and exact UTF-16 ranges remain mandatory. Missing or ambiguous source groups
fail closed; no text matching supplies identity. An evicted group is read only
on explicit source navigation. Equal DOM copies in the preview and detail page
may share one source only after their rendered content agrees and all hashes
validate. Existing locators without traceGroupId retain their previous content
hash semantics; they are not retroactively rewritten (ADR-0077).

Persisted trace previews may shorten individual reasoning blocks. A visible
group is trusted for source navigation only after its canonical content hash
matches; a mismatch uses the same exact-group source read as an omitted group.
New Codex group citations read the full source before binding content and surface
hashes. The selected preview must render as an exact prefix of that source, with
the same selected text at the same UTF-16 offsets; otherwise creation fails
visibly rather than guessing offsets. The complete selected text is visible
in the composer while verification runs. This provisional card belongs to the
current composer operation and is outside the draft, persistence and ordinary
form submission. A successful check enables submission with the exact locator.
Refusal, dismissal or a Stream/binding change removes the provisional card
without adding an annotation. All three hashes remain mandatory on navigation.
Legacy citations already bound to shortened content are not rewritten.

For a user or agent message body, the renderer binds the selected surface to
its Stream and exact citation identity. Pin and render keys serve their own
roles. Live and retained aliases can share that citation identity, and a
selection can survive replacement when the same canonical item owns the body
and the selected UTF-16 range agrees. Reuse of the same DOM node by another
item cannot supply the source surface. A missing render binding and a missing
canonical projection produce distinct content-free trace decisions. Content,
surface and selection hashes remain mandatory for source navigation. Use the
original message in the current dialog. An exact alias must come from the
addressed source proof before focusing the retained item. If the original is
outside the loaded window, use the addressed history turn and verify its
rendered range. An unavailable or incompatible surface produces a visible
refusal. Source navigation does not insert a second message into the dialog.

Large compaction snapshots and user-input records do not become agent trace
items. Exact source reads validate their complete JSON structure with bounded
memory while retaining their original bytes in the source hash. Agent trace
records, lifecycle identity, malformed data and transport bounds remain strict.
This is the exact-detail raw-record exception and retained-representation bound
specified by PERF-001 and ADR-HUB-237-exact-trace-record-bounds, not permission
to truncate or infer an annotation source.

## Invariants

- Inter-Stream user messages start collapsed in the chat and in the active or
  retained turn timeline. The collapsed card shows its service heading and one
  preview line next to "Показать ещё". Complete Task and local-file links render
  with their labels and use the existing Task and file actions. File authority
  remains with the same resource handler used by the full message. Other preview
  text stays literal, including link-shaped code and truncated tokens. The full
  body and attachments render on disclosure, while copy uses the original full text.
  Ordinary user messages keep the existing height-based disclosure and
  authorship still comes from the canonical projection (ADR-HUB-535).

- Copying selected whole items of an ordered list inside one message preserves
  their source ordinals, including a non-one start, explicit item values and
  nesting. A fragment inside an item includes only its selected content and has
  no list marker in plain text or HTML. Partial edges of a multi-item selection
  follow the same rule. Selected spaces and line breaks stay intact. Ctrl+C and
  the message selection menu share the plain-text projection. Quote source
  offsets/hashes and the whole-message Markdown copy remain unchanged. Editable
  controls, selections outside messages and plain text without ordered items
  keep native copying (ADR-HUB-621).

A message, live-answer or queue update in one supplementary visible Stream
refreshes that column without replacing the other current columns. Their scroll,
expanded disclosures and the selected composer remain intact. A changed layout,
selection or missing/foreign rendered binding still uses the canonical full-deck
rebuild; partial rendering never supplies message, read or lifecycle authority.

- Local sending is visible before a transport response. The exact durable Hub
  ACK updates that same command immediately, before snapshot/history refresh;
  its final selected state and displayed delivery label must agree. Explicit
  queue intent remains queue-owned. An ACK does not imply provider execution.
- Explicit provider-start preparation is shown as preparation while preserving
  occupied admission and cancellation/queue intent. An exact accepted/observed
  provider turn is shown running even with no answer text. Legacy exact-bound
  accepted responses keep their existing authority; a missing optional marker
  alone is not evidence of rejection. Terminal state remains absorbing after
  reordered snapshots or reconnect. See ADR-0123.

- The Codex picker contains every selectable ID from the last complete successful
  provider catalog, excluding provider-hidden entries. A failed or incomplete
  refresh cannot remove an option. Manual priority controls order, not
  availability; genuinely new IDs lead and their order survives restart.
  The first complete catalog is a baseline, not a batch of new IDs. A saved
  historical Stream model remains visible as a label, but cannot be re-added
  to the active picker after the provider removes it.

- The Stream settings fields read and write that Stream's canonical
  settings. An unset value is
  explicitly inherited; an unavailable saved model is displayed as a disabled
  historical label, not silently replaced or re-added to the selectable catalog.
  A settings update does not alter the model captured by an active turn.
  The dialog's manual catalog refresh uses the provider owner and updates the
  picker only after a complete response; failure leaves existing choices intact.
- The model picker has a separate default action per selectable model. It
  saves a Hub preference per execution provider, independently of the Stream
  form. The chat action for a new Stream opens a client-local form with Codex
  and its available default. Saving creates one catalog Stream with the form
  values. Explicit cancel and discard leave the catalog, tabs and Threads intact.
  Changing the agent in the draft uses that provider's available default.
  An older snapshot cannot remove an intent in flight or reverse a confirmed
  write. See [ADR-HUB-706](../decisions/ADR-HUB-706-provider-model-default.md).

- DashBot text triage is background work. Its service Stream and Threads are
  identified by their catalog binding or the Codex source marker. The bound
  Stream appears in Other and opens its completed history on demand. A
  background turn does not produce activity or recent cards, readiness effects,
  unread badges or notifications. Intake acknowledgments and internal
  diagnostics use their existing paths. See ADR-HUB-644.

- Technical identifier presentation preserves complete Markdown links, including
  commit/runtime labels and punctuation inside their targets. Link-bearing lines
  remain in the message body rather than being split into technical rows.
  Prose mentioning a commit and its SHA renders as ordinary Markdown in live
  and stored messages, including lines introduced by "Коммит:".

- An idle Stream header shows its saved model setting for the matching provider;
  an exact active user turn shows that turn's model. Legacy Threads without
  matching Stream settings retain their observed model. Header labels never
  rewrite historical messages, usage attribution or provider configuration.

- Optimistic, queued, active and historical forms of one command are one entity
  keyed by `clientUserMessageId`, not separately appendable cards.
- Native Codex completed `UserMessage` inputs retain their local image sources,
  including image-only inputs. An ordinary bounded source refresh materializes
  the files through the existing attachment importer and persists them on the
  same exact command. Opening an exact retained Codex turn can recover a
  missing file from a uniquely identified compressed rollout, using the saved
  terminal command and the native session, turn and client message identities.
  The bounded source read leaves ordinary pages local. Restart and history
  replay preserve recovered files and
  keep the terminal payload, identity and receipt unchanged. An explicit
  receipt attachment list remains authoritative. Missing or ambiguous source
  evidence leaves the saved message unchanged.
- Exact provider acceptance with its original turn retires that command's local
  optimistic queue membership, including after a cached receipt, Thread rotation
  or a late intake response. A bounded snapshot may omit the old Thread: an
  explicitly Stream-bound receipt may reconcile only an already-owned occurrence
  with the same provider, source Thread and client ID while that Stream exists.
  It cannot create an old occurrence or modify another Stream's local command.
  Unknown receipts and unrelated drafts remain intact. Focused history preserves
  its supplied client ID. Queue retirement tracing contains only those identities,
  never message text, attachment contents or transport secrets.
- A cancel action first reconciles a retained local queue card through the same
  exact receipt owner. If that owner proves the original already cancelled,
  the stale card retires without another cancellation command. An unknown or
  foreign receipt cannot certify cancellation; ordinary live queue cancellation
  still crosses the existing server owner.
- Provider entities use `provider + threadId + turnId`; items additionally use
  `itemId + role`.
- `clientUserMessageId` is the sole Hub ownership signal for a user message.
  Provider `itemId`, text, time, position and Hub-shaped strings cannot adopt or
  erase another occurrence. Full-snapshot replacement requires explicit source
  authority; bounded or otherwise unproven observations remain incremental.
- Replayed incremental observations coalesce only by an internal
  `sourceOccurrenceId` bound to an immutable source generation and exact record
  occurrence. Codex rollout identity uses one validated canonical `session_meta`
  generation plus the exact raw record start byte coordinate and canonical
  structural-record fingerprint. The coordinate comes directly from bounded
  Buffer reads rather than decoded/re-encoded text or filesystem metadata and
  remains stable when an older equal record leaves a moving tail. Missing,
  malformed or conflicting
  provenance projects no unkeyed provider user, so replay cannot append aliases.
  A later equal record has a different occurrence and remains visible. Capped,
  evicted, malformed, partial or bounded source data is never exposed as a
  complete per-turn projection. The App Server adapter retains its exact source
  occurrence when `clientUserMessageId` arrives later; this same-source evidence
  replaces the earlier unkeyed entity and preserves Hub payload/origin.
- `unknown` is displayed as unknown and never inferred as running. A retained
  uncertain managed run still exposes Stop for its original identity; the
  presentation flag never releases admission or removes its live content.
- Successful message intake updates the existing message or queue projection
  without a separate acceptance toast. A refresh failure after acceptance cannot
  duplicate the send or produce an acceptance toast; errors remain diagnostic
  and the canonical receipt remains authoritative.
- Legacy rollout projections that misclassified a subagent report as a user
  may be corrected only by one matching internally generated source occurrence
  in the same turn. A Hub client identity, origin, missing source identity or
  ambiguous occurrence prevents replacement. This migration guard is removable
  after retained histories from the pre-fix rollout adapter have expired or
  been reprojected; it must never use text or provider item IDs as evidence.
  Reports outside the live tail can be repaired explicitly through `task-history`
  with `repairSubagentTurnIds` (at most 20 exact turns). The provider worker locates
  their retained turn-start boundaries and reads bounded JSONL records from that
  point, matching existing byte-coordinate source identities and recovering
  missing reports from source-native notifications in the exact completed turn.
  A terminal command-only payload is not evidence that subagent reports never
  existed. Later partial final-answer refreshes retain recovered reports. The normal
  history owner persists the correction. This maintenance is never part of startup,
  polling or ordinary refresh, never dispatches a turn, and leaves unavailable,
  rewritten, client-bound or ambiguous evidence unchanged. Remove this opt-in
  migration together with the pre-fix subagent projection guard.
- Distinct client command identities remain distinct when terminal recovery
  supplies no provider item ID. A shared turn/role is not an alias joining those
  commands; inter-Stream authorship must not leak into another user message.
- Context compaction and maintenance operations have separate kinds and never
  create user-turn cards. Context estimates are observations, not generated turns.
  A dedicated compaction awaiting its provider turn is preparation, not a
  confirmed start notification. Repeated snapshots and reconnect retain the
  same operation's terminal revision; an older running projection cannot revive
  it. Reload reuses the existing terminal maintenance marker. Notifications of
  observed automatic starts occur once per exact operation in the current
  client session, with the initial snapshot as its baseline; new operations and
  real failures remain visible.
- The ordinary browser shell never waits on the third-party Telegram runtime.
  A same-origin parser bootstrap requests that runtime only when Telegram launch
  parameters or a native Telegram bridge are already present, preserving the
  runtime-before-app ordering required by Mini App authentication.
- Unread state is computed from the latest canonical final revision versus a
  monotonic account read cursor.
- `mark-read` names the exact final revision already shown to the client; history
  hydration remains background work.
- A ready image attachment on VS Code or a trusted-cookie surface opens from its
  durable resource URL. A Telegram Mini App attachment-view descriptor remains
  bound to its authenticated user: the client fetches it with the `tma` header
  and gives the viewer a transient Blob URL, never a credential in the URL.
  Worker attachment manifests and binary chunks occupy disjoint key prefixes;
  publication and expiry accounting enumerate only the bounded manifest set and
  never materialize previously stored image chunks. Exact legacy manifest keys
  remain readable until their bounded capability expires. Every exact mutation
  resolves both namespaces inside the existing Durable Object transaction:
  expired legacy state and its exact chunks are deleted before reuse, live legacy
  state is promoted to the manifest-only namespace before it is changed, and a
  mixed old/new identity fails closed. Promotion, command linkage and result
  cleanup commit atomically, so retries observe either the legacy authority or
  the promoted authority, never a partial handoff.
  Neither path base64-copies the full attachment. Loading is fenced by the exact
  viewer generation, gallery index and resource token. Navigation, close or a
  newer open aborts only the matching pending fetch and revokes only its transient
  Blob URL. One absolute 30-second deadline starts when that generation opens;
  control resolution, authenticated fetch, Blob materialization and browser image
  decode share its remaining budget and never restart it. Every unresolved or
  failed image therefore leaves the loading state within that deadline with a
  visible error, and late work cannot replace or dispose a newer generation.
- In chat, an ordinary click on a recognized local or direct web image link
  opens the same image viewer. Use the file target or matching projected
  attachment metadata, never the link caption. File actions remain available
  from the explicit control or context menu. The browser loads web images
  as images from their origin. Native decoding limitations, missing files,
  authorization failures and invalid image responses leave a visible error
  in the viewer. See [ADR-HUB-519](../decisions/ADR-HUB-519-image-links.md).
- On the Hub domain, a recognized server file link in current or retained
  chat history opens in the same viewer using the browser's same-origin
  HttpOnly trusted-device session. The viewer needs neither a JavaScript
  credential nor a transfer ticket. See [ADR-HUB-604](../decisions/ADR-HUB-604-trusted-device-image-preview.md).
- An ordinary click on a Hub turn or message link in Markdown uses the same
  addressed navigation owner as the Journal and Workspace search. The URL
  retains the provider, Task Thread, turn Thread and turn ID, plus the role
  and item ID for an exact message. Navigation opens in the current tab.
  External links keep their browser behavior. The exact item, including one
  in an earlier Thread, must match the addressed response before focus.
- Supported document attachments and ordinary clicks on local document links
  in messages and commentary open in the existing attachment viewer. Unknown
  formats open as plain text when their bounded content is recognized as text,
  including files with arbitrary extensions and files without extensions.
  Other targets retain their existing file actions. The current viewer generation and deadline
  own fetch, decode and display. Markdown uses the chat renderer. HTML and
  DOCX enter the page as inert content, PDF uses the browser's PDF viewer
  with a transient URL, and plain text, including JavaScript source, stays
  inert. A local text link ending in `:line`, `:line:column`, or `:line-endLine`
  opens the source at the addressed line or inclusive range and highlights it.
  One saved Hub preference controls visual word wrapping in all plain-text
  previews. The previous horizontal-scroll layout is the default. Soft wraps
  preserve source text, selection and logical line addresses; a marked range
  includes all of its displayed rows, including a linked blank row.
  Closing restores the chat and its focus. The original-file and download
  actions still use their existing owners. See [ADR-HUB-641](../decisions/ADR-HUB-641-chat-links-and-document-preview.md)
  and [ADR-HUB-730](../decisions/ADR-HUB-730-text-file-preview.md).
- Current Codex limits expose every available provider window separately. A
  healthy short window cannot hide an exhausted longer window for the same model.
- Agent response-annotation locators cross either provider boundary as unique
  positive safe-integer indices in the provider annotation range `1..20`,
  never as service markup. One trusted assistant parser consumes both
  `:agent-annotation{index="N"}` and legacy `:codex-annotation{index="N"}`
  with the same index identity. Both names also accept square brackets.
  Mixed names and delimiters do not duplicate references to the same target.
  Codex desktop admission supplies a complete reference marker for each
  annotation on a UUID-addressed command. Its batch address is the command UUID
  encoded as unpadded base64url with a leading `~`. The assistant parser decodes
  only the canonical encoding to the full `clientUserMessageId` before
  projection or persistence. Existing `batch="<clientUserMessageId>"` markers
  remain readable. In either delimiter form, an explicit batch addresses only
  that exact annotated user command in the same
  provider and Thread, including a confirmed command from an earlier turn.
  The command must precede the answer. When it is outside the history window,
  a bounded indexed lookup verifies the earlier command and supplies only its
  addressed annotation. Codex and Claude live, replay, history, terminal and notification
  projections share this parser. It consumes every complete
  marker outside Markdown code with a quoted index payload, including after
  ordinary prose, before validating the payload (ADR-0036);
  invalid payloads retain only a readable generic fallback and do not enter
  structured state. Partial markers remain hidden while streaming. The UI
  resolves each valid index to its captured annotated user entity by exact
  client command, source occurrence or native item identity. Only the explicit
  batch form may cross a turn boundary. Native items and trace groups retain that target across
  steer, observation, terminal storage and reload; a new input does not retarget
  an existing item. Missing, foreign or ambiguous explicit targets fail closed.
  A native item-start capture takes precedence over a target inferred from
  completion order. Observation, hydration and existing SQLite history merges
  retain it only for the same provider/Thread/turn and native item/group identity;
  a later completion after steer B cannot replace item A's captured target.
  Incoming reference positions and explicit empty lists remain authoritative.
  A snapshot carrying the exact terminal body also carries its structured
  references. A subsequent body-only projection preserves previously displayed
  references only at the same terminal revision and exact body. A trace
  selection uses the keyed history owner, even when the nested article carries
  a distinct native message key for body citation or pins.
  Native commentary is projected from its original provider text; its hidden
  response body must not create a second detached citation.
  Legacy references without target metadata retain the nearest preceding
  annotated-user compatibility mapping by canonical message key. The renderer
  displays the user's comment on the addressed annotation, or the body of
  that exact user command when the comment is empty. With neither text it
  displays only `Цитата N`. The user annotation retains the original selected
  fragment. The response exposes a keyboard-operable jump to that exact
  annotation card only when the target annotation exists.
  Missing mappings render non-interactive
  `Цитата N`. An ambiguous retained index or a failed explicit batch lookup
  explains why there is no link. User-authored marker-like literals and code remain ordinary user
  content.
- The same trusted assistant parser retains each first valid marker's UTF-16
  range in its LF-normalized, boundary-trimmed projected text. Live, observed,
  terminal and persisted history retain those coordinates on the existing
  reference; the renderer replaces only a validated exact range with its
  citation card, preserving the original answer order. It never guesses an
  association from label text or annotation index order. Historical references
  without coordinates retain an explicit compatibility list until their trusted
  original is reprojected through the existing history owner; no stored source
  or user text is rewritten. See ADR-HUB-401.
  Commentary shown in live and historical trace groups, including addressed
  trace pages, carries a read-only presentation from that same assistant parser.
  The original reasoning, provider item and source-generation/hash fields stay
  intact. Rendering and citation navigation use the group's presentation in the
  exact owning message context; a later annotated user cannot become its target.
  Addressed full-source reconstruction retains only the selected exact group's
  captured target, after group/native-item validation. An empty answer has no
  citation surface: commentary references cannot create a detached answer card.
  Distinct native items and equal-text user commands remain distinct links.
- For a Codex answer whose explicit compact batch has no exact target, its
  read projection may restore the address from a single marker which Hub sent
  in an accepted preceding user packet of the same turn. The index and every
  non-case character must match. Exact commands keep precedence, and missing
  proof or multiple matches keep the existing citation behavior. A retained
  UUID alone does not establish a compact marker. The exact native final must
  confirm the compact address at the saved citation range in the same body.
  An ordinary cold page displays the saved body before that lookup. Its
  selected-history refresh can then add the confirmed citation at the same
  reading position. A changed answer or navigation supersedes that result.
  Full and addressed history include the exact proof in their response.
  Explicit references to different batches retain their positions even when
  a case change makes one of their compact encodings invalid.
  The original answer, references and source annotations in storage stay
  intact. See [ADR-HUB-835](../decisions/ADR-HUB-835-citation-case-recovery.md).
- A new user-created annotation records its exact source user command or agent
  provider item, including an active non-final agent item. A user with a durable
  `clientUserMessageId` uses the client namespace scoped by provider and Thread,
  with empty provider turn/item fields; later item hydration does not change its
  locator or canonical content hash. Existing provider-item locators retain
  their original namespace and hash semantics. Missing, mixed or ambiguous
  identity fails closed; no provider ID is synthesized. The locator records one
  versioned rendered surface, a bounded UTF-16 range and SHA-256 boundaries for
  canonical message content, surface content and selected content. Equal text
  is not source identity. Clicking the user-created annotation card validates
  every source boundary, reveals a hidden source trace when necessary, scrolls
  and focuses that exact source surface, and temporarily highlights only the
  addressed range across Markdown DOM splits. Clicking a response citation
  instead scrolls, focuses and temporarily highlights the corresponding user
  annotation card. A missing, stale or malformed locator cannot highlight
  another source range and does not change the response-citation target.
  A user-created annotation card is keyboard-operable only when it owns a valid
  locator. Legacy annotations
  without a locator keep the annotation-card jump and are never backfilled by
  text, time or display order.

  If the original agent body is absent from the current page or differs from
  the visible projection, the history owner can read the exact retained item
  by provider, Thread, turn and item within the selected Stream. The browser
  reveals it only after the same three hashes pass. A missing or unconfirmed
  source gives an explicit result, including after reload. Existing locators
  bound to the earlier response-card text can still reveal the verified
  original rendering. The addressed read
  neither refreshes the provider nor repairs retained history. See
  ADR-HUB-598.
  On an exact item miss, a saved native Codex final may address the one
  retained `turnId:rollout-agent:final` of that completed turn. The local
  rollout must prove the session, exact native completion and matching
  terminal body. The canonical retained body must match that proof. The
  read returns it under the locator's original identity for the same
  versioned content, surface and selected-range checks. A direct hit
  takes precedence. See ADR-HUB-619.
  New agent body locators use version 2. Their canonical hash binds the
  message identity and body, independently of the adjacent reasoning and
  activity groups. The rendered surface and selected range hashes are still
  required. Version-1 locators retain their original canonical hash.

  Active trace groups carry their actual provider `sourceItemId` independently
  of the current answer item. Native event, rollout, history and persisted
  projections retain that metadata; a display group label or sequence cannot
  invent an item identity. Commentary group IDs agree across those owners.
  A source read may outlive a streaming DOM replacement: the same unique
  provider/Thread/turn/item and exact group may be rebound only to an unchanged
  rendered surface, followed by the existing full-source prefix/range/hash
  checks and a final current-source check. Changed, missing or ambiguous source
  still refuses. Refusal diagnostics contain only bounded stage codes through
  the existing client trace, never quote content or dependency errors.
  Retained trace locators and legacy groups without native item metadata keep
  their existing parent-item/group identity and hash interpretation. This
  compatibility is removable only after authoritative retained projections
  supply actual native group-item provenance; no local text-based backfill.

Managed history extracts each user's response annotations from its raw envelope
before projecting the display body; a supplied root or steer message must retain
its own quote, comment and exact validated source. Explicit structured metadata
takes precedence. History API compatibility applies only to retained raw
`response-annotations` envelopes without structured annotations, including the
existing terminal-ledger recovery projection. It uses the same annotation parser
on that exact message, not another message's prompt or an inferred source. This
read-only compatibility may be removed after those retained raw rows have been
canonically reprojected or retired. Missing or malformed data is never invented;
opening history adds no scan, provider call or second persistence owner.

User-selected quote text has no independent length cap. Selection, composer
draft persistence, submission and history retain the complete selected text;
they cannot reject a valid source range or truncate its quote at 400 or 4,000
characters. Existing message/transport and draft-storage bounds still apply to
the complete payload. Source identity, UTF-16 offset validity and all three hash
checks remain mandatory; removing the quote cap does not loosen source matching.
Long composer quote previews scroll within a visual height bound and remain
keyboard-accessible, keeping the quote comment and send controls in view without
shortening stored or submitted text.

Triple-click paragraph selection remains quotable when the browser includes an
empty boundary outside the rendered source surface. Normalize only that empty
boundary before calculating the exact UTF-16 range and hashes. Never silently
discard selected text from another message, source surface or adjacent control.

## Agent questions

Task cards expose on-demand Git diff instead of the removed aggregate file list.
Diff responses apply only to the still-open Task and exact latest request;
closing or switching cards invalidates pending responses. Truncation and errors
are visible. Journal links retain the exact provider/task Thread/source Thread/
turn route, including after rotation. Missing identity has no guessed link.

Task creation and description editors preserve complete normalized text without
an independent character cap. The title limit and complete-request transport
bounds remain in force; saving must not silently truncate text (ADR-0050).

Codex typed `agentMessage.questions` are asynchronous question requests, even
when the provider labels the item `final_answer`. They never become a final
answer or duplicate the live commentary. Each question is durably identified by
provider, Stream, Thread, turn and item; repeated item/terminal observations
reuse that identity. A pending question remains visible in its Stream after
turn completion, refresh and restart. It always permits a custom answer and
never submits a default choice automatically. Background snapshot updates do
not replace an unchanged form or erase its draft. Each asynchronous question
or Hub dialog can collapse independently to one line above the composer.
The pending indicator and draft remain intact. Ordinary chat messages can
be sent without answering or expanding the card. Pending forms retain their
draft, selected options and collapse state across Stream switches within
the page. In a Hub dialog an option takes precedence over a struck-through
custom answer until the user edits it again. The dialog scrolls within the
space left by the Stream header and composer.

Hub dialog explanations and questions use chat Markdown. A selection comment
belongs to that dialog and rendered part, with exact UTF-16 offsets and a
fingerprint binding the source, rendered surface and quote. Comments may
accompany answers or be submitted without approval. Both freeze together
on the existing durable claim. See [dialog comments](../decisions/ADR-HUB-805-dialog-comments.md).

An explicit answer durably freezes its content, destination and canonical
client message identity before message intake. Intake uses the ordinary message
owner; a form is marked submitted only on a confirmed receipt. An ambiguous
result remains visible with frozen fields, and only an explicit retry may send
the same answer to the same destination. Rotation never silently changes a
claimed destination. Closing a still-pending question is durable and sends no
message; an ambiguous claimed answer cannot be dismissed as if unsent.
These asynchronous cards do not use the blocking tool-approval RPC response.
The browser closes the exact asynchronous card on the matching submitted
receipt and reports the resulting paint under the resolve command ID. It can
reconcile the broader snapshot in the background. A delayed snapshot cannot
reopen a card already acknowledged in this document.

The question answer uses ordinary durable intake with `followUpMode=steer`.
While an eligible turn is active, it reaches that turn rather than waiting for
the question item to become a final. A real final or completed turn retains the
ordinary queued delivery semantics. Readable answer display contains the question
and answer; routing IDs remain in provider input. Display metadata is applied
only with exact `provider + threadId + clientUserMessageId` receipt identity and
retained with the canonical user message across history reload and receipt
eviction. It does not rewrite raw stored input or supply missing identity.
For a canonical answer, the matching frozen form and answers may replace
the text presentation in place with a single read-only question or dialog.
The lookup requires the exact client message ID and claimed destination.
Keep the available readable message in a folded card during the first lookup.
Reserve a single line ("Ответ · Загрузка…") only if there is no readable
projection. Concurrent lookups for the same exact destination and message
join one request and update their own cards independently of chat selection.
See [answer card hydration](../decisions/ADR-HUB-826-answer-card-hydration.md).
Reuse loaded forms within the same active turn and preserve each panel's
open state across live updates without flashing the delivery text.
The submitted form starts folded. Show its type and available timestamp
above one line per submitted answer in question order. Pair each question
with its answer by question ID. Truncate the question first to keep short
answers visible. A comments-only reply keeps its comment preview.
Opening the panel reveals options, selection, free text, comments and navigation.
New asynchronous forms freeze the selected option index or explicit free
entry for each answer. A typed label stays free text through retry and
reload. Resolve by label only for records without this metadata, until
those records and clients are retired. Delivery text stays unchanged.
Missing forms or identity retain the existing message presentation. Never
infer a form from prose or replay a command to reconstruct one.
See [read-only answer cards](../decisions/ADR-HUB-805-answer-history.md).

## Canonical reducer

Closing/replacing a Stream in the client's existing open-column layout releases
its disposable canonical history pages and message projection. Other still-open
columns, including another Workspace's saved open columns, retain their loaded
pages. Reopening reads current canonical history with the original provider,
Thread and Stream identity; it never replays a command or infers read state.
In-flight pages for a closed column are superseded through the existing request
generation fence. Pending sends, drafts, queue/live authority and exact read
receipts are independent and are not evicted with history (ADR-HUB-343).

Known phased Codex rollout items retain their native item identity and phase
through observation and active-history projection. The root prompt stays in
the conversation above a single themed turn card on desktop and mobile. The
card is visible as soon as the stage is visible. During the turn, user
follow-ups, visible reasoning and commentary, and intermediate answers appear
once in the card's visible timeline. A known current action appears as one
line at the bottom of the card. With a final answer, the action timeline
including tool steps and Inter-Stream entries folds under "Выполненные действия".
The user's own follow-ups delivered into that turn, including submitted
forms, appear once in delivery order as independently expandable panels
between the folded actions and final body. Text follow-ups keep the usual
message author label and a one-line preview. Expanding the actions
moves these same panels into the existing order of turn events. Folding
returns them to the group with their disclosure state intact. Moving
panels neither changes the action count nor reloads forms.
A message that starts a turn
stays above it, including an answer to a form from another turn. Interrupted
transcripts without a final answer retain their timeline. See
[turn input panels](../decisions/ADR-HUB-805-turn-input-panels.md).
If the reader has an active selection in an exact stage
that survives in the retained turn, its disclosure stays open for that handoff.
The final body stays below the timeline and remains
visible when it is closed. Exact provider item identities and observed
preceding user items establish interleaving. Retained entries without that
evidence keep their existing trace order and tool group.
An exact active Codex turn with no known work reports that it is awaiting an
update. Confirmed acceptance stays distinguishable from a user-item echo and
from the first substantive output. Known current activity and approval keep
their own presentation, and Hub receipt of text is distinct from browser paint.
The explicit streaming final keeps
its own answer body and citations even when text repeats across distinct native
items. Partial answers survive interrupted history and remain addressable by
their original item identity. Only turn-level evidence controls occupancy,
read state, and the ready marker. The existing item reducer preserves a later
streamed item during an older rollout observation. Unphased legacy recovery
and exact terminal status/content retain their existing owners. See
[ADR-HUB-535](../decisions/ADR-HUB-535-phased-codex-output.md).

History displays "Прерван" for a retained, exactly accepted Codex turn when
the prior Hub's durable local execution disposition matches its Stream,
Thread, turn and original command. The label is historical and does not
assert provider cancellation or finality. A current exact execution or a
real provider terminal takes precedence. If the terminal ledger has committed
while the retained page still reports active, the historical transcript stays
visible and inactive until the normal history owner publishes the actual final.
The original turn remains addressable through its retained history if the
journal has no terminal record. The ordinary themed turn card and its
"Выполненные действия" disclosure and counter are shared with completed history.
One card keeps the saved message IDs, phases, attachments and citations. Its
collapsed disclosure interleaves saved inputs, reasoning, commentary, partial
responses and consecutive tool series using the canonical timeline and exact
user anchors. Commentary uses the ordinary trace typography and saved inputs
use their own ordinary message presentation.
Each series still loads its details explicitly. A plain turn link focuses the
card; an exact item link opens the disclosure and focuses the original item.
"Ход прерван" remains visible in the final body slot for a proven local
interruption, without becoming a provider answer. The genuine later final uses
the ordinary terminal projection. Reading this history does not recover the old
execution. See [ADR-HUB-766](../decisions/ADR-HUB-766-interrupted-turn-timeline.md).

Live and retained chat updates keep the browser's current native text selection
in the same source and at the same UTF-16 offsets, including reverse selections.
An intact range remains native. If a DOM mutation displaces it, only the same
unique canonical source with matching content and range can recover it. An empty
native edge in the next row must not pick up newly inserted content. A missing
or changed source does not move selection to another item. Copy and citation
continue to use the current browser range. See
[ADR-HUB-719](../decisions/ADR-HUB-719-native-chat-selection.md).

That read captures the reducer's process-local mutation revision before yielding.
Native start, delta, completion, hydration and accepted observation advance it.
An intervening mutation retains the current item body and citations, including
for the same item ID. A fresh observation may apply an authoritative shorter
body. Its canonical text and complete annotation metadata cross the reducer
together, with the bounded raw provider text retained for subsequent deltas.
The shared observation annotation-copy owner retains that native projection.
Its legacy metadata-only, empty-answer and different-turn behavior remains
available through the same constructor and publication entry points.
This ephemeral revision is separate from durable terminal revision authority.

A later snapshot that omits citation fields for the same native final item may
keep the already received references when the Thread, turn, item, phase and body
agree. The first terminal history render carries that proof from the exact live
final or its bounded Codex rollout representation. Later body-only pages retain
references only within the same canonical item and terminal revision. Explicit
incoming references remain authoritative. Each card resolves its own batch
identity and index, including repeated indices separated by unannotated turns.
Native updates that precede the read also retain ownership of their item. The
rollout reader carries the record position in its existing append-validated
cache generation. An unchanged record or unrelated file growth cannot replace
that native body. A later record for the item in the same append generation can
apply a shorter update. Rewrites, cache loss and missing ordering retain native
ownership until ordering is available through the canonical native item path.
The selected native item also owns selection against a different incoming ID.
An unseen observation needs the same later-record proof to displace it. A
proven later record may select a different item with equal text or refresh an
earlier retained item. Array insertion order alone supplies no such proof.
Source completeness accompanies a shortened live preview. A complete native
item retains its full body when the bounded observation covers a suffix, while
preview-owned items continue to refresh within the existing preview bound.

Hidden or zero-sized chat panes do not automatically expand cached history or
request older pages. Queued frame and scroll callbacks recheck current visibility;
returning to a visible short chat resumes viewport filling, and explicit older-page
navigation retains the same canonical history and pagination identities.

Opening a chat and refreshing its newest history both include the authoritative
active-turn overlay. A paged durable history response alone cannot replace that
combined projection after its exact optimistic user entity has been retired.
The history owner merges the active run; the client uses the existing canonical
reducer and live-card filtering, preserving one user entity without presenting
an intermediate agent response as a final. Older loaded pages and request/Stream
generation fences retain their existing ownership.

Repeated snapshot notifications for the same provider/Thread/Stream coalesce a
following history read without invalidating the page already in flight. Only
dispatched reads advance its request generation; Thread rotation and explicit
pagination still reject superseded responses. An earlier queued refresh cannot
supersede a later navigation or older-page intent merely by dispatching later;
background notifications leave an in-flight explicit older-page read owned by
that request. An initial background read exposes
the existing loading indicator until the canonical page arrives, while retaining
visible receipt/user projections. A refresh never hides already loaded history.
Content-free queue, response-decision and visible-paint measurements retain that
history request's original trace identity through the existing trace owner.

Opening history shares a bounded transport envelope with optional global
snapshot data. If that snapshot leaves insufficient space, the server returns
`snapshot: null` and `snapshotDeferred: true`, preserving the complete quote and
source locator within the existing total response limit. Null is not an empty
authoritative snapshot: the client retains current collections and requests
one ordinary snapshot refresh separately. A typed history-budget failure or a
successful history response marked `transportTruncated` may
retry only the same local history read once without the snapshot; selection
mutations and provider refresh are never replayed. A single message that exceeds
the full transport budget still fails visibly rather than losing annotations.

An inter-Stream message names its source on its first projected frame. The
accepted receipt of the exact `provider + threadId + clientUserMessageId` owns
the authoritative origin, so the run projection and the local deferred and
receipt cards read it from there while the provider echo has not yet carried the
origin back. The transport envelope is never unwrapped by text shape alone: a
missing, foreign or conflicting origin leaves the literal body, the ordinary
user author and no interstream kind. A later provider enrichment reproduces the
same body, author, kind and origin instead of replacing what is already shown.

The client projection has one reducer. User submissions are keyed by the alias
set `clientUserMessageId + submissionId`; either alias binds the optimistic and
canonical forms without using text, time or display order. Provider turns are
keyed by `provider + threadId + turnId`; item entities additionally include
`itemId + role`. Canonical intake atomically replaces its optimistic projection.
When the client snapshot says the Stream is idle, the exact submission is
rendered immediately as one optimistic conversation card. A durable
`message-intake` ACK keeps that same card visible through dispatch and labels it
`Принято`, never `В очереди`. The durable deferred row with
`clientProjectionIntent=conversation` preserves that placement for normal
`message-intake`, including when its bounded receipt is absent during reload.

When the client snapshot says the Stream is busy, queue and steer submissions
are rendered only by the queue surface above the composer. Durable queued,
dispatching, ambiguous and attention-required forms remain queue-owned until
exact provider acceptance. A new turn requires the exact command identity plus
`runId + turnId`; a steer requires `steered=true` plus the exact target
`turnId`. An active run snapshot is accepted only when `run.turnId` equals
`run.providerStart.turnId` and provider-start state is
`accepted-awaiting-first-event` or `observed`. Optimistic, queue, active and
history projections reuse the same `clientUserMessageId` and cannot create a
second card.

Queue status distinguishes the Hub's own current run from an independently
observed external writer and from uncertain activity. A managed active run is
ordinary automatic after-turn waiting, never "another Codex" or stopped retry.
Only a runnable queued item promises automatic after-turn delivery. A manually
paused card instead states that explicit resume is required, without clearing
the canonical pause or changing dispatch policy.
The deferred-message card has no "В новую задачу" action. Edit, reorder,
pause/resume, explicit steer and cancellation retain their existing applicable
guards; annotations and attachments remain on the original command. Global
Task creation and other clients' existing actions are unchanged.

If admission detects that an apparently idle Stream became busy, its canonical
`task-running` result moves the same logical submission to the queue surface.
An explicit `accepted=false` queued/deferred receipt overrides the original
`clientProjectionIntent=conversation`, even when the receipt omits its reason.
A busy-origin command
with `clientProjectionIntent=queue` remains queue-only if admission later finds
the Stream idle. Attention-required and ambiguous commands remain queue-owned.
Reconciliation never renders both forms and never loses the logical entity.
For a retained legacy exact-target service steer authoritatively known to have
had no provider effect, its attention-required row exposes exact retry and after-turn
queue actions; neither action runs before its own click. The generic current-turn
action is absent from both definite and unknown exact-steer decisions, and the
server rejects a forged generic retarget action. An unknown provider effect
remains fail-closed and does not expose the after-turn conversion.
For a manual OpenCode steer, Hub acknowledgement confirms the durable
reservation for the original run. The queue row owns the input until OpenCode's
exact inbox receipt is durable. That receipt moves the visible input to the
original live turn with the message status "Ждёт применения", without an
acknowledgement toast or queue caption. The existing server queue row still
owns reconciliation. Native application clears the waiting status on the
same message, retaining its client and native IDs, text, annotations,
attachments and submission order. The inbox contains its own exact quote
and source projection, even outside the client's recent-receipt window.
Native proof can update the live message
before durable queue settlement. An unconfirmed dispatch stays in the queue;
when Stop or a proven refusal leaves the input for an explicit decision,
the unapplied live projection disappears and the queue owns it again.
See [ADR-HUB-774](../decisions/ADR-HUB-774-opencode-inbox-projection.md).
The request does not wait for an executing tool or model step. A restart
after the dispatch checkpoint resumes exact readback without sending again.
Ordinary Stream input instead follows MSG-001's current-or-queue transition;
that definite old-turn race does not create an attention-required row. Idle
intake retains its `message-intake` projection and the existing captured
`followUpMode=steer`, so an idle optimistic conversation is not mislabeled as an
explicit after-turn queue request.
Every canonical queue row exposes an explicit cancellation action. The action
removes a waiting or attention-required command only after durable commit; if
dispatch already owns it, the UI reports that cancellation was not confirmed.

Direct ACK, remote-result reconciliation and snapshot reconciliation use the
same classifier. Receipt snapshots are bounded. A durable waiting command with
an explicit non-`message-intake` conflict restores the queue after its receipt
leaves the window, ahead of its original client projection intent. Otherwise
the durable explicit projection intent restores the chosen surface.
An explicit queued/deferred receipt with a non-`message-intake` conflict also
overrides conversation intent when Hub has accepted durable storage
(`accepted=true`) but the provider has not accepted the input. In particular,
`runtime-restart` remains queue-owned and visibly says it awaits Hub restart,
both on the direct ACK and after snapshot/reload or receipt eviction. This is
not provider preparation or running, and does not relax the restart barrier.
A scheduled restart alone emits no such admission barrier: ordinary input keeps
its normal intake/steer/queue semantics. The restart explanation applies to the
actual stopping/cutover fence (ADR-0127), never to the pending request alone.
Once a new runtime opens admission, an inherited restart reason projects as
ordinary queue backlog. It still owns the queue surface under the original
message ID, including when the composer originally chose conversation
projection. See ADR-HUB-799.
Legacy rows without that field use exact `conflictKind=message-intake` only as a
temporary compatibility boundary; remove it after every retained active command
has an explicit projection intent. Text, time and display order cannot choose
the surface or promote a command into history.
The server applies a receipt only to a user item that already carries its exact
`clientUserMessageId`; receipt count or ordinal position never supplies identity.
Service-only attachment wrappers such as `<image ...>` are removed from both the
main text and annotation request while the attachment object remains visible.
Server-side live, durable, rollout and completion merges share one ownership
rule: accepted payload and origin win for an exact `clientUserMessageId`, while
provider metadata may enrich that same entity. Provider item IDs and generated
ID shapes never establish occurrence identity: colliding, identity-free and
identical provider occurrences remain separate in mixed and migrated turns.
An internal source occurrence coordinate may suppress replay of that exact
observation, but it never adopts a Hub command identity.

History and Journal search documents are independent projections. Rebuilding a
turn's History-owned documents cannot delete or overwrite Journal-owned
documents, and repeated reopen/recovery preserves the same source groups.

A receipt without `streamId` reconciles only when its exact provider and Thread
identify one current snapshot Task. Missing or ambiguous bindings do not change
any outgoing message. A later canonical receipt removes the local unknown-send
retry action and cannot be downgraded by a late failure of the original request.
An unconfirmed local submission remains on the queue-management surface, clearly
labelled as not acknowledged by Hub. While its original request is retained in
the current page, explicit retry reuses its command identity and frozen wire
parameters; changes in model selection or Stream occupancy do not rewrite that
request. Refresh never triggers that retry automatically. This retained request
does not introduce a second durable command store or promise reload recovery.
An exact local preparation cancellation before transport begins is a known
non-submission, not a transport timeout, and may restore the unchanged draft
through the existing composer recovery owner.

Composer pending sends are scoped to their exact current Task identity. A paused
upload or unresolved send keeps that Task fenced against duplicate submission,
but cannot disable another Stream's composer. Independent sends retain separate
original requests and drafts; a late completion releases only its matching
request and Task. Every unresolved send still retains its attachment bytes and
blocks managed runtime reload. Switching Streams never resumes, cancels or
replays an upload or message.

Composer recovery uses the same exact `clientUserMessageId`. A transport timeout
or connection loss leaves the cleared composer unchanged and shows the command
as `unknown` while snapshot reconciliation is pending. Only an authoritative
rejection without durable receipt, deferred-input or run evidence may restore
the submitted payload. Such a restored draft persists its exact request
identity, exact payload fingerprint and bounded local re-uploadable attachment
bytes; temporary transport paths are never persisted or reused. A versioned
Blob reference may instead bind byte length, immutable file metadata and the
ordered SHA-256 part manifest in IndexedDB (MSG-002, ADR-0037). Its bytes must be
durably written and verified before recovery is granted, and asynchronously
hydrated and verified before the existing recovery epoch/fingerprint gate.
A Promise is never interpreted as successful synchronous persistence. On reload the
client reconstructs retry identity only when the complete recovered payload
matches that fingerprint. Re-uploadable attachment evidence is accepted only
after strict base64 decode/canonical round-trip, exact declared-byte-length and
bounded canonical name/MIME validation; malformed metadata or bytes invalidate
the whole recovery identity. The persistence owner constructs the exact serialized
candidate first and grants durable recovery only when its canonical fingerprint
still equals the submitted payload; truncation, normalization, count or storage
bounds may not silently weaken this check. Every committed composer mutation
(text, attachment, Task reference, response annotation or programmatic edit)
advances an irreversible Task-scoped edit revision and invalidates the old
identity. Eligible attachment reads fence their exact Task before yielding.
Attachment preparation is additive: callbacks append to the latest draft under
the captured live Task identity, generation and destructive-operation fence,
so typing or another paste cannot silently discard selected files or resurrect
old text. Send, clear, attachment removal, draft replacement and Task rebinding
invalidate pending additions. Annotation callbacks retain the exact captured
revision rule. Refused/no-op file selections, duplicate annotations
and hash failures do not advance the revision. Later accepted or rejected
evidence from an older revision cannot clear or replace the edited composition,
and receipt evidence without one exact current provider/Thread/Stream identity
cannot complete any composer send.
Local file preparation does not await upload capabilities. The draft retains at
most eight files, 256 MiB per file and 512 MiB total; the negotiated server limits
are checked before upload/send (MSG-002). Pending preparation blocks managed
reload until its bytes are committed or discarded. See ADR-0074.
The selected draft shows bounded temporary file previews while preparation is
pending. These previews are labelled as preparation, are cancellable, and are
excluded from serialized/sendable attachments. Send waits for that draft's
pending preparation or explicit cancellation; another Stream's preparation
cannot block it. Settling or invalidating the operation releases its preview URL.
Preparation failure retains the original selected files and their previews in
the live draft with an explicit retry action. Retry repeats only failed work,
keeps its upload identity and does not admit a message. Successful siblings are
not discarded because another file failed. Unresolved preparation still blocks
send and managed reload until successful preparation or explicit removal.
If retained bytes outlive a transport receipt, explicit send/resume may recover
under MSG-002 with one saved fresh transport attempt, preserving the logical
attachment and request identities, text and sibling files. Recovery is visible;
an expired session is never extended. A preview without original bytes cannot
claim recovery after reload. Receipt uncertainty cannot admit another message.
An explicit retry of the unchanged restored payload reuses the original request
identity and uploads recovered attachments again. If browser privacy or quota
policy, serialization normalization or a configured bound prevents exact atomic
persistence, the client reports that recovery will not survive reload, retains
the complete in-memory payload for the current page, persists no partial recovery
identity and blocks managed runtime reload until the composition is sent or
explicitly edited into independently persistable state. Recovery invalidation is
also recorded as a bounded monotonic epoch in an independent IndexedDB store
before stale local draft data can be trusted again. That authority survives cold
WebView recreation and is compared before any localStorage recovery identity is
restored; Task deletion advances the same epoch, so recreating an identical Task
identity cannot inherit the deleted draft. If the independent authority cannot
be read or advanced, no stored retry identity is trusted, the current page stays
fenced, managed reload remains blocked and the UI warns once. The client never
claims that stale local bytes were durably erased when either store rejects its
write. Initial snapshot acceptance is reconciled only after this recovery read
and restore barrier completes. Snapshot completion deduplication cannot consume
that evidence before a persisted retry identity becomes visible, and a late
restore cannot replace a composition already edited in the current page.

Terminal states are absorbing. For one provider-turn identity, a committed
`terminalRevision` wins over every late active/progress/reconnect observation;
lower or duplicate revisions cannot revive the turn. A known positive revision
also absorbs later legacy revision `0`, while a positive revision may upgrade
legacy revision `0`. At the same revision, the durable canonical projection wins
over a temporary terminal overlay; a higher overlay revision still wins over
older durable history. `unknown` is a distinct state and is never projected as active.
The live card and Stream/composer running state use that same exact terminal
fence: canonical terminal history cannot be revived by a later raw active
snapshot for its provider/Thread/turn. A snapshot final reference requires a
positive safe-integer revision before it absorbs a run; a foreign or missing
identity and revision `0` alone do not prove terminal state. A new exact turn
remains active even while the previous turn's final is visible.
The client considers final content caught up only on exact text equality for the
exact provider turn. Prefix equality never proves that a complete final was
rendered and cannot stop history refresh or remove a completion overlay.
Canonical ordering follows durable provider sequence without rewriting user
chronology. Durable intake owns immutable `submittedAt`, which remains the
displayed `time` through queued, active and completed projections. Provider
dispatch owns the separate `startedAt`. While live and paged projections are
mixed, ordering across turns uses the exact root's provider start as a lower
bound. A prior terminal answer precedes the new turn at an equal boundary on
the same provider Thread. If both turns start and end in one clock tick,
retain the observed same-Thread terminal sequence as history replaces either
overlay. Both full snapshots and compact snapshots with exact final identity
can establish this sequence. The answer body is required to create a new
snapshot overlay. Two confirmed history positions take precedence. Intake
times never establish provider execution order.
Intra-turn placement and displayed timestamps keep
their original evidence. Legacy rows without `submittedAt` fall
back to the existing user-message time. Only the root user message may then
fall back to provider start. A steer never inherits the parent turn's start or
submission time: its exact receipt supplies intake time, or its own timestamp
is used; if neither exists, its time remains unknown until enriched.

Unlabelled fenced blocks are treated as prose-oriented preformatted text and
wrap inside the message column without horizontal page movement. Fences with an
explicit language preserve code whitespace and may scroll horizontally. Both
presentations copy the original unmodified block text.

Complete Markdown `details/summary` blocks render as native disclosures, closed
by default, in both historical and new messages. This is a constrained Markdown
extension, not raw HTML: the opening details tag begins a line; its initial
summary may share that line or span subsequent lines. The closing details tag
occupies its own line, except for a compact block entirely on one line. Nested
blocks are supported to depth 32; malformed or unsupported forms remain literal.
Source attributes, including `open`, are ignored. Summary text and body use the
existing safe Markdown/link renderer; fenced and inline code preserve literal
tags. Paragraphs, lists and code stay within the message column. Native keyboard
and pointer disclosure controls remain available. Unchanged block occurrences
retain their open state when the same keyed message is refreshed or receives
additional text; disclosure content never establishes message identity.

## Journal hierarchy

Collapsed Journal groups show resource totals only. In date, week and month
groupings, expanding a group keeps the Workspace selector on the left and shows
the selected Workspace's Streams on the right. In `workspace` grouping the
outer group already identifies the Workspace, so its expanded body does not
repeat a Workspace selector: it shows that Workspace's Streams with the
Workspace profile alongside them. Turn shells remain inside their Stream. The
Workspace selector always shows turn count, included spend and duration with
each metric's share of the current temporal scope. Every nested Stream shows
the same three metrics with their shares of the selected Workspace. These
resource shares remain visible for selected and unselected Workspace cards. The
user may disable Stream nesting for date, week and month groupings through the
Journal setting without changing persisted usage facts. Streams are ordered by the
currently included credit total descending, with stable recency and identity
ties. Disabling Claude usage excludes Claude credits from headers, group totals
and ordering while retaining Claude turns and their duration as journal facts.
The account-usage panel always includes every provider and is not filtered by
the Journal and statistics `includeClaudeUsage` presentation setting.
Opening a group, Stream and turn are separate lazy actions; a collapsed group
does not materialize turn DOM. In `stream` mode the first Stream retains the
established default-open overview, profile and task-profile presentation; only
that Stream's first turn-shell page, its exact aggregate profile across every
represented provider and a bounded aggregate-only cohort of comparable visible
Streams are fetched. The requested Stream is retained even when it falls outside
the bounded peer cohort. The cohort supplies a real cross-Stream profile baseline
without fetching another Stream's turn shells or bodies. Every other Stream
remains collapsed and resource-only until explicitly opened.

## Legacy chronology

Legacy turns without a timestamp keep their durable provider position relative
to adjacent turns across SQLite pagination, provider hydration, reconnect,
journal overlay and reload. Their missing time remains `null`; a read model never
replaces it with the observation time or uses text/time as entity identity.

## Operation kinds

A startup operation the server marks as background runs outside the startup
barrier and does not gate the interface. Its `pending`, `running` or `failed`
state is not the current stage and is not a startup failure, so it never returns
an already ready interface to the blocking startup screen. The operation keeps
its own state and error text in the projected stage list and in server
diagnostics. Mandatory startup failures, restart and lost-connection states keep
their existing behaviour, and the flag comes only from the operation owner —
never from an operation name.

Completed context rotation is projected from the source Thread's retained
compaction operation, independently of whether the client observed a head change.
Its system marker is keyed by Stream, provider, source Thread and operation ID,
placed after the source answer and restored on first snapshot and reload without
creating a user turn. The bound target Thread and completion time are recorded
after successful catalog binding. Readiness is the fresh `idle` readback of the
exact target after creation and item injection, with no generated model turn.
A live Stream representative follows its highest durable Thread position before
historical selection or retained running state. Stream-only Desktop navigation
uses the catalog owner's current binding, independently of catalog ordering;
an explicit retained provider/Thread reference selects that exact catalog entry.
Stream history responses use that same highest attached lineage position for
their envelope, even when the retained catalog lists an older Thread first.
Historical items keep their own provider/Thread identities. A missing current
catalog entry cannot silently substitute an older envelope. The existing history
trace reports response-binding admission separately from request freshness and
visible paint, under the original history request ID.
A historical turn route retains its exact history page while the head evolves.
Selecting the Stream explicitly resumes head-history navigation. Retained links
whose Thread no longer has a catalog entry still resolve through their owning
Stream lineage; the exact historical turn body remains provider/Thread scoped.
A rotation that stopped before switching produces no completed rotation marker.
Percentages name their historical stage. The post-compaction estimate is shown
with an explicit estimated label only when bound to that exact compaction and
turn by a fresh timestamp at or after its boundary. Exact pre-compaction values
keep their own meaning. A missing stage value stays unknown. No post-transfer
measurement is generated or inferred from current target usage.
Legacy `rotated: true` operations without target metadata retain a generic
rotation marker without guessing a target or its context percentage. The existing
live transition observer remains a compatibility path only when no retained
rotation operation is available; remove that path when all supported providers
and retained rotations expose such operations. An unchanged snapshot does not
rewrite the maintenance cache or accumulate discarded older events.

Every live projection has an explicit `operationKind`. Only `user-turn` may
produce user-visible running state. `compaction` and `maintenance` may have
system presentation but cannot create or revive a user-turn card. Prompt and
final-answer text never classifies a turn as internal, including the retired
context-measurement marker. A pre-retirement Codex probe with the generated
reserved `agent-hub-context-probe:<UUID>` provider `client_id` is the sole
historical exception: its exact turn is removed from user history and a saved
last-message overlay only for that same turn. Its original provider start/end
times remain on the accounting record; a later observation timestamp cannot
make it a new user message. Missing or conflicting identity stays visible.
A current compaction with an unknown outcome has a dedicated system marker,
`Статус свёртки неизвестен`, keyed by its exact maintenance operation identity.
Legacy timeout state has the same unknown presentation, never a failed or
running claim. A later confirmed completion replaces that exact marker. An
active system marker does not require a provider turn ID before acceptance.
Automatic post-turn preparation has its own system marker and context label,
derived from the current maintenance reservation even if the previous compaction
is already completed. Stop is available during cancellable preparation; the
client does not invent a running user turn to expose that action.
A task snapshot with no active run is authoritative after any available
completion has been promoted: it removes the cached live card and
live-user projection even when the previous card was a valid `user-turn`.
Queued inputs remain represented by the queue surface and cannot keep a drained
run card alive while waiting for, or after completing, later turns.

`Изменить` on a queued or paused input never opens a second editor. It returns
the complete source draft to the main composer through the composer state
owner, including editable user text, locally materialized files, exact Task
references and their intents, response annotations and the opaque
inter-Stream-origin transfer identity. Any existing composer text, file, Task
reference or annotation blocks the operation with an explicit message and does
not mutate queue state. A composer revision compare-and-swap prevents a user
edit made during attachment loading from being overwritten. A failed durable
queue removal rolls back only an unchanged transferred draft; an unknown
removal outcome is reconciled from the authoritative snapshot and never causes
an automatic second removal. Queue removal and its committed transfer grant are
persisted in one runtime snapshot. The grant is bound to the exact provider,
Thread and Stream, expires with the deferred-input retention window, and keeps
the original attachment-cleanup obligation. Before receipt admission or a
provider effect, one exact client message identity claims the grant through a
durable serialized write; persistence failure prevents the effect and a
different identity fails closed. After a restart, only that same identity may
reconcile the grant with its durable receipt. An authoritative missing receipt
means the durable claim stopped before admission and lets only that same
identity resume without deleting its source attachments. Provider acceptance
is a separate durable state; only that state makes source-file cleanup
eligible, and an interrupted cleanup is retried after restart. Foreign client
identities and expired grants fail closed without a second provider effect.
Inter-Stream authority is restored only from the deferred
item's durable `messageOrigin`. Envelope-shaped user text without matching
durable origin remains visible user text and cannot supply Workspace, Stream,
provider, Thread or request identity.

## Read protocol

The snapshot exposes the latest final by `provider + threadId + turnId + revision`.
Clients that request a ready-answer summary receive the chronological head and
tail, latest unread direct and failed answers, a count and a version. They
request the chronological queue in separate addressed pages. Older clients
receive the chronological queue in the snapshot. See
[ADR-HUB-765](../decisions/ADR-HUB-765-ready-answer-summary.md).
Choosing a queued answer opens its exact
card. Failure status and its allowlisted reason come from the compact metadata
for that same revision. A newer revision without a public reason carries no
reason from its predecessor. The exact selection then
sends `mark-task-read` for that entry. A direct answer button shows the first line of its answer as plain text, falling back to `Ответ готов` when no title is available. Inter-Stream entries retain `Межпоточный ответ`. The ready index carries a bounded title prefix for each direct answer revision. Existing index entries acquire their titles in background recovery after Ready. An explicit click on the tail button («Вниз» or «Ход идёт») opens
the tail and acknowledges the last queued answer observed at that click, including in an idle Thread. In manual mode scrolling preserves the cursor. In automatic mode (the default) the visible end of a rendered exact queued answer acknowledges through that revision only in the focused, visible document. The single-chat view acknowledges only the locally selected Stream. An explicitly opened multi-column view can acknowledge an answer in a visible column. When focus returns, the client checks the current viewport again. Returning with queued answers restores the saved message and offset even when the reader left near the old tail. The server compares
the requested revision with the exact queue entry before advancing the account cursor;
stale requests are rejected with the newer identity and retries are idempotent.
The same canonical projection runs before snapshot versioning for both full
snapshots and protocol 4 conversation deltas. Final revisions and read-cursor
changes participate in collection hashes; unchanged snapshots reuse the existing
revision cache without re-projecting conversations.
An open browser client and the VS Code Hub panel announce newly observed ready
answers from this projection, including the selected conversation and background
updates. The initial snapshot establishes a silent baseline. Repeated snapshots
of the same provider, Thread, turn and revision do not repeat the notice.
Notification delivery leaves the read cursor unchanged. The browser requests
system notification permission from its settings and plays the Hub chime when
audio playback is allowed. VS Code displays the notice through the extension.
Client preferences enable notifications, direct replies and questions by default.
Interstream-only finals are opt-in. Pending question identities and exact finals
are observed even while disabled, so changing preferences does not replay them.
Ocean supplies a distinct sound for each event, including for profiles with a
previously saved sound set. Volume controls sound independently of the system notification switch.
The notification card keeps its master switch outside the initially collapsed
"Подробно" disclosure. The user may open or close it independently of that
switch. While notifications are disabled, the disclosed settings show their
saved values with editing and the browser permission action disabled.
Re-enabling restores editing with the same values. Browser permission status
still follows the browser's capability and current permission.
See [ADR-HUB-711](../decisions/ADR-HUB-711-settings-layout.md) and
[ADR-HUB-634](../decisions/ADR-HUB-634-notification-settings.md). Volume zero mutes the browser
notice and WAV while retaining visual delivery. The browser may use the system
sound when positive-volume WAV playback is unavailable.
For legacy snapshots without the ready-answer collection, acknowledgement is emitted only
after `applyOpened` rendered a terminal card with the same exact identity and
revision. Startup snapshot-before-history therefore cannot clear unread state.
The existing opened-history evidence is rechecked after paint with the same
selected chat, visible document and exact rendered terminal identity. Returning
to a visible document or rendering an already-opened history retries an
unconfirmed acknowledgement with its original operation ID; it never invents
read evidence from a click or snapshot. Pending and retry entries remain
single-flight and retain that ID while their exact final is current in the
canonical conversation collection; a fixed-capacity eviction cannot discard
unresolved operations. Removing a conversation or replacing its final retires
that entry through the same snapshot owner; an absent final reference in an
otherwise current conversation does not prove replacement. The current criterion is rendering in
the selected visible chat, not scrolling the whole final into the viewport.
Viewport intersection is measured separately and does not redefine that rule.
After the existing paint check, that exact final is visually read in this
document even while the durable write is in flight. The existing retry
retains the same operation ID and a different final stays eligible for its
own unread marker.
A confirmed server cursor from the acknowledgement or the additive content-free
`readCursor` snapshot tuple is mirrored only as a client projection. Full and
delta snapshots cannot revive an answer covered by that cursor, and a newer
final remains unread. A delayed acknowledgement updates both marker surfaces
only through the current exact final projection; it cannot clear a newer final
or downgrade an active run. The server account cursor remains the sole durable
owner; a new document recovers its state through the ordinary snapshot.
The original acknowledgement ID correlates render/paint, control transport,
final resolution, cursor queue wait/write/contention, confirmed receipt and
after-paint marker state on tabs/cards. These bounded content-free observations
are diagnostic, not additional read authority.
The persisted cursor is monotonic even when an older request finishes last.
Within the exact provider/Thread/turn identity, revision orders reads before
completion timestamps: enrichment of the timestamp cannot resurrect the same
read revision or cover an unseen higher revision. A lower revision cannot replace
a higher one even with a later timestamp; a higher revision may advance its own
turn despite an earlier timestamp. Across different turns, `answerAtMs` retains
the existing chronology and exact `turnId` breaks equal-millisecond ties.
The browser mirrors that same ordering only for server-confirmed receipts.
No new cursor table, timestamp rewrite or background reconciliation is introduced
(ADR-0112). Existing legacy-revision migration guards remain narrowly scoped.
Cached history may be returned with the open response, but provider/history
hydration starts strictly as background work and is never awaited by mark-read.
The read owner resolves that exact catalog (or still-selected transient) Thread
and its saved final without building the full conversation/board/telemetry/server
snapshot. A supplied Stream must match the same identity. Account resolution,
final revision comparison, cursor serialization and durable receipt remain on
their existing owners; no cached final or receipt grants read authority.

An unrelated global snapshot advance does not invalidate a first canonical
latest history page. The client may display that page while refusing its stale
embedded snapshot only when the runtime, current Stream/provider/Thread and
latest terminal revision still match exactly, the complete page ends at its
reported total, and no canonical or focused window exists yet. Navigation and
history-generation fences still apply. An existing page, explicit older-page
intent, changed binding or newer final cannot be replaced through this path.
Receiving a page preserves the queue. An explicit answer click verifies the rendered final before acknowledgement.

## Migration guards

- Pre-UI-001 terminal records without `terminalRevision` are projected as
  revision `1` and carry `migrationGuard=legacy-terminal-revision`. Remove this
  after one supported release has rewritten every retained terminal record.
- Pre-UI-001 live/message records without `operationKind` retain generic
  lifecycle projection rules. Marker-shaped text remains ordinary history.
  Only a provider-sourced generated reserved probe `client_id` may suppress
  the exact historical probe turn; other client IDs never classify maintenance.
- A retained pre-origin MCP message may recover inter-Stream provenance only by
  exact `mcp:<requestId>` lookup of a successful audited
  `hub_stream_message_send`, `hub_task_start` or `hub_task_reassign` operation.
  Recovery compares stable Workspace, Stream, provider, source Thread and
  request IDs; mutable display names and model are descriptive metadata, while
  any stable conflict fails closed. The successful audit also carries the
  immutable MCP arguments hash and a pre-delivery SHA-256 boundary over the
  exact stable origin plus body; a matching request ID with substituted content
  remains literal. Ordinary ingress cannot mint this reserved command namespace.
  Its source Workspace and Stream are rendered with the explicit service marker
  `Служебное`; text, time and display order are never attribution evidence.
  Live, reconnect and delayed history frames apply the same exact identity
  before rendering: a verified transport envelope is never exposed, while an
  envelope-shaped literal with no matching durable/audited identity remains
  ordinary readable user content.
  Remove this read-only guard after every retained MCP message carries durable
  `messageOrigin`. Rows without both durable origin and exact successful audit
  evidence remain unattributed rather than receiving a guessed backfill.
- Response annotations created before source-locator version `1` remain readable
  and jump only to their annotation card. This guard is removed only if a future
  authoritative provider export supplies exact item and range identity; local
  text matching is not a migration path.

A successful health response with authoritative `ready=true` opens the working
interface even when an optional integration failed. Failed integrations remain
in a separate non-blocking diagnostic with the existing generation-fenced retry.
A slow or failed health read after readiness does not reopen the startup overlay;
the connection owner retains its own diagnostic. An authoritative `ready=false`
response still opens startup, including a replacement runtime with no stage
metadata yet. A queued restart request alone does not prove replacement began.

A delayed or failed health read during one startup retains its last confirmed
stage list, counts and elapsed observation, explicitly labelled stale. It never
presents the cached stage as fresh progress. One single-flight polling owner
coalesces timer/event refreshes; restart/page disposal invalidate old requests
and late responses cannot replace a newer confirmed startup generation. A real
replacement wait does not inherit the old process's stages. See ADR-0138.

## Chat task lists and Dashboard order

The chat rail projects the selected Workspace's Task order into two lists.
With the Stream section expanded, its list contains Tasks bound to the selected
Stream and the Workspace list contains the remaining Tasks. When the Stream
section is collapsed, the Workspace list shows every eligible Task in that
Workspace once, in the same order (ADR-HUB-615). Each header collapses its own
section. The browser saves each section's collapsed state separately for each
Workspace. All Streams of a Workspace use those preferences, including after
a reload. Sections start expanded where no Workspace preference has been set.
The separator divides the available space equally by default and stores the
user's share by Workspace in browser storage. Switching Streams or collapsing
a section preserves the share. Each list scrolls within its allocated space.

New cards enter their Dashboard location at the top. All active Task views use
the same persisted `boardOrder` within each location. A drop in a filtered
list repositions the Task against an exact card in that order. Reordering
within a location preserves Stream ownership. A move to another location
retains the existing rules for placement and Stream reassignment. Existing
lists that already depart from their old chronological order keep that
order. Lists still in the old default switch to newest first on upgrade.
Tasks with the same creation timestamp retain their prior relative order.

## Task operation result projection

A durable Task admission is pending, not a successful status/update/cleanup.
The shipped client reads the exact original ID/hash through the existing Task
read control until canonical success, failure, explicit UNKNOWN or stopped
disposition. Read reconnection never repeats the mutation. Existing Task pending
controls and the independent cancellation action remain available; success toast
and final snapshot follow canonical success only. Preview/confirmation keep
their existing token and separate explicit command identities. A transport ACK
is recorded once even if later work fails. A lost worker observation does not
become fabricated failure, NO_EFFECT or permission to replay.
When Delete has removed the card and the original receipt is still settling,
the exact read returns that pending receipt with an absent card. The client
continues following the original ID through its terminal outcome (ADR-HUB-741).

## Workspace file download authority

Loopback host detection is a surface hint, not protected local authorization.
After the existing session bootstrap resolves, browser file saving checks the
existing local-session owner. A confirmed protected local session keeps direct
Workspace file access; a paired browser without that proof uses the existing
single-use transfer ticket, including on localhost. VS Code retains its native
bridge. Expected absence of the local cookie must not force renewal of an
otherwise valid trusted-device session. Unknown session/network failures and file/path rejections are surfaced,
not retried as a different file request. Runtime reveal remains first; only its
explicit unavailable result permits the existing paired File Bridge fallback.
Server authentication priority, roots/realpath guards and file bytes are unchanged.

## Cold chat read and ordered selection

A cold tab selection starts its exact local history read independently of the
ordered selection command. The first canonical page may render while selection
confirmation is pending. Original navigation generation, current Stream/provider/
Thread identity, runtime/snapshot freshness and exact final revision fence that
early render. A later selection reply cannot replace a newer navigation.

The selection owner may return `snapshotDeferred=true` when `deferSnapshot=true`
was requested, after its binding activation succeeds. Its ordinary snapshot read
then runs through the existing refresh path. Activation failure still fails that
command. Other callers receive the ordinary selection snapshot.

Canonical history supplies the complete last request and final response. Existing
history pages, older-page cursors, retained windows and exact navigation provide
the rest of the conversation. The cold tab requests the latest 30 visible turns
from the canonical chat history. The page cursor includes older turns omitted
to fit the transport budget. When newer requests would displace the known
final, the first page can end at that exchange. Its actual bounds are returned,
and the post-paint refresh loads newer turns. Selection, identity, exact final revision and
freshness guards still apply. First and subsequent latest-page reads render
already committed history while missing-turn recovery is pending.
When recovery is deferred, older-page requests use the refreshed cursor;
recovery can insert a missing turn before the provisional one. The existing
post-paint refresh retains the reading position. After the durable recovery,
only a fresh read matching the active Thread may replace that provisional page.
See ADR-HUB-536 and ADR-HUB-619.
The same rendered-final and durable read-cursor owner clears Ready on both
tabs and activity cards. See ADR-HUB-427 and ADR-HUB-517.
## Task attachment and retired Spark actions (ADR-HUB-434)

Attaching a Dashboard Task keeps the visible composer reference, draft,
remove/send behavior and error feedback without a redundant success toast.
New Spark selection and Task retry controls/routing are removed. Historical
Spark messages, Task records and accounting remain readable; ordinary available
model actions are preserved. There is no replacement setting or silent model
substitution. The provider owner also refuses new Spark dispatch.

## Stream status and explicit read actions

The two eye controls beside the activity heading acknowledge the exact displayed
ready identities on explicit user action. One selects finals of purely
inter-Stream turns and the other selects ready finals across origins. Both use the
existing account-scoped read cursor and exact-revision receipt. The inter-Stream
control skips a Thread with an unread failure and its cursor write rechecks for
failures in the transaction. The clear-all control can acknowledge those failures.
Pending questions retain their independent state
when the cursor advances. See [ADR-HUB-795](../decisions/ADR-HUB-795-protect-stream-attention.md).
Opening the current queue leaves it intact. A newer revision retains its own marker.

A confirmed failed turn shows "Ошибка" in live chat and retained history.
Show its exact provider diagnostic when available: a recognized localized
reason or the safe diagnostic from the same terminal revision. When there
is no diagnostic, the status stands on its own. See
[ADR-HUB-772](../decisions/ADR-HUB-772-turn-failure-details.md).
The existing chat projection keeps commentary with its source phase.
Stream cards show running, compaction, unread final, unread failed turn and
outstanding question independently. The question marker is a speech bubble
with a question mark, and the failure marker is a circle with a cross.
Both have accessible names. See [ADR-HUB-760](../decisions/ADR-HUB-760-stream-attention-icons.md).
Failure notifications honor the corresponding
reply preferences. The static and dynamic modes share their geometry. Explicitly
selecting Dynamic animates the running frame of Stream and Workspace cards even
when the system requests reduced motion. Static leaves the frame still, and the
default follows the system preference until the user makes a choice. Maintenance,
answer arrival and background motion keep their own reduced-motion policies.
A verified inter-Stream root stays dotted only while every accepted user input
in that turn has inter-Stream origin. Legacy finals without this evidence use
the ordinary stroke. See ADR-HUB-420 and ADR-HUB-698.

An unread direct final takes priority over later inter-Stream-only finals in the
same Thread. One retained final identity and the account cursor determine the
stroke. The queue remains chronological across answer origins. Explicit clear-all
targets the observed newest entry. See ADR-HUB-534.


## Whole-message reply (ADR-HUB-134)

The first ghost message action starts a reply without selecting text or sending.
One whole-body reply context is stored by the existing composer annotation/draft
owner, alongside independent selected quotes. Replacing/cancelling it preserves
typed text, attachments and references. The compact two-line plain-text preview
is directly before composer-main; its source button and separate cancel button
never expose the full source in titles/accessibility labels. Reply-only is not
sendable. An invalid/foreign restored scope is visible and blocks sending until
explicit cancel/reselection. Stream switching restores only its own draft.

Version-3 locators bind Workspace/Stream and the existing exact message identity
plus canonical body hash. They do not claim a rendered selection range. Exact
source reveal checks body hash and current navigation before focus/highlight.
A delayed capture cannot write another Stream, erase typing or restore cancelled
context. The existing selected-fragment action remains independent.


The whole-message reply's retained context is explicitly a bounded bodyPrefix
with original UTF-16 bodyLength and isTruncated; preview/source navigation do
not substitute that prefix for the original. Queue/history labels identify it
as a reply context, preserving existing card primitives and selected-quote labels.
Source CTA still verifies the full original hash. The canonical codec produces
prompt plus structured context together; literal envelope markers survive JSON
and parser round trip. The pre-send budget never edits typed text or selected
quotes and fails visibly if even the exact locator cannot fit.

Optimistic, local-only, unconfirmed and intake-rejected user projections expose
no Reply action. A captured source that becomes invalid retains the preview with
its existing refusal label, disabled source control and active Cancel. It never
silently drops context, selected quotes, text or attachments. Send captures the
existing Task/draft generation, proves the durable source through read-only
history and rechecks scope, source and generation before its first effect.
The transport repeats source proof immediately before its command after asynchronous
attachment preparation; pre-command refusal uses existing draft rejection recovery.
An uncertain same-ID retry keeps its original uncertain outcome and frozen payload.
Source navigation loads only the retained exact turn and verifies its full body
and identity before materializing/focusing the requested projection.

A standalone closing response-annotations marker, literal request heading or
unframed prose/fenced example is ordinary user text. Protocol projection requires
a leading legacy opening container or generated service heading before its paired
opening/closing frame. A damaged intentional frame may retain its historical
request-only presentation, but cannot supply an item or source locator.
