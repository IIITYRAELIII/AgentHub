# MSG-001 — Durable message command

## Identity and owner

`clientUserMessageId` is the immutable command and idempotency identity from the
outermost client boundary through receipt, queue, run, provider prompt and
history. A retry reuses it. Equal text is never an identity.

Context maintenance never creates a synthetic user turn or reserves a client
message namespace. Prompt and response text never classify a turn as maintenance
or hide an ordinary message.

If a provider omits that identity from a user item, the item remains unbound.
A durable receipt may enrich only a provider item that already carries the same
exact `clientUserMessageId`; receipt count, text, time, attachment names and
ordinal position never repair identity.

Once a turn contains Hub-owned command identities, every provider refresh is an
observation. It may merge only an exact `clientUserMessageId`; it cannot
overwrite the accepted text, origin or chronology. Provider `itemId` values are
not assumed collision-free and their string shape is never ownership evidence.
Mixed and provider-only turns preserve every otherwise unproven occurrence in
provider order, including missing IDs, colliding IDs and equal text.
An owner may replace its prior provider-only projection wholesale only when
both snapshots carry the explicit `userMessageSnapshotAuthority=complete`
contract. Completeness comes from reading the full provider turn/transcript or
from the persisted canonical projection; a non-empty hydration is not evidence.
Incremental/bounded-tail observations append every unproven occurrence. Neither
mode matches occurrences by `itemId`, content, time, position or generated ID
shape.

An incremental source may make replay idempotent only with an Agent Hub-created
`sourceOccurrenceId`. For Codex rollout JSONL, the generation hashes the validated
source-native session id together with its complete canonical `session_meta`
record. Provenance discovery reads at most the first and last 256 KiB and accepts
exactly one well-formed bounded identity; missing, malformed or conflicting
metadata makes provider-owned unkeyed users unavailable rather than assigning a
nullable/fabricated occurrence. Exact Hub `client_id` records remain admissible.
Within a proven generation the occurrence uses the exact raw record start byte
coordinate plus its canonical structural-record fingerprint. The coordinate is
read directly from the bounded Buffer stream, never reconstructed by decoding
or re-encoding text and never derived from filesystem paths, inode timestamps
or provider item IDs. It remains stable when an older byte-identical record
leaves a moving tail: replay is idempotent, while an actually appended equal
record has a new immutable coordinate. A bounded exact-record bridge preserves
identity across a recognized source-preserving rewrite. A changed canonical
session generation and a new equal occurrence are distinct. The full App Server
turn adapter creates its
own exact namespaced evidence and preserves it when that same source item later
gains `clientUserMessageId`; that exact source evidence may replace the earlier
unkeyed projection once, but cannot reconcile conflicting Hub identities.
Provider-supplied IDs and arbitrary occurrence-shaped fields are never accepted
as Agent Hub evidence.

Snapshot authority is per exact turn. A full parse is `complete` only while no
user-message cap, turn eviction, malformed/oversized record, partial trailing
record, parser failure or bounded-tail read affected its evidence. The affected
turn is `incremental`; an error whose turn cannot be proven makes all returned
turns incremental. Completing a cached trailing record may restore completeness
only when the reader retained a full, otherwise lossless generation.

A terminal read-model row that lost its command aliases is repaired only from
the existing recovery owner at startup or when its bounded history page opens.
Page recovery addresses at most 30 exact turns, without extending the startup
window or reading other turns' payloads. The repair uses
the exact retained terminal payload after every payload `clientUserMessageId`
is verified against a terminal ledger record with the same
`provider + threadId + turnId + runId`. Recovery is bounded and idempotent and
never resubmits the provider effect. Missing, duplicate or conflicting identity
evidence leaves the row unchanged; content, time and ordinal position are not
recovery evidence. Once that complete proof exists, the terminal payload is the
authoritative complete user projection; independent external occurrences in it
remain distinct, and stale read-model aliases are replaced rather than guessed.

Terminal user recovery preserves attachments under that same exact command
binding. An explicit accepted receipt attachment list, including an empty list,
is authoritative for its own command. Legacy payload root attachments apply only
to the payload's exact root client identity. Recovery version 3 also retains Task
references from the same command's prompt when the receipt omits attachments.
Recovery repairs older projections when their page opens and persists the
attachment descriptors with the user message. Repaired pages stay read-only
across reopen and receipt-cache eviction. Missing or conflicting evidence
leaves the old row intact. Older history that stores only ordinary root files
at turn level still shows those files on its opening message.

