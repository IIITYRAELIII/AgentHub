# Recurring Agent Hub errors

Use this registry when changing Agent Hub. Find the entry that matches the
affected boundary, then use its check to verify the fix. Keep the R-numbers
stable so reviews can refer to the same lesson. Add a pattern after independent
occurrences establish the mechanism. Keep private evidence in the local audit
and describe the mechanism here using synthetic examples.

- [Delivery and queues](#delivery-and-queues)
- [Projection, history and interface](#projection-history-and-interface)
- [Persistence, timing and execution](#persistence-timing-and-execution)
- [Git, release and installation](#git-release-and-installation)
- [Verification and tooling](#verification-and-tooling)

## Delivery and queues

### R02. An old turn keeps the queue busy
Remove old-turn recovery from startup, retries and observers. The local execution
owner retires its binding before freeing the lane and preserves history, receipts,
attachments and queued input. An independently live foreign turn stays with its
owner and is never adopted or terminated automatically. Test a cold start with
an unavailable old turn and a live foreign turn. Verify that new input proceeds
without replay or a fabricated provider result. A confirmed cancellation can
leave a private provider server unable to answer even a fresh read. Check the
next turn in the same session with durable history intact. Recover the private
server only while its execution slots are idle and before the next dispatch.
An adapter can refuse an attachment after Hub admits a run, before it sends
the provider request. Verify the rejected input and its attachment stay
available, the next input can run, and an ambiguous provider reply still
holds its original lane.

### R03. Intake, provider acceptance and rendering are conflated
Keep the Hub receipt, provider acceptance and display as separate facts. Reconcile
a lost receipt by its original ID. Test acceptance before the intake acknowledgement,
a late acknowledgement, a render failure and reload without a revived queue card.
The first successful read after an ordinary send can still be idle. Give the
selected unresolved command a bounded follow-up in the existing snapshot
scheduler. Keep that deadline and owner after a transient snapshot read failure.
Do not mark the turn running from intake. Test an early idle snapshot followed by
a gateway failure and real acceptance, and an intentionally waiting command that
keeps ordinary polling. Link the follow-up read and visible outcome to the original ID.

An applied live response can remain outside the visible chat, even when the
turn is active. Check both returning from Dashboard and scrolling to the live
text with the snapshot held. Expect no successful paint before actual
visibility and one success for the exact command and run afterwards.

### R04. Context maintenance overtakes user input
Coordinate maintenance and admission using the same Thread and exact user turn.
Exercise completion, compaction or rotation, then dispatch, with a lost response
between stages. Verify that the original input is neither lost nor replayed.

### R05. Dispatch uses the wrong mode, order or steer target
Preserve the chosen delivery mode and resolve the current turn at dispatch.
Check a paused FIFO head, a steer behind a queued next turn, and a target change.
Retain the original request ID when the new target is unavailable.
On an exact queue-steer acceptance or definite refusal, update the original
card immediately and reconcile the rest through the existing snapshot owner.
Keep the ambiguous-result path fenced and test both settled outcomes with
snapshot held. Preserve the original trace ID or link it to the shared read
when the scheduler coalesces, replaces a stale reply or resets a delta baseline.
A pending attempt must not look like provider acceptance.

### R07. Message identity or origin disappears
Carry client, submission and provider item IDs through parsing, storage and
rendering. Establish origin from verified durable metadata before normalizing
text. Leave textual envelopes without proof literal and keep empty provider
item IDs out of shared identity keys. Test identical messages with different
IDs, missing item IDs, cross-Stream and native input, attachments and cold reload.
Codex rollout can complete a running command between a user response item and
its UserMessage completion. Check the original occurrence through an append and
a cold read. Only a known CommandExecution completion may bridge continuous
ordinals in the same turn and source. Test unknown events, a missing ordinal,
and two separate equal inputs. Keep the same occurrence when the client ID
arrives so an active history page can retire its earlier unkeyed row at the
same time as the live view. A stale echo can retire only its own occurrence in
that turn, including when a separate input reuses the provider item ID.
A live read can also end before a directly adjacent UserMessage completion.
Keep the still-pairable unkeyed response in the rollout cache, and report the
live user projection as incremental while that occurrence is withheld. Check
the frame between both records with the Hub command already visible. After a
sequence break, on a full historical read or when the source stops being fresh,
keep the independent occurrence visible. Freshness does not establish a terminal
outcome or change the stored occurrence identity.
Repair already persisted terminal projections through the history owner.
The exact terminal ledger command and the rollout's matching source occurrence
must agree in both the retained page and the original terminal. Keep the
original terminal intact. Test replay and reload with a second identical input
that reuses the native item ID.
If the optional retained repair hits a busy writer, return the persisted turn
and allow another attempt after unlock. Repeated reads must share one in-flight
repair and pause retries when the terminal-ledger check rejects the proof.

### R21. A rotated Stream still targets its old Thread
Resolve the logical Stream to its current Thread at the routing owner. Rebind
source and destination views after rotation. Test an old bookmark and a tab open
during rotation, including retry of the same request.

### R23. Completion is saved while delivery of the final or projection fails
Persist the canonical final and make journal, usage and view delivery resumable by
the existing owner. Keep commentary distinct from final and retain interrupted
partial output. Verify phase, body and item ID after history handoff and reload.
Codex can label a message with `delivery: async` as `final_answer` while the
turn remains open. Check its position before a later user input on both live
and reloaded history, and verify that the real terminal keeps its own item.
Exercise terminal before final body, reconnect and SQLite contention with recovery.
Expect one derived record for the original turn.
Release admission on the saved terminal outcome while optional attachment and
journal work proceeds through its existing durable owner. Verify that late
images are added once after restart and that a pending repair cannot delay the
next dispatch. Measure visibility of the completed body and citations in the
first eligible frame for that exact turn, including returning to a hidden chat.

A compact snapshot can mark an OpenCode answer ready before the history writer
has indexed it. The existing latest-page read carries that same final identity
and recovers the exact text, native item and original user command from the
committed revision. Hold the history writer and verify the visible final and
its paint trace before the write; verify the same item after history catches up.
Capture the registered journal project while the turn starts. A saved turn must
keep its project when Close removes its working copy. For older turns without
that binding, resolve a removed checkout through the exact closed Task's retained
Git reference. Check a journal retry after Close and restart, including an old
turn whose project cannot be established.

### R31. A partial durable transition is treated as complete
Track reservation, effect and remaining persistence or cleanup separately.
Recover at the saved phase under the original ID. Interrupt each phase and
verify that completed effects stay single and required input remains available.
Bind a batch's completion mode at admission. After a restart between a
verified Done and an archive preview, require original evidence before
choosing a mode. Check both the retained task files and the ordered receipt.

## Projection, history and interface

### R06. A stale snapshot rolls back terminal state
Apply confirmed terminal identities and revisions monotonically and preserve the
final before clearing live state. Test a late running snapshot after completion.
An incomplete snapshot must also leave a genuinely active turn intact.

### R20. A projection invents timestamps and reorders history
Keep submission and execution timestamps separate and preserve unknown values.
Verify order and anchors through queue acknowledgement, a legacy null timestamp,
older-page loading, hydration and reload.

### R29. A migration skips retained legacy data
The migration owner tracks the source layout, actual record shapes and durable
cursor. Test legacy rows, several files for one Thread, unchanged content with a
changed layout, and a cold restart through the same migration.

### R30. An adapter expects an obsolete provider format
Bind parsing to observed provider event shapes. Keep unknown events diagnosable.
Check current and legacy events, including maintenance completion and image
captions, through the final user-visible projection. When a provider sorts
client-issued IDs, check its native ordering against retained history and prove
that the second turn uses the same session and sees the first turn.

### R32. A style declaration is mistaken for rendered geometry
Fix the owning cascade, sizing rule or token. Check computed geometry with
contrasting themes, dense content and a small viewport. For animations, verify
the loaded surface and its document policy across several frames.
For aligned strokes, compare the painted gaps on both sides in a screenshot
with fractional layout coordinates.
Compute geometry only for visible Stream cards. In a dense Workspace, check
that changing width or theme cannot measure hidden contours and that the
overflow remains usable. Re-enter a card and verify its current geometry.
Reading layout inside a closed details element can force Chromium to render
its hidden contents. In a history with many folded forms, verify that title
measurements start on disclosure and respect width changes after reopening.

### R33. A filter or limit excludes the requested data
Apply scope for the current request at the query or projection owner. Verify an
explicit item outside a peer limit, a mixed-provider Stream, and separate scoped
and unscoped accounting views.

### R34. A snapshot erases a manual interface choice
Keep initial defaults, explicit client choices and incoming snapshots distinct.
Test collapse, selection and scroll through a late snapshot, new messages,
reload and Task changes on desktop and mobile.

When a live timeline rebuilds, a submitted form may still be loading.
Keep its disclosure choice by turn and client message ID across updates.
Exercise two forms with different choices and append another user message
before the forms finish loading.

A poll can invalidate the full snapshot returned with a successful shared
setting update. Apply the exact saved-setting acknowledgement independently
and fence reads issued before it. Check the visible choice during the write,
after a late old response and after a fresh external change. A real save
failure restores the last confirmed setting.

A live timeline replacement and a keyed retained-card replacement can collapse
the native Range. Insertion before its empty endpoint in the next row can
instead extend the Range through the new cards without changing either DOM
endpoint. Reproduce with real mouse selection; compare both boundaries, direction
and selected text after insertion and replacement. Equal text in another item
must not inherit the selection.

### R35. A model is only partly wired into usage accounting
Carry canonical model identity through one pricing owner and its consumers.
Test input, cache and output charges in the journal, statistics and turn summary.
An unknown model keeps its unresolved price. Preserve historical amounts.

### R40. A bad cycle boundary drops new usage
Identify a genuine rollover using the recorded window or reset evidence. Test
rollover with an equal or higher percentage, an early reset followed by new
usage, and totals spanning two windows.

### R45. A partial update overwrites a full projection
Preserve confirmed fields when an update omits them. Rebuild only from the full
canonical inputs, including sync data. Test partial hydration, save and reload,
and a subsequent rebuild with existing records.

### R55. Citations disappear or bind to the wrong source

A rendered answer can lose its citation cards when a full live projection
hands off to sparse history, or when a later reread replaces that history.
The answer body can stay identical while either the final's references or
the exact user packets they target disappear. These are separate inputs.
Preserving references alone can leave literal citation markers in the answer
if the source annotations vanish. A successful provider completion, a durable
final and a browser frame with working cards are separate observations.

- **First visible frame.** Carry the canonical final's references and the
  exact source packets already available at the same handoff. A sparse
  run-level list must not mask richer exact-final data. Check the first frame
  where the answer text is visible, including a terminal snapshot without a
  preceding live final and a history page with thin user rows. Follow with
  two sparse rereads after live state is retired, then a complete page.
- **Omission and clearing.** Retain omitted metadata only with proven identity.
  For a final, compare provider, Thread, turn, item, terminal revision, body
  and compatible phase. Commentary and changed identity must not inherit.
  For annotations, bind to the exact user command or verified packet. Treat an
  explicit empty list from the authoritative source as a clear for that
  field. Check clearing of both references and source annotations, including
  an omitted field after the clear. A stale live snapshot must not revive it.
  A promoted live final can precede the first canonical revision. When
  revision 1 confirms the same provider, Thread, turn and final body, preserve
  the live final's exact references if the snapshot omits them. Check that the
  card survives promotion, revision binding and history without another read.
  Revision 1 can also be the first observation of a final anywhere in a full
  catalog snapshot. Creating or configuring an empty Stream must apply that
  final even when the browser has no live overlay for it.
  The first page can also synthesize a final before terminal history persists.
  Project exact references and the addressed user packets from the already
  committed revision. Hold history persistence and the follow-up read to
  verify that a cold browser shows the card in that first response. An
  already projected array, including an empty one, wins even on a provisional
  row. Position missing packets using exact neighboring command IDs in the
  committed order, preserving the order of messages already in the page.
  If a provisional final already lists references, an exact read may supply
  a missing user packet or fill omitted annotations on the uniquely
  identified packet. Keep projected references and explicit annotation
  arrays, including empty arrays. Skip the terminal read when the projected
  references are empty or their source annotations are already available.
  A completed synthetic row can still be body-only even when the saved
  last-answer summary already names its committed revision. Read that exact
  revision for missing citation metadata. When thin history replaces a
  promoted client final, keep both its omitted references and its uniquely
  addressed source annotations together. The snapshot paint probe must follow
  the same final to its canonical article when the temporary article is gone.
  A root row can arrive before the addressed steer; it does not replace that
  exact packet. An explicit empty reference list remains authoritative on
  the next omitted read even when no user rows arrived. A body-only synthetic
  final without citation evidence checks a compact index by exact terminal
  revision. Its negative path never opens the terminal payload row. New
  rows publish the index in the same commit; retained rows are indexed by
  the existing post-Ready recovery, with the payload read off the main
  thread. If an opened exact revision still has no index entry, its bounded
  history read joins one worker lookup for that revision before showing it.
  It does not wait for the background scan or block another indexed final.
  Persist the exact result and retain the fallback while supported
  installations can contain terminals written without the index. Hold the
  background scan and exact lookup, then check Ready, an independent final,
  the first old cited frame and reopening without a repeated payload read.
  If backfill indexes the exact revision during that lookup, keep the worker
  projection off the main thread. If the revision changes, check fresh history
  before returning a body from the old read; a missing revision is not a
  confirmed uncited revision.
  Test with the complete history still held, a second same-index batch,
  an ordinary label and thin rereads after explicit source and reference clears.
- **Terminal history and retained source rows.** The first ordinary history
  read can arrive after the terminal snapshot and before that revision is
  projected into SQLite. Carry the exact revision in that same request and
  reuse the committed final and its addressed packets. A synthesized final
  without reference metadata is provisional even if its turn is completed.
  Terminal identity repair can retain the original user container while an
  older SQLite row represents missing annotations as a bare []. Recover the
  container from that exact user row, using the same projection as live and
  history. Newly stored explicit [] stays a clear through SQL reopen and
  subsequent omitted fields. An admitted receipt can still hold the older
  selection after an exact projected user row was cleared. Check omission
  and clearing with the same receipt in the live snapshot, ordinary history
  and terminal-ledger recovery on reopen. Compare first history paint, direct
  open and reload with two different command IDs that both use index 1. Count
  history and exact terminal reads and verify that the resolved source is
  the addressed user's own annotation.
- **Batch identity.** Citation indices are local to a batch. Two steers can
  both contain citation 1. Carry the exact address through command intake,
  provider input, parsing, storage and rendering. Decode a valid compact
  address to its canonical ID before looking up the batch. Keep malformed,
  missing, future, foreign or ambiguous addresses unresolved. Never guess a
  match from text, order, a similar ID or the first available index. Check two
  batches with the same index and a late steer with several selections.
- **Open the original.** Verify the stored locator, body and range hashes.
  Resolve native and rollout aliases only with exact evidence. Focus the
  original message, including one outside the loaded or rendered window,
  without creating an extra source card. Test a neighboring item with the
  same text, a wrong hash, pagination, a Stream switch and SQLite reopen.
  In a retained interrupted-turn card, the inner keyed message owns its
  disclosed reasoning. Quoting that reasoning must fetch the original native
  group once and produce a composer quote after exact source verification.
- **Loaded annotation above the rendered tail.** An addressed final can
  render before its earlier user annotation while the snapshot is deferred.
  Its response citation already has the exact user message key. Reuse the
  chat render window to reveal that message and focus its annotation on the
  same click. Check two user commands with the same annotation index, the
  visible-target control and the deferred snapshot, including the exact
  focus, no duplicate card and no extra history read. Clicking the revealed
  card must leave the next upward scroll able to load older messages even
  when the viewport is already at its top edge.
- **Addressed history before the catalog.** A cold link can return the exact
  completed turn and its citation with a deferred snapshot. No chat surface
  exists yet, and the first catalog can add a row that pushes the target out
  of the render window. Carry the current exact navigation to the first
  matching catalog paint and compute the window from the reconciled messages.
  Hold the catalog in a clean browser, then check the first focus, one-click
  source reveal, reload and pagination without another addressed read.
  A subsequent paginated row can omit the source annotations as well as the
  final references. Both fields can be retained from the exact addressed page,
  with explicit incoming arrays still authoritative.
- **Evidence.** Record the original command and turn identity, provider
  completion, durable projection, browser receipt and first paint with counts
  of references and rendered cards. A saved final alone does not establish
  what the missing intermediate browser frame contained. Retain the proven
  failure and its negative control separately from a suspected live cause.
  When a turn contains a steer, the first descendant message body can belong
  to the nested user message. Measure the final article's own body. Test the
  same final with and without its exact steer packet: the incoming reference
  count stays constant while the source and interactive card counts change.
  First-paint deduplication can hide a later clear, omission or restoration.
  Recheck the already cited live item when its citation inputs change, and
  observe its promoted final even when the compact snapshot omits the last
  answer and the original command ID. Verify both using the original command,
  wait for each paint opportunity, and suppress repeated identical snapshots.
- **Evidence after reporter failure.** A positive citation count, an explicit
  zero and a later omitted count are distinct observations. After a failed
  report, preserve all observations for a known cited final in the existing
  bounded retry queue, keyed by original command, provider, Thread, turn, item
  and terminal revision. Ordinary uncited history stays outside this retry.
  Fail the reporter and reload after the sequence, including a positive
  report sent in an earlier batch. Verify that zero and omission survive, and
  that another item and a new revision do not inherit retention.

Extend this entry when a citation fix exposes another verified mechanism.
Record the boundary, the failing sequence and a regression check that
observes the first affected frame or exact navigation result.

## Persistence, timing and execution

### R56. GitHub refresh loops without restoring access
Exercise a saved uncertain refresh on restart. The credential owner reads the
original result first. An unknown result permits a new exchange with the same
proof after the Worker checks its current admission and stored result. A pending
exchange or a saved rotated pair must not cause another provider request.
Verify that an expired credential shows recovery or a sign-in request, and that
the connected status returns only when usable credentials are available.

### R01. A database write failure obscures an earlier effect
Retry only the SQL callback through the existing writer with the original
operation ID and revision. Test a busy SQLite database after an external effect:
one effect, a durable terminal result and refusal after revision drift.

### R08. Heavy I/O blocks an interactive operation
Persist required receipts promptly and move optional hydration off the critical
path. Use a targeted read or a real incremental cursor. Measure queue, I/O,
commit and client paint by original ID, including independent Stop or another Stream.
For a bounded MCP read, apply the scope and limit before loading card details or
journal bodies. Compare a small and a large Workspace at the same returned page
size; measure owner work, serialization and HTTP transfer separately.
For a slow limits read, measure store admission, reader startup, SQLite work,
worker delivery and the parallel OpenCode lookup under the original request.
Hold a queued operation and fail a reader or provider branch independently.
Paint the first committed history page without waiting for provider refresh.
Seek a single turn for trace details; replaying the complete log blocks opening.
A synchronous SQLite projection read can stall every local HTTP action even
with a bounded query plan. In the ordinary E2E suite, hold the cold and repeated
snapshot reads, an addressed cursor read, and a post-Ready terminal recovery
read. On a dense retained Thread, verify a separate send or ready clarification
has its original durable receipt and reaches the exact provider Thread/turn
before release. Open another retained chat while the repeat read is held.
Check the failed answer revision and reason, then its committed cursor in the
next snapshot. Keep the candidate reads and body decoding outside the SQLite
writer; apply repaired revisions through that owner with its current-row check.
Withhold the terminal body projection from a settled ready answer and check
that a cold snapshot still carries the exact compact status and safe reason.
After a correction without a reason, check that the new badge loses the old
code and that its exact revision is acknowledged by the existing cursor.
Hold stale-index preparation and outbox selection concurrently. Verify that a
stale title repair never invokes JSON extraction inside the writer and that a
busy terminal revision read yields to an independent write. Stop a read marker
during resolution, close and reopen its reader, then release the old request.
Only the new reader's request can change the cursor.
For catalog activity, rehydrate exact terminal revisions only when the catalog
publishes unknown bindings, then apply each committed terminal by its immutable
provider/Thread/turn identity. Exercise bodyless terminals, legacy rehydration,
a catalog read racing a terminal write, and a delayed old turn alongside a newer
run. Measure conditional polls and unchanged versus one-card conversation
rebuilds on the same workload; check the independent message ACK and provider RPC.
Fast terminal projection wakes can repeatedly reclaim old completions whose
journal project is unavailable. Apply the longer project lookup interval to
that durable error before the batch limit. Across startup pages, recheck
failures predating startup against the current configuration. A fresh failure
returns to the longer retry interval immediately. Prove a fresh completion
passes, a skipped terminal is still readable after reopen, and a restored
project lets the original revision settle.
Apply the same eligibility check when claiming the exact projection revision.
A legacy notification can retain the same outbox entry after projection
fails. Exercise its next wake and confirm Telegram can settle independently
without changing the original retry time.
An exact legacy notification and its already committed outbox can otherwise
repeat the same SQLite commit before each eligible-page read. After handoff,
count no repeat commits across wakes and restart while preserving the original
outbox retry. Change the source during readback and prove the new input still imports.
Carry history-only writes through the worker's input projection. Replay an
older terminal with a newer turn active, check the exact active owner and
metadata, then repeat the same repair without duplicating that terminal.
For off-thread saves, retain ordered revisions, observe accepted commits and
exercise rollback or reopen with a later write pending. For uploads, publish
ready bytes before recursive cleanup and keep staging quota reserved until
deletion succeeds. Test a retry and restart with the deletion refused.
A single-request upload can prepare its private ready index alongside the
staging bytes after durable reservation. Publish neither until both writes
finish, and drain both on failure. Hold byte sync, verify the committed index
still says uploading, then fail, reopen and retry the original digest.
A requested Mini App snapshot can wait for upload bandwidth while the Worker
has already accepted a later interactive action. Keep the read's result
under its original receipt and let another control pull claim the action.
Hold a snapshot chunk at the bandwidth budget and verify that the action
finishes before release, then check the original snapshot and its version.
After a committed queue edit or withdrawal, update the exact card and draft
without waiting for a full snapshot. Check a concurrent dispatch and reload.
For opening a Task, trace the first preview, detail lookup, encoding and full
frame separately. A slow async compression span includes scheduling and shared
worker delays. Deliver loopback card details without waiting for gzip when the
client accepts identity. Test forwarded fallback and gzip-only negotiation,
with operation and archive reads retaining their existing encoding path.
Explicit snapshot readbacks should request the compact, self-contained form
and carry unresolved message IDs. The polling owner can reuse its versioned
baseline. Validate both negotiation paths and the sync/async HTTP stages under
held background compression.
On a large Task checklist, give unopened link choosers only their placeholder.
Build candidates for the selected chooser on open. Exercise a 50-row checklist
in a dense Workspace, check both first paint and the native and visible option
counts, then choose a same-Workspace Task using the keyboard.
Hold the history writer through both the first and repeated latest-page reads.
The committed page must stay available until recovery can supply a settled cursor.
When bounding retained turn activity, reuse the encoded sizes of unchanged
entries. Check the exact UTF-8 cutoff and retained suffix with escaped text,
updates in an older group, native group replacement and JSON reopen.
Skip rewriting a byte-identical runtime snapshot only while its last commit is
current. Check intervening writes through a separate SQLite connection. Keep
completion records inline for older installers and verify the older package with
its own installer and reader, including a save followed by reopening.
Keep the stable completion bytes before frequently edited fields in a large
runtime snapshot. Measure WAL growth with different UTF-8 sizes and check
that a snapshot crossing a size boundary still reopens in the old reader.
An ordinary Stream selection must not serialize or rewrite retained runs.
Exercise two successive clicks, a failed scoped write, a cold reopen, and
a later full checkpoint. Keep the write under the runtime SQLite owner and
compare committed snapshot bytes and the original selection trace.
A compact Desktop snapshot can still hold the main loop while reading all Task
cards. Compare real SQLite selection acknowledgments with a cold board read
in progress. Keep card ordering, details revisions, and collection deltas
identical. Move a card and change its column while the worker result is held.
Read cards, Workspace catalog and layout in one read transaction. Recheck a
racing commit with one more read. When unrelated WAL commits overlap every
attempt, return the coherent result without caching it. Verify both v3 and v4.
Terminal attachment searches without image evidence must not repeat at a
fixed rate indefinitely. Reopen SQLite between timed attempts and prove
that a late exact generated file updates the same attachment once. An exact
generated attachment already recorded as missing retains the short interval
through reopen and transient rollout loss. Repeating the lookup must not
reproject an unchanged attachment or settle it from a scan with no file.
If a command prints a test fixture containing an image-tool result, match
the output to its command call ID before treating the quoted path as an image.
Exercise an exact text turn with a quoted path and a genuine ImageGen call
through the same exec tool using module syntax such as import.meta. Repeat with
the invocation printed as text or in a comment, and append the command's result
after more than 128 other calls.
Confirm attachment recovery closes the text turn and still imports the genuine
output. Exercise both rollout readers: the small-file reader includes the
activity list, where a quoted tool reference must not look like a completed
ImageGen call and keep recovery scheduled. Keep legacy results available when
the source contains no call record.
On a large Codex rollout, the bounded tail may omit the exact terminal even
when the journal is present. Exercise the background queue with older turns
before that tail. Verify an exact no-image final settles, an image still
imports, and outstanding generation or a foreign session stays pending.
Read the large file once for its queued turns on the same revision. When
the file grows, verify its old bytes once with a streaming digest and parse
only the appended records if the digest matches. Replace a terminal or turn
a neutral record into an exact image result in the middle, then append. The
old terminal or an old absence of images must not settle recovery. Replay a
byte-identical image result without a turn ID after its call was consumed and
keep both the original and an unrelated text turn settleable. Keep independent
activity reads responsive.
For slow Codex turn acceptance, trace each actual start or resume RPC under
the original command. Distinguish scheduler wait, stdin write, reply arrival
and stdout processing. Time from writing to the stdout read includes local
pipe and scheduling time as well as work in App Server.
End the current RPC interval before releasing its slot to the next dispatch.
Hold two requests on one slot and delay the second serialization. Verify that
the delay belongs to the second request and that both trace intervals add up.
Journal statistics already count local turns from the canonical ledger. Skip
those copies in sync fact reads and reuse prepared remote facts only across an
exact revision. Exercise local writes, remote writes through another connection,
ownership changes, and unchanged totals for historical windows.

A saved sync URL used to schedule work even when no one wanted synchronization.
On upgrade, observe zero background reads, compression, status requests and
uploads before opt-in. Hold both publishers in flight, turn sync off and verify
that cancellation and queued timers cannot start another stage. With sync on,
compare unchanged, small deletion, incomplete ACK and unsupported receiver
against the exact retained remote copy. Record request bytes separately from
the source size and the time held by the byte budget. Check a cold and
subsequent Worker-only Web read through the authenticated control path while
upload timers remain off. Leave the final part of a full upload in flight,
publish a newer version and confirm that the old part cannot advance the
manifest. Repeat the accepted newer part and check that its ACK still succeeds.
When off-thread snapshots and server receipts share runtime.sqlite, prove they
wait for one file writer, while a warm committed read and unrelated preparation
remain available. Exercise a separate live helper, its lost reply, old live
protocol and stopped-runtime custody using the same operation revision.

### R19. Process replacement leaves descendants or admission active
Ordinary Desktop restart must wait for active and finishing Hub-managed
turns. Hold a turn across its restart request, check that admission stays
open while waiting, then verify its durable final and the original's Ready
receipt after one replacement. Exercise the pending-intake race and keep
explicit interruption on the independent panel.
Read blockers again after saving the restart request before reporting its
status. Exercise both admission during a held save and completion of the
last blocker during that save. The controller still rechecks at cutover.

The cutover owner coordinates admission and proves the old process tree retired
before backup. Check new input at the boundary, caller exit, descendants and PID
reuse. Read back the new Ready state or the verified previous runtime.
When WMI reports a stable image name for a surviving independent panel, verify
the displaced live image and the panel entry independently. The stable launcher
can come from a different installed release than the panel entry. In that case
bind its manifest digest to the existing runtime retention record. Exercise
both path reports, distinct releases, an unpinned manifest, and wrong digests.
For historical upgrades, check authenticated fenced wait with held work and
durable queued input. Exercise manual compaction and rotation arriving after
the closed-idle snapshot and before native stop. A counter sampled at the
stopping revision cannot prove safety if a new reservation bypasses that
fence. For an unfenced runtime, ordinary shutdown can interrupt provider work
before persistence drains. Verify that the interactive first upgrade retains
one original, rejects confirmation while either old process is live, and
applies only after the user stops the selected cohort and the stopped-writer
check succeeds. Reject historical runtimes that cannot prove it before admission.
Drop the owner reply on both sides of the create and manual-stop CAS. Verify
the exact original resumes after a committed checkpoint and that the console
reports fresh state if the worker has exited. In local branch wait, prove the
native retirement refusal before resuming the old Hub's queue; a timeout
alone leaves admission closed.
After proven retirement, keep the stopped-writer check if another Host starts;
recovery cannot adopt that process as a stop target.
Exercise the released Windows installer with stdin redirected to `NUL`. A
handle may report itself as a terminal and still return EOF. Check the original
terminal diagnostic and preserved runtime, and separately test an explicit
cancel, an interactive Enter after stop, and automatic wait without stdin.

### R25. Immutable receipt rules are reused for mutable diagnostics
Keep receipts immutable. Use the intended streaming reader for large pinned
records and the existing append or snapshot path for progress. Test a second
write and an observer failure after an effect without repeating the effect.

### R26. An asynchronous continuation applies a stale decision
Capture exact target identity before waiting and recheck it at the mutation.
The durable writer merges with the current saved fields or checks the revision
at commit. Wait for workers outside SQL. Exercise selection changes, a new
active run and two writes that finish in reverse order.
If a snapshot overtakes a successful draft Thread creation, re-read only the
binding. Test the first send with the exact returned Thread and with a replaced
Thread. The replacement must receive no dispatch.

### R28. The current directory replaces the session's creation context
Keep the project, current cwd and provider lookup context separate. Resolve the
same session after a directory change, rename or restart. Test both root and
nested-directory creation with retained history and queue.

Ordinary Task Close can delete the checkout recorded on a Codex Thread. Open
the exact retained Thread after a real Close and after cleanup that predates
Close. Reopen it through Desktop/Web and Telegram without a provider request.
Exercise an explicit Stream cwd different from the Task edit checkout. Check the
same Thread and effective cwd in both start and resume, while Task edits and
Git operations use the managed checkout. Reject a foreign or fabricated
binding and check that a live managed checkout still resolves.

Explicit Task Delete removes the Task row. Open the original Codex Thread
after a direct Delete and after a partial Delete continued under its original
confirmation. The resumed cleanup may list no worktree. Verify that selection
leaves pending input untouched and that explicit Retry delivers the original
command once. Also delete a card after Close has removed its checkout. The
original Thread must open and launch using the retained Close evidence.
Exercise Workspace cwd inheritance with a live checkout and
after removal, including with full Codex access enabled.

For OpenCode Dashboard Start and Continue, compare the native Location and
the shell workdir. The existing Stream Thread keeps its configured Location
while the exact Task turn uses the issued checkout. Verify ordinary chat and
the original message address after Close and restart. For old bindings cover
retirement before Close, the exact retained Git result, and a replaced
repository at the same path.

### R36. Extraction breaks startup wiring
Place dependencies in the existing composition root according to when callers
need them. Test the real startup entry point to Ready, including the changed
callbacks and early restore paths.
For installer checkpoints, call the started Desktop IPC with the live instance
ID and a foreign ID. After package cutover, read the original durable Ready
row and verify that the foreign ID could not change it.
Hold the replacement event loop beyond the small instance-socket probe after
verified Ready. The same signed owner must commit the original CAS. An offline
fence must not acquire the authority of that verified Ready owner. Check lost
checkpoint replies against the original row. If transport failed before
commit, repeat only the same CAS against the same live Ready owner and
revision, and verify that the applying row stops blocking turn admission.

### R37. A new module dependency creates an import cycle
Wire runtime services at composition and keep shared validation with its lower
owner. Inspect the actual dependency graph and compare to the parent to isolate
the new edge.

### R41. The primary error is lost before logging starts
Capture the bounded original failure, stage and operation ID before logger
startup where necessary. Test failures before logging, state save or locks and
verify the original result remains readable after a successful retry.

### R42. A SQLite file hash is taken as proof of WAL state
Use the existing logical reader or consistent backup owner. Verify records that
exist only in the WAL while main-file bytes stay unchanged. Use immutable mode
only with a proven immutable snapshot.

### R43. Callers acquire queues and locks in opposite orders
Use one acquisition order across callers. Release a resource before waiting
on work that needs it. Force the competing order with barriers and verify
progress plus serialization of the actual writes.

### R50. Repeated lease reads dominate Task transitions
Measure wall time by original ID and distinguish acquisition wait, Git child
lifetime and nested owner I/O. Remove redundant work at the owning layer while
retaining fresh checks between effects. Test exact output and lease loss.
Check retained release content by changed path against the exact verified
prefix. Measure Git calls and output bytes on the same pair; remove one
retained change as a negative control so a faster verifier cannot skip proof.

## Git, release and installation

### R10. A merge drops an import, binding or dependency
Check the actual merged tree and the affected runtime route, including both
conflict sides and preserved automatic entries. Exercise the broken combined
tree and its correction on the same behavior.

### R11. The runtime package omits imports or companion files
Include runtime dependencies through the package owner. Inspect the built archive
and run the affected entry point from it. Test missing companion refusal and
verify the executing producer identity.
For server previews, check a new PNG through the installed HTTP route with voice
disabled and an earlier runtime without Pillow. A failing dependency preflight
must preserve the old process and pointer. An already compatible interpreter
must be reused without running pip.

### R12. Source, build or publication is taken as installed proof
Track source review, built and published bytes, installer result, loaded runtime
and client separately. Upgrade a running old version with the actual distributable
and verify exact source, Ready and the affected action.

### R13. Manual delivery leaves Tasks open
Verify installed and published identities, then complete the supported Done and
closure operations with exact inputs. Exercise Await to Done using real delivery
proof and verify retained source and any unique work.

### R14. Nested Windows operations exceed path limits
Carry the existing Git long-path configuration across child and transport
boundaries. Use a short owned location for other tools where needed. Check a
long-path native Git operation, an actual SQLite backup and retry path length.

### R15. A new copy falls outside cleanup ownership
Record physical identity and scope before creating a copy and hand that evidence
to the storage owner. Test success, failure and a lost reply, then verify the
original cleanup receipt and actual storage. Keep ambiguous and foreign copies.

### R16. Git composition loses accepted content
Bind selection and parent order to exact bases and tree entries, including mode,
type and binary content. Prove any allowed omission and check the whole accepted
result. The originating protocol determines required selection and review proof
even when a projection makes the field optional. Carry proof from the adapter
through the durable result to its consumer. Match its identity before accepting
a duplicate or reusing a result. Test matching, missing and mismatched proof
for the same tree, and native resolution on a real graph with divergent bases,
later additions and dropped accepted bytes.

### R44. A Task operation uses the wrong Git project
Resolve the active executor's project through the existing Task Git owner, and
retain the issued managed root and original operation binding. Verify Claim,
Start, status and Await across UI and MCP with different caller, executor and
historical Thread contexts.

### R46. A Git command acts in a different checkout than the one verified
Pass the exact root to Git and verify branch, expected HEAD and index in that
same invocation path. Test that a mismatched root refuses before a mutation.
Confirm that unrelated roots and dirty files retain their contents.
After a Windows installation move, a linked Task worktree can still be
registered through the old installation junction. Match the exact managed
suffix and both physical paths, then check the checkout's Git admin directory
and its back-pointer under the repository lease. Remove by the exact Git
registration path. Git's worktree repair can rewrite pointers in unrelated
checkouts. Exercise repeated Close, a foreign installation with the same
suffix and an unrelated checkout with a stale pointer. This recovery applies
while Git still holds legacy registrations through the old junction.

### R51. A portable installation is rejected for missing a local source path
Verify the installed manifest against its retained prepared provenance and the
exact source and Host, then reread installation identity. Test a portable Ready
installation with the path omitted and rejection of a substituted manifest.

### R52. Active Git cleanup is mistaken for a lost owner
Distinguish a live cleanup process guard from an orphan using native identity and
the exact repository. Check Claim and Test while cleanup is live, then after it
finishes. Preserve the repository and the original cleanup receipt.

### R53. Archive cleanup repeats full delivery verification per branch
Measure delivery verification separately from branch cleanup. Carry exact
preview/confirm evidence through the existing owner and revalidate it before
effects. Test several branches, publication drift and preservation of unique work.

### R54. Windows Job membership binds the installer worker to another process
A successful process creation call is only one stage. Check exact suspended
worker identity and independence before Resume, and join only the verified
worker on refusal. Test with a real Windows Job, an old installation and data
preservation through recovery.

An interactive desktop shell can itself be in a Job. Exercise the installed
window shortcut and the VS Code cold launch with an owned shell in a Job
that allows breakaway, and with one that forbids it. The suspended child's
actual Job membership, parent and token decide admission. Confirm a refusal
reaches the user at each entry and leaves the existing Hub and its window
ownership intact.

## Verification and tooling

### R09. A passing test exercises the wrong signal
Reproduce the real action with production-shaped input and its executing owner.
Exercise the exact failing baseline, the correction and a negative control.
Keep source, process exit, rendered behavior and loaded version distinct.

### R17. A rule is applied outside its scope
Check the active request, owner and explicit user decisions at handoff. Change
raw rules through their owning source. Test that the intended case receives
the rule and that unrelated work carries on normally.

### R18. A Windows launcher corrupts text encoding
Verify decoding through the real executable, including fallback launchers. Test
non-ASCII text and paths end to end, using structured arguments or an explicitly
encoded file where supported.

### R22. A diagnosis refers to a different object or revision
Bind the actual Workspace, Stream, Thread, turn and loaded version as applicable.
Use the exact contradictory readback to discard a stale hypothesis. Test a
same-name neighbor and the original symptom on the affected object.

An addressed citation can still fall back to a plain label when the focused
history DTO loses the revision already stored on that exact completed turn.
Compare SQLite, `focusedItem`, and the first visible frame on a direct link and
reload. Check that the citation opens its source, unknown and mismatched
revisions cannot select the focused item, and the read count stays the same.

### R24. Truncated output hides a verification gap
Read in bounded parts with observable end markers. Record contiguous coverage
and resume from the first unread part. Keep integrity checks distinct from
reading and interpreting the content.

### R27. An isolated test inherits production settings
Provide owned runtime, data and log locations and pass only needed environment
variables. Verify resolved paths and the transport with an inherited production
setting present in the parent process.

### R38. A tool timeout is mistaken for a product failure
Separate the tool's reply deadline from child lifetime. Check the original
process identity, exit, close and joined children before repeating anything.
A transport error still requires the result of the original assertion.

### R39. A full suite is repeated in place of affected checks
Select the failed and affected checks explicitly. Use the previous results for
successful unaffected cases and verify child settlement before a retry. Record
the selected commands and preserve the original failure.

### R47. A successful final command hides an earlier failure
Check each required native exit before proceeding. Test an earlier failure
followed by a successful later command and verify that the overall result
reports the earlier failure and any effects already applied.

### R48. A Windows search treats a glob as a literal path
Pass an existing directory with a filter such as `rg -g '*.mjs' pattern dir`.
Verify actual argv, exit status and covered files. Treat a path error as a
failed search.

### R49. A PowerShell variable collides with the built-in PID
Use a distinct variable for the target process ID. Test failed process lookup
and verify that a command never treats the shell's `$PID` as the target.