The durable command ledger owns acceptance and dispatch state. UI cards,
in-memory receipts and runtime snapshots are projections.

A scheduled restart does not reserve admission or pause queued/steer delivery.
An autonomous installation using wait admission protocol 2 leaves provider
admission open while waiting. The selected runtime checks for idle and commits
the stopping intent atomically with respect to in-flight admission. Forced
installation closes admission when it enters the stopping phase.
Inputs retained during actual stopping keep their original durable queue identity
and attachments. Completion does not launch new post-turn automation. An
uncertain current run never becomes proof of idle. See ADR-HUB-464-wait-admission.
Only the runtime's actual stopping fence retains new commands for the replacement,
durably and under their original IDs; storage acceptance is not provider start.
The restart owner checks in-flight admission and active work synchronously before
closing that fence, so it cannot shut down a newly admitted run (ADR-0127).
Installer preparation and an installer that has ceased stopping Hub never
reserve message admission. Wait without protocol 2 refuses before cutover.
See ADR-HUB-582-installer-admission-recovery.

Snapshot writes project only active command IDs referenced by that snapshot.
The ledger filters by state before decoding a command payload. Compaction reads
ownership by exact ID, including terminal tombstones, without decoding the
payload, and leaves unowned legacy payloads intact. Recovery reads still enumerate the canonical ledger so
an intake committed after an older snapshot is not lost. Existing state/revision
CAS, exact occupancy binding and terminal absorption remain unchanged.

A run's admission timestamp is not its provider delivery time. When an exact
provider-start observation exists, command `startedAt`/`deliveredAt` use its
captured `acceptedAt`, or remain unknown if that time is unavailable. The earlier
timestamp is retained as `admittedAt`. Terminal persistence and reopen retain
that distinction without rewriting the original accounting interval. Legacy
terminal payloads lacking the captured field keep their previous interpretation;
they are not retrospectively assigned a provider-acceptance time (ADR-0123).
The existing compact terminal retry tombstone retains the bounded captured
provider/admission timestamps, including explicit unknown versus absent legacy
fields. Archival and exact-ID retry cannot change that distinction or restore
message/attachment payloads to the hot row.

A new response annotation may carry one bounded source locator owned by the
original client capture from a canonical user, final agent or active non-final
agent item: exact `provider + threadId + turnId + itemId + role`,
the derived provider-message key, or for a user command the exact
`provider + threadId + clientUserMessageId + user` client-namespace key. Its
turn/item fields may be empty or retain the complete known provider locator;
one missing member of that pair is invalid. Version 1 accepts this additive identity variant;
provider-item locators keep their existing meaning. Neither variant permits
text matching or synthesized provider identity. Both carry a versioned rendered-surface kind and index,
a UTF-16 range, and SHA-256 boundaries for canonical source content, rendered
surface content and the selected range. Intake validates that schema before the
locator enters a receipt. The same validated object crosses queue, provider
prompt and history with the original `clientUserMessageId`; no downstream layer
reconstructs it from selected text, time or order. The version-2 agent-body
variant retains the exact provider-item address and all three hashes while
excluding adjacent activity groups and reasoning from the canonical body
digest. It is valid only for the agent message-body surface (ADR-HUB-598).

The selected quote has no separate character limit and is never silently
truncated during intake or history normalization. General message/transport
bounds continue to govern the complete command; locator identity, offset and
hash validation remain unchanged.

## State machine

`accepted` may advance to `queued`, `attention-required` or `dispatching`.
`dispatching` may advance to `started`. Terminal states are `completed`,
`failed` and `cancelled`. A timeout with an unobserved result is `unknown`, not
permission to create a second effect.

Transitions are monotonic and idempotent. A canonical record atomically replaces
its optimistic projection by the same identity.

The durable command has a 72-hour lifetime from its original `accepted_at_ms`,
including migrated active records. Updates, retries and restarts do not renew it.
The ledger expires overdue commands in one bounded transaction at runtime queue
startup, once per minute, and before intake capacity and dispatch checks.
Expiry is an administrative `cancelled` command with `expired=true` and
`providerEffectOutcome=unknown`; it is neither evidence of provider completion
nor an instruction to interrupt a provider. Original acceptance and execution
identity remain retained. An exact active managed run protects its root, explicit
user-message aliases and exact provider/Thread/run or turn bindings. A queue or
manual dispatch already claimed by the canonical orchestrator is also protected.
These protections are re-evaluated; losing them does not renew the deadline.
Only after durable expiry may queue projections be removed and capacity released.
Expired commands, including uncertain starts, are never automatically replayed.
Same-ID retries retain that outcome, including compact tombstones; later exact
provider terminal evidence may still reconcile it through the existing owner.
History and attachment files are not deleted by this expiry operation. See ADR-0071.

A committed provider terminal releases capacity through the ledger transition for
the original command and current terminal revision. If its top-level command ID
is absent, an exact accepted provider start can bind it to a durable acceptance.
Legacy recovery uses the retained exact revision or agrees with both the current
ledger result and the exact durable receipt. Ambiguous, foreign, steered and
active bindings do not acquire a terminal outcome through legacy recovery.
Capacity rejection before provider dispatch identifies Agent Hub and preserves
the draft for correction or an explicit retry.

A provider rejection received before provider acceptance normally moves that command to
`attention-required` and releases its FIFO lane only after the rejection is
durable. A launch with an unknown outcome keeps the lane until exact
reconciliation or an explicit user decision; it never authorizes automatic
resubmission or a later same-lane provider effect.
The exception is a definite stale/not-steerable target refusal for an ordinary
Stream message: it rejects only that attempt, not the Stream-addressed command.
The same durable command returns to current-or-queue routing (ADR-0136).

Hub acceptance and provider acceptance are distinct boundaries. A submission
made from an exact idle client snapshot may have one optimistic conversation
projection before provider acceptance. The client persists immutable
`clientProjectionIntent=conversation` with the command, so a later
`task-running` admission conflict transfers that same entity to the queue
surface, according to authoritative server state (ADR-0028). The immutable
intent records the initial client decision; it cannot override an explicit
negative admission with queued/deferred state. A submission made while the client knows the Stream is busy
persists `clientProjectionIntent=queue` and remains on the queue-management
surface even when admission later finds the Stream idle. Ambiguous and
`attention-required` commands are queue-owned regardless of the optimistic
intent. Later active and terminal projections reuse the original
`clientUserMessageId` in both paths. The projection intent participates in the
request fingerprint and cannot change on retry.

## Occupancy and ordering

Before provider Thread binding, a queued command occupies a provisional lane
scoped by `streamId`. Once `streamId`, `provider` and `threadId` are known, the
same command is atomically rekeyed to that exact lane. Ordinary Stream-message
intent may move that binding before confirmed delivery only through the existing
ledger rekey: same item/client/Stream, persisted captured next target, prior-key,
state and revision guards, with no accepted/unknown/terminal outcome or manual
pause. Both serialized start and steer bind before their provider effect and
recheck settlement, current catalog and pause after awaits. The original intake
receipt, fingerprint and FIFO order remain unchanged. Legacy exact-target
commands retain their one-time binding. Different Threads in one Stream are
independent lanes; FIFO is preserved inside each exact lane.

One queue-to-run orchestrator derives occupancy from exact nonterminal managed
runs and authoritative provider activity. Completed, failed or cancelled runs do
not block admission while terminal delivery or projections are repaired. A
persisted wait reason is not authority: it is recalculated from current exact
occupancy and self-heals after restart without manual interaction. When terminal
admission is released, every queued lane head
preempts polling backoff and is scheduled immediately because repository
occupancy can couple otherwise independent lanes. An ordinary message explicitly
submitted with `followUpMode=steer` addresses its Stream, not a permanently pinned
Run/Turn. Before an attempt, a suitable
current active turn receives it; otherwise it follows normal FIFO launch.
Definite non-delivery on an ended target re-resolves that same Stream without a
manual retry/after-turn decision. Ordinary composer Enter, send button, quote and
quick-send default to queue, as the user reaffirmed on 2026-10-31; a separate
steer action or saved shortcut chooses current-or-queue delivery. Queue actions
remain after-turn intake when active and launch normally when idle. Direct
exact-target service operations retain their original guards.

Release Tools continuation uses the authenticated local Desktop socket to call
the existing Inter-Stream send owner with an explicit caller capability and
`mode=steer`. The capability determines the sender. The original request ID
determines the same `mcp:<request_id>` message across readback, retry and process
replacement. Ready and installer cutover gate the socket route. A failure in
an optional integration does not prevent a Ready runtime from receiving the
report. If the installer names the expected release, the socket checks it
against that runtime before admission. Ordinary Desktop and browser sends
keep their existing authorization and queue behavior.

Provider-internal compaction in an existing exact Hub-owned active turn is not
an idle-launch reservation. Ordinary steer may reach that same turn without
waiting for internal compaction to finish. The original expected-turn guard and
unknown-acceptance readback still apply. Explicit Hub-managed maintenance,
runtime stopping, missing active turn identity and foreign writer ownership do
not gain that exception. Both intake and deferred dispatch preserve the existing
separate managed-maintenance capability through their composition ports.
Existing per-command diagnostics record scheduled/fired wake times, monotonic
timer lateness and the early steer barrier outcome/reason, separating waiting
for a callback from guard evaluation without recording message payloads.

Legacy queued MCP idle intake may restore a lost steer mode only from its exact
original succeeded operation: stable caller origin, request/item/client/target,
authenticated content hash and complete canonical arguments hash proving explicit
`mode=steer`. Explicit queue, omitted mode and missing/foreign/unknown evidence
retain their prior routing. This is an existing-controller state migration, never
an MCP replay or revival of a held stale service instruction (ADR-0136).

An attention-required lane head created by `task-running` or
`activity-unknown` is rechecked against current exact occupancy. Once the
managed or external writer is absent, that same durable command returns to the
queue and keeps its FIFO identity; the persisted decision state cannot reserve
the lane forever. Completion wake-up and runtime startup both trigger this
reconciliation. A stale incomplete Claude transcript alone remains uncertain;
only a successful exact-session process probe may prove its external writer
absent, while probe failure stays fail-closed. Unknown provider-start outcomes remain excluded because they
require exact reconciliation or an explicit user decision before another
effect.
An exact Codex `task_started` without a terminal remains uncertain too, even
when an idle/interrupt projection or elapsed grace hides it from the active
display. The original managed run continues to own admission until exact
terminal evidence, the current recovery interruption proven by TURN-001 and
ADR-0125, or the local-only reboot disposition in ADR-HUB-392. The latter keeps
the exact provider outcome UNKNOWN and accepted input unchanged; it releases only
the proven old Hub execution after durable lifecycle recording. New input still
passes fresh external/current activity checks. No PID, elapsed-time or idle
projection alone proves old local execution loss. A canonical terminal wakes the same queued command, with no resend
or identity replacement. A separate maintenance barrier is shown in the queue as
the concrete `context-maintenance` wait reason. When a deferred command starts,
its receipt clears the stale wait
reason. `providerAccepted` becomes true only for a matching accepted provider
turn identity; delivery/intake time alone does not assert provider acceptance.
Potential owners must match the configured Claude executable and wrapper-prefix
signature before an exact parsed `--resume` or `--session-id` token can identify
the session; a process name or flag-shaped command line alone is not evidence.
An unresolved PATH shim is not an executable signature and therefore cannot
produce absence authority.

Cached process absence is a queue-reconciliation hint, never launch authority.
Every Claude managed-run creation, including manual context maintenance,
crosses the same lifecycle admission capability. Immediately inside `begin`
and before the run is registered, it performs a fresh global process inventory
and binds its exact session, generation and scan time to that run object. Live,
incomplete, stale or changed-to-unknown evidence fails closed without a provider
effect. Before handoff the launch boundary atomically moves that exact run from
`prepared` to `staged` and passes a one-use opaque ticket; the Claude provider
adapter then requires that ticket, `run.provider="claude"`, and atomically
consumes `staged` immediately before the external effect. Success, provider
failure, completion, a pre-effect dependency failure, and concurrent or
sequential replay never restore the capability.
Copied proof data, another run object, and a provider argument that disagrees
with the run all fail closed without mutating either the presented or target
capability. Only an exact abort with the same run and ticket, or lifecycle
completion/release, may revoke `staged`; foreign evidence cannot revoke a
legitimate launch. Recovery adoption of an already accepted provider turn is a
separate non-launching operation and cannot mint launch authority.
This proof is intentionally point-in-time: an uncooperative external process
can still start after the scan, so provider-side single-writer rejection remains
a required fail-closed guard.

The controller synchronously claims the exact queue item before its first
occupancy or provider `await`. Concurrent wake/backoff callbacks therefore
share one dispatch owner, and cancellation cannot report success after dispatch
eligibility has been claimed. A transient persistence failure rolls an
attention-required transition back to the same pending object; timer-owned
processing records a payload-free error and retries that exact owner with
bounded backoff instead of leaking an unhandled rejection.
An explicit cancel of an already read item must persist its exact command's
future-Hub-dispatch fence before receipt projection or attachment cleanup.
The existing command ledger compares deferred identity, active state and revision;
dispatching/unknown provider acceptance, changed identity or a failed write refuses
and retains the item. Local retirement alone never grants cancellation authority.
After the actual controller releases processing, normal cancellation may commit
`cancelled` with `cancellationScope=future-hub-dispatch` and past
`providerEffectOutcome=unknown`; it does not claim a past provider no-effect.
Cold reopen cannot resurrect that canonical command. Legacy items without a
command row retain the existing snapshot persistence owner until ledger migration
owns them; a canonical refusal never falls back to deleting a snapshot projection.
An absent RAM projection does not retire a canonical queued command. The public
cancel action resolves its exact deferred ID and, when supplied, its original
client message ID through the same ledger. Ambiguous legacy IDs refuse. The same
state, provider-acceptance and revision guards apply before any projection or
attachment cleanup. An already cancelled exact command returns its durable
outcome without repeating cleanup. Terminal compaction retains the identity and
future-dispatch cancellation boundary. See ADR-HUB-422-addressed-queue-receipts.
Persisted queue errors contain only an allowlisted code and bounded generic
message. Dependency output, command lines, session identifiers, payload and
stack text never enter deferred diagnostics or client state.

An explicitly user-paused command remains durable but does not own the runnable
lane head. Later accepted commands in that exact lane may dispatch in their
relative FIFO order. Provider-occupancy pauses remain transient lane heads and
are rechecked until the exact writer clears.

Positive normalized `executionOwner=hub` evidence (including the existing
legacy owner alias) identifies a Hub-owned run even during observed recovery;
registration or `observer` alone does not prove ownership. Registered external
owners keep external wait semantics; missing/unrecognized ownership or unknown
external activity remains unavailable rather than acquiring managed authority.
An exact Hub-managed active run reports `task-running`, or
`managed-run-activity-unknown` when its activity is uncertain, rather than
claiming an external writer. Ordinary queue input stays runnable waiting for
that run's canonical terminal. The existing controller reclassifies a legacy
automatic `provider-thread-active` pause only after observing that managed run,
persists the same command as queued and retains normal wake/backoff. Explicit
manual pause, actual external ownership and unknown provider acceptance retain
their separate fences; an unsuccessful save restores the prior automatic wait.

The queue action `Изменить` is an ownership transfer, not an in-place text
rewrite. The server first durably reserves the exact non-dispatching item and
returns its editable text, persistent attachment descriptors, exact Dashboard
Task references with intent, response annotations and inter-Stream origin. The
client composer owner applies that complete draft only under an unchanged empty
composer revision. Only then may the server remove the queue item. A failed
prepare, materialization or durable removal releases or reconciles the
reservation without deleting its files; duplicate prepare/commit requests use
the same opaque transfer identity. The original attachment files remain owned
by the transfer grant until an accepted resend consumes it. A process restart
returns an interrupted, uncommitted reservation to its previous paused/runnable
queue state.

Manual up/down controls change FIFO order only among queued or paused items in
the same exact Stream lane. Boundary controls are disabled, and the durable
server order remains authoritative.

For a nonterminal Hub-owned managed run, its exact registered `run.turnId` is
the primary steer identity. A lagging or temporarily incomplete Thread
projection must not suppress the `turn/steer` attempt. Thread projection is
consulted only when no exact managed identity exists or when the provider
rejects that identity as stale. For an ordinary Stream message, that rejection
returns the same command to current-or-queue delivery without changing its ID,
origin, payload, attachments or order.

Provider `turn/steer` is the authority for whether one exact nonterminal managed
turn remains steerable. Local response projection, including an observed Codex
`agentMessage` with `phase="final_answer"`, does not veto admission or dispatch:
the same provider turn may still accept steering after that marker. Admission
first persists one durable `message-steer` item under its original
`clientUserMessageId`. The current catalog binding and managed Run/Turn select
one attempt; its bounded `deliveryTarget` and expected Turn are durable before
provider RPC. The intake/receipt identity remains separate from that attempt.
Provider-internal compaction preserves the command and, if that ordinary turn
remains active, delivery resumes to it after the barrier. Hub-owned maintenance
and actual stopping retain their admission fences. If the old turn ends before
delivery, a new active turn of that same Stream may receive the command; without
one, normal queued launch applies. A definite rejected still-active target is
not repeatedly steered: the ordinary occupancy wake/backoff waits for a changed
target or idle launch. No spin or new retry owner is introduced.

Unknown provider acceptance keeps the exact attempted provider/Thread binding
and reconciles it before any new effect. A failed read or elapsed bound cannot
prove non-delivery. Canonical accepted/cancelled receipts win even after fallback
was queued; serialized dispatch and queued admission recheck them before the
provider effect. Startup/wake may restore old known-not-delivered human entries
to this route, preserving ID, attachments and order. Explicit pause, cancellation
and expiry remain authoritative. Legacy held service instructions are not
automatically revived. Their exact accepted receipts may retire ghosts. See
ADR-0136 for the bounded migration and its removal condition. Local text, phase,
elapsed time and rendered state remain observations, never delivery authority.

For an inter-Stream command, the envelope `requestId` deterministically restores
the `mcp:<requestId>` command alias when a provider rollout omits
`clientUserMessageId`. That alias reconciles receipt and rollout projections;
display text and card position never substitute for it.

`hub_stream_message_send`, `hub_task_start` and `hub_task_reassign` carry the
audited source Workspace, Stream, provider Thread and request identity as
durable `messageOrigin`. The provider input keeps the same origin in the outer
inter-Stream envelope, including when a Task reference is attached. Task
assignment therefore remains a service command and cannot be reclassified as a
human message while crossing intake, queue, run, receipt or history boundaries.
The envelope is transport-only display data. Raw provider and storage records
retain it. Queue, live-run, observed-provider and durable-history display
projections remove it only when its normalized origin exactly matches durable
`messageOrigin`, or when exact successful MCP audit evidence binds the same
`mcp:<requestId>` to the stable `workspaceId + streamId + provider +
sourceThreadId + requestId` identity. Workspace/Stream display names and model
are descriptive metadata: audit recovery may tolerate their absence or change,
while any present stable-field conflict fails closed. The audit must retain the
original inter-Stream tool, immutable arguments hash and a SHA-256 boundary over
the exact admitted stable origin plus body. The hash is bound before message
delivery and cannot be replaced by a provider-supplied value. Audit recovery
unwraps either the retained envelope or its exact body only when that content
boundary also matches. A reserved-looking client ID alone is never origin
evidence, and ordinary Desktop ingress cannot claim the `mcp:` namespace. A
missing, legacy-unbound or conflicting identity leaves the text visible, so
envelope-shaped ordinary user text is not reclassified or hidden. Managed live
messages may keep a body-only display projection, but terminal, journal and
work-log storage retain the raw root prompt and its separately bounded
`clientUserMessageId` plus authoritative origin.

For an admitted Task Start whose exact `mcp:<requestId>` was never reserved,
the message-command ledger owns a permanent typed no-intake fence. The fence is
bound to the original request, Task, Workspace, existing destination Stream,
admitted attempt, Task revision and arguments hash. It can be created only
while both the hot command and terminal archive are absent, and the same
transaction prevents later intake or legacy migration from creating that
identity. Later stale runtime snapshots remove every projection of that fenced
identity before their writer commit. Exact SAME readback is allowed; a
different identity fails closed.
The fence is not a rejected command, does not synthesize a receipt and does not
claim a provider effect. Runtime and Task owners must prove their own durable
and live projections contain no matching deferred, queued, running, journal or
outbox reference before using the fence to fail the original Start and reopen
the Task. The runtime owner checks the production terminal outbox scalar and
the retained terminal/outbox payload fallback, installs its companion runtime
fence, and commits both exact fences before the Task CAS. Under the same shared
runtime mutation owner it then opens a second writer transaction, rechecks
provider evidence, performs the Task CAS, and rechecks again before finishing.
The supported terminal writer consults the runtime fence, so an already queued
provider commit wins before recovery while a later commit cannot overtake the
no-intake result.

## Durable ACK

- Local ACK follows one compact durable command write.
- Attachment hashing, full runtime snapshots, catalog refresh, receipt cleanup,
  provider hydration and history projection do not hold the ACK path.
- An ACKed command is recoverable after process death.
- Lost transport responses are retried with the same identity and cannot create
  duplicate provider effects.
- A queue ACK states `providerAccepted=false` until an exact run/turn exists;
  Hub durability is never presented as provider delivery.
- Cancellation commits durably before cleanup. Once dispatch is in progress,
  cancellation fails explicitly instead of reporting an effect that may already
  have reached the provider.

## Remote attachment transport

The shared Dashboard bot's queue notice confirms remote queue admission only.
The existing paired Hub service signature also permits bounded read-only
`POST /api/dashboard-bot/inspect`: one exact UUID, or pages of twenty retained
records filtered by a creation interval of at most twenty-four hours. It exposes
only original command/bundle/item/attachment identities, scalar state/times and
receipt-delivery state. It never claims, cleans up, migrates registration,
renews a lease/expiry, publishes a result or sends a notification. Missing state,
unavailable inspection and a delivery timeout are distinct observations.
Its accepted/failed notice follows the local Hub's durable command result. The
same remote control command owns the pending Telegram receipt and its delivery
state; an indexed alarm only addresses that record. Committing a terminal result
does not prove Telegram delivery or discard a pending receipt. Same-ID result
retries preserve the first terminal outcome and share one notification attempt.
Pending receipts retry with bounded backoff for the command's 30-day retention,
survive Durable Object recreation, and never replay Task creation. Successful
delivery restores ordinary 30-minute terminal retention. The authenticated Hub
binding supplies the destination; source metadata cannot choose another chat.
Native replies keep exact incoming-message or submitted bundle-card identity.

Telegram does not provide an idempotency key for `sendMessage`: a lost response
after Telegram accepted a notice can produce another notice on retry. This is
notification delivery uncertainty, never permission to repeat the Task effect.
Legacy terminal commands without persisted notification state are not replayed:
their earlier delivery cannot be inferred. Remove this migration gap only with
authoritative delivery evidence or an explicit user-requested notification.

Dashboard attachment bytes cross the public Worker boundary only through
`agent-hub-attachment-chunks-v1`. Every response is smaller than 25 KiB. Paged
manifests bind the immutable attachment id, total size, SHA-256, chunk count,
chunk size and ordered `{index, size, hash}` descriptors. Chunk reads are exact
and idempotent for the original command identity. The receiving runtime bounds
every page and chunk, requires contiguous indices and exact sizes, verifies each
chunk SHA-256, then verifies the assembled size and final SHA-256 before making
the local file visible to the command handler.

Transport timeout or an incomplete chunk leaves the durable command available
with the same command and attachment identities. A partial body with a valid
descriptor may trigger one immediate suffix request after positive byte
progress. Further failure yields to the original relay lease. The client
honors `Retry-After` and probes briefly for the leased command even when the wake
socket stays connected. A command-local body stall does not increase idle poll
backoff. After started downloads settle, the longest observed server cooldown
governs the next poll across all started chunks, attachments and commands.
Verified chunks and partial prefixes are bounded process memory scoped
to the original command, attachment and both hashes. Only the complete hash
can authorize persistence. Old Workers may return a complete chunk to an
offset request and the Hub verifies it as a fresh response.
Known allowlisted transport codes in an existing error cause remain retryable
without relying on English error text. A sibling's failure cannot delete
already finalized command-owned files, including files whose intake result
reply was lost. A later same-ID poll first revalidates the complete remote
manifest, then verifies the existing local file's exact size, final SHA-256 and
image type before skipping its chunk bodies. A different command never borrows
those paths; mismatched local bytes fail closed without overwrite. This reuses
the existing final file and its attachment/history lifetime, not a second cache
or a new expiry owner. Private partial cleanup and canonical intake idempotency
remain unchanged. See ADR-HUB330-relay-finalized-retry.

The local Task receipt and its acknowledgement depend on the complete intake,
including required attachments, and can complete before classification. The
same durable Task schedules text triage in the existing DashBot Stream. A
provider failure affects triage status. Restart recovers pending or interrupted
triage on the same Stream without creating the Task again. A repeated delivery
does not launch a second model call after completed or failed triage. The owner
applies results only to the text still claimed for triage. The separate voice
transcription path retains its own model and completion rules.
The Workspace catalog commits a new binding or confirms the original binding
and triage pointer in one write transaction. A late provider completion cannot
move a Thread that has been reassigned.

A rejected Dashboard poll cannot leave its command workers running into the
next attempt. The first failure stops assignment in both text and attachment
lanes; already-started commands retain their deadlines and settle before the
poll rejects with the original error. The same drain boundary applies inside
attachment chunk groups. This lifecycle rule does not establish network health.

The two permanent remote command consumers use
`agent-hub-control-wake-v1`. An authenticated hibernatable WebSocket carries only
an availability revision. The command is persisted before the revision is sent;
the consumer then claims it through the existing immediate durable pull with
`waitMs: 0`. Initial connection and reconnection always perform the same drain,
so a missed or duplicate hint cannot lose or duplicate an effect. Durable queue,
claim, receipt and result identity remain authoritative.

When the wake endpoint is unavailable during rolling deployment, the consumer
uses only an immediate `waitMs: 0` pull at a fixed ten-second idle cadence.
Consecutive transport or storage failures still use bounded exponential backoff
with jitter and `Retry-After`. A successful wake connection and drain reset that
failure state. After a Durable Object accepts the wake capability, it rejects
nonzero waits on its permanent service pull route. User-scoped result and
snapshot waits are not part of this service transport migration.

The deterministic idle budget assumes two permanent channels, a sixty-second
hibernation auto-response heartbeat and a 250 ms immediate-pull p99. The fallback
is bounded to 17,280 Durable Object requests and 540 GB-s per day; the primary
wake channel has zero idle GB-s and 146 request-equivalents per day. Deployment
verification rejects a published budget that differs from these bounds. Durable
Object unavailability remains an observable `503` service state, not an
unhandled `500` and not evidence that a command was rejected or completed.

Each open wake channel requires a matching pong within a bounded deadline after
its heartbeat. A missing pong invalidates the socket and releases the current
wait directly to the immediate durable pull; reconnect performs another drain.
Only that matching pong confirms transport liveness; an availability frame does
not cancel the deadline. Availability revisions are monotonic, and duplicate or
stale revisions do not trigger another pull while a newer revision remains a
meaningful wake hint. Pong and availability frames never acknowledge, claim or
execute a command, so polling remains the single delivery owner and a missed or
duplicated frame cannot create a second effect.

During rolling deployment, a request without `mode` may still receive the
legacy full-body response, and a new runtime may accept a binary response from
an old Worker that ignored `mode=manifest`. This migration guard is removed
after all deployed Workers and runtimes advertise the chunk protocol; it is not
an alternative source of attachment identity or state.


## Whole-message reply context

Version-3 response context identifies an entire original user or parent-agent
body. It carries Workspace/Stream, the existing exact provider-item or user-client
message key and SHA-256 of canonical version/identity/raw body; no range or
rendered-surface hash is synthesized. The command context is explicitly bodyPrefix/bodyLength/isTruncated; bodyLength
is measured from the one captured canonical string in UTF-16 code units. The
exact locator/hash retains the original independently of its bounded prefix.
The existing serialization owner budgets its final prompt to the unchanged
100000 UTF-16 command limit, shrinking only the reply prefix at safe surrogate
boundaries. Selected quotes, typed request and source identity remain intact.
Identity-only overflow refuses before effects. Prompt and structured annotations
are produced together; receipt/retry/queue restoration cannot inflate the prefix.
JSON string contents escape < and the envelope parser consumes one complete
JSON value before its exact closing delimiter. Literal marker text round trips;
malformed/trailing/glued containers supply no source context. These changes do
not mint a new submission identity or reinterpret selected range locators.
The existing annotation normalization, draft fingerprint, queue, receipt and
history own it. A new context owner or submission identity is not created.
Malformed version-3 locators, multiple reply targets or a foreign Stream are
refused before provider effects. Existing range locator versions and general
transport bounds remain intact. See ADR-HUB-134.

The optional user provider locator is navigation evidence, not a replacement
client identity. Client-namespace digests retain empty turn/item fields, so an
existing body proof survives hydration. A retained exact locator cannot match a
different turn/item, role, provider, Thread, Workspace or Stream. Desktop's leading
file envelope contains the same canonical annotations request; receipt, queue
transfer and cold history parse that generated frame without admitting arbitrary
prose before the annotations protocol.

For a user Reply source, canonical body means the confirmed visible user body:
exact receipt/stored display authority, service/file-wrapper projection and
separate annotation cards precede hashing. Ordinary history and exact source
proof share the same presentation owner. Raw retained input is not substituted
for that body. A changed projected body still fails the original hash; neither
normalization nor display metadata can supply or change source identity.
