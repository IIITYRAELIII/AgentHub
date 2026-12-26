# TURN-001 — Terminal turn commit and delivery

Audit byte cursors and completed historical work remain durable across restart.
Removing context measurements does not authorize a history rewrite, periodic
full-history scans or resubmission of provider operations.

## Identity and owner

A provider run is identified by `provider + threadId + turnId`. A terminal
revision extends that identity. The terminal record is the only durable owner of
final status and final content.

The minimal `provider_run_terminals` lifecycle ledger is not a second final or
delivery owner. The managed-run completion boundary records only the immutable
normalized outcome (`completed`, `failed` or `aborted`) needed by external
ownership recovery. It contains
no final content, message command identity or outbox and cannot satisfy or alter
the terminal projection invariants below. Codex's ordinary terminal record
remains authoritative for its final status/content and is also valid lifecycle
evidence; Claude uses the minimal record because it has no Codex delivery
terminal.

OpenCode 2.4.5 uses native session history for managed terminal evidence.
The exact original input and its first subsequent idle marker delimit the turn.
A native clarification applies only at a model-step boundary within that turn.
It must not start another execution. Pending inbox acceptance alone does not
prove steer delivery. See ADR-HUB-676.

## Invariants

- Windows rollout-holder discovery treats Restart Manager `ERROR_MORE_DATA`
  as buffer negotiation: resize to the actual required count and query the same
  session again, without sleeping or retrying a provider operation. Partial arrays
  are never absence evidence. The existing five-second outer process-probe deadline
  remains unchanged; the native loop checks one monotonic five-second script budget
  before/after calls, never restarting it on growth. Native errors, invalid count
  replies and elapsed deadlines refuse. Every acquired session executes its
  `RmEndSession` finally path on managed success/error/timeout; cleanup errors refuse.
  A killed/crashed process cannot execute a managed finally, and no stronger
  termination guarantee or native-absence inference is claimed. Fresh activity,
  identity/UNKNOWN, cancellation and boot guards are unchanged (ADR-HUB-397).

- New terminal payloads with a captured provider-start observation retain its
  exact acceptance timestamp separately from the original accounting/admission
  start. Command reconciliation after restart uses that captured value, including
  explicit unknown, rather than backdating provider acceptance to run creation.
  Existing legacy terminals keep their recorded interpretation (ADR-0123).

- Terminal status, final content, usage identity and last-message identity are
  committed before ordinary provider completion releases admission or queue ownership.
  The administrative local-only disposition below is not provider completion.
- Ordinary Claude turns remain background work on Windows: starting a turn or
  any console descendant must not expose a console window or steal foreground
  focus. Redirected file output and provider process evidence remain retained.
  A new Hub does not reattach the previous worker; current-process cancellation
  still owns its exact complete process tree.
- The post-turn reservation is acquired before admission release. Once the
  terminal is durable, admission completion starts reserved post-turn
  maintenance independently of outbox delivery. A stalled delivery cannot hold
  an otherwise idle Stream in preparation. The existing maintenance reservation
  has an exact identity: cancellation before provider start releases only that
  preparation and wakes the original queued input. Late idle checks and cleanup
  cannot start work or release a replacement reservation. Cancellation after
  provider start is not reported as confirmed without provider evidence.
- Post-turn context idle checks bound awaited rollout discovery and observation
  by one deadline. If the check cannot establish inactivity before that deadline,
  no compaction is started; its reservation is released and the original queued
  input is woken through normal admission checks. The context threshold is
  rechecked before idle observation. Only observations of the same unchanged
  file snapshot may reuse parsed activity during one check
  (ADR-HUB-583-chat-source-and-queue). Late read completion cannot
  resume the abandoned check or start provider work. A read timeout is not
  evidence that an already-started provider operation has finished.
- A Codex `task_complete` event carrying an error is a failed terminal, not a
  successful empty answer. Exact-turn, tail and historical readers retain the
  same outcome. A recognized provider failure category belongs to the same
  terminal revision and its existing outbox and read projections. Free-form
  provider error text is excluded from that metadata. A promptless `task_started`, a missing active-turn projection,
  an App Server `interrupted` status, a lost connection and rollout age are not
  terminal evidence. Current-process observation retains exact identity until
  ordinary provider completion or explicit cancellation. Restart never restores
  an old user run as current execution (ADR-HUB-476).
  Current context maintenance does not generate a user turn. The retired probe
  is a bounded historical exception identified only by its generated reserved
  `client_id`, never by prompt or response text (ADR-0073).
- Automatic old-user-turn recovery is removed: there is no startup recovery
  stage, provider recovery port, reconnect replay, old-run preparation, completion
  lookup or retry through the observer. A failed old Thread read cannot hold Ready
  or new input because no such read is performed for local execution recovery.
- Canonical runtime restoration records each previous local execution's exact
  local disposition in the existing lifecycle store before registering it as
  retained-only. This covers accepted, pre-ACK, legacy and observer records for
  both providers. The local admission owner is gone; the provider outcome remains
  unchanged/unknown. No terminal/outbox, raw history rewrite, prompt replay,
  worker reattachment, native interruption or post-turn maintenance is fabricated.
  Provider-independent history/context reads remain separate operations.
- The disposition binds the canonical saved run/provider/Thread/turn/command/
  Stream identity, including explicit absent legacy fields. A current-process
  run is not restored custody and cannot be released by that proof. A changed
  record or failed durable write refuses the local transition. Startup fails
  explicitly on disposition persistence failure rather than overwriting saved
  state with empty defaults. Historical later-system-boot dispositions retain
  their existing interpretation.
  The saved local disposition preserves its full original custody identity across
  late acceptance telemetry and subsequent snapshots; mutable provider acceptance
  times do not replace it. All run/provider/Thread/turn/command/Stream/start bindings
  still match and the canonical lifecycle store verifies the complete original key.
- Retained old records cannot reacquire the active registry index. They survive
  subsequent snapshots and cold starts while recovery may still need them. The
  local lifecycle owner can omit the record once its durable prior disposition
  and original completed command bind the same run to the current completed
  terminal and its delivered outbox revision. History and durable evidence stay
  with their owners (ADR-HUB-826). Late exact provider events may contribute
  genuine terminal evidence through the existing terminal owner; they cannot
  adopt a newer input or reserve old maintenance over it. Automatic selection
  watchers no longer adopt independently running external work. A new explicit
  input keeps ordinary fresh external-activity/ownership checks and its original
  receipt, queue and attachment identities.
  A generic completion call cannot settle a locally retired UNKNOWN. Only an
  exact durable terminal with the original provider/Thread/turn/run identity
  and committed terminal revision may finalize it. Late nonterminal events keep
  their old exact lookup without reacquiring admission. Late true completion
  never reserves old post-turn maintenance over a newer writer.
- If a previously committed Codex completion is contradicted by a later exact
  rollout terminal for the same provider/thread/turn, the terminal owner uses
  expected-revision CAS to commit a higher revision and its existing projection
  outbox. The original user command is not redispatched and an already delivered
  external message cannot be withdrawn. An absent rollout terminal alone does
  not authorize retracting an older committed completion; it remains a separate
  unresolved evidence case until the completion's provenance is established.
- Optional rollout usage, pricing and tool-metadata reconstruction never delays
  terminal commit or admission release. The terminal audit resumes from its
  durable append-only byte checkpoint and reconciles that metadata afterward.
  A cold exact-turn lookup assembles a record spanning multiple chunks once
  and decodes possible lifecycle records, including escaped event names.
  A cold exact-turn lookup locates the matching turn start by scanning backward
  from the rollout tail, then reads forward only from that boundary.
- Turn-start hooks, managed-run admission, observers and terminal audit never
  capture Git baselines. Task file ownership is handled separately by REL-001
  Task worktrees and the explicit `Await` snapshot.
- The authoritative provider final is retained byte-complete by the terminal
  projection; live-preview bounds must not truncate durable final content.
- A provider completion event is not sufficient evidence to persist a known
  prefix while the authoritative final is still materializing. Terminal commit
  uses the exact reconciled provider final after a bounded settle window. A
  complete exact-turn `task_complete` record from the validated rollout tail
  may supply that final without waiting for unrelated generated-image metadata
  before the tail. Missing, incomplete and interrupted records retain the
  existing full reconciliation fallback.
- A managed Claude result does not release its exact process owner while the
  provider tree is still live. Completion closes input, gives the provider a
  bounded nonzero graceful-exit window, and verifies the exact root and
  descendant identities even when the root has already exited. A remaining
  live tree receives one owner-verified, deadline-bounded stop before terminal
  delivery. Exact stop targets and an unknown-outcome fence are durable before
  the first external stop effect. An unconfirmed stop retains the run,
  descendant identities and the same in-flight stop attempt; it cannot
  authorize another killer by numeric PID alone or after restart. A stop
  intent whose durable write is rejected before any effect is a known
  non-effect: the owner retries canonical completion with bounded backoff
  until storage recovers, without cancellation or restart, including when the
  rejection lands after the stop deadline.
- A provider named by the launch sidecar is owned only through the exact
  fingerprint captured while its ancestry to the exact live root is
  observable, at launch or during ordinary polling. The sidecar token and a
  creation time inside the run lifetime never authorize a stop by themselves;
  a reused PID with a different creation time is never stopped. A captured
  identity is retried until one durable save succeeds, so a restart cannot
  lose it. An entry without an exact fingerprint is only a historical ancestry
  anchor for descendants created inside its closed lifetime, and only while
  its PID is absent. Recorded exit times follow the real exit, so a current
  holder of a root or provider PID that is not the saved exact identity makes
  that anchor ambiguous: the holder is never owned, and an unknown child whose
  known creation time lies outside the anchor's recorded lifetime (including
  the start tolerance) is foreign and excluded. Inside that lifetime an
  unknown child created at or after the holder's creation is the holder's own
  and is excluded; an earlier unknown child inside the bounded historical
  lifetime, a child without a valid creation time, or any child when the
  holder creation time is unknown leaves the tree unresolved. An exited root
  without a recorded lifetime fails closed the same way, with an explicit
  missing-lifetime diagnostic. An unresolved tree is not terminal: completion
  keeps cleanup pending, never reports success, and re-checks ownership with
  bounded backoff on the single owner timer until a later authoritative
  snapshot resolves it; a re-check never dispatches a second stop. Descendants
  captured with their own exact fingerprint remain actionable, but stopping
  them never proves that an unresolved tree has ended.
  On Windows, discovery through a currently live parent PID requires a child
  creation time no earlier than that live parent's creation time. A child born
  before its current parent is foreign even when both were born during the run;
  missing chronology cannot authorize a new numeric-parent descendant.
- Terminal is absorbing: late running, progress, snapshot or reconnect events
  cannot revive it.
  The catalog excludes retained Codex `inProgress` only with an exact
  provider/Thread/turn terminal from the native rollout or durable terminal
  store, and with no contrary native active identity for that turn. A cold
  rollout cache does not erase durable evidence. Different live turns and
  missing or foreign proof retain their own activity. This projection leaves
  admission, terminals and the read cursor with their existing owners.
  See ADR-HUB-342-catalog-terminal-absorption.
- A bounded restart or opened-history-page reprojection may replace a corrupted terminal user
  projection only when the retained terminal payload and command ledger prove
  the same non-empty `provider + threadId + turnId + runId` for every distinct
  Hub command identity. Missing, duplicate or conflicting proof fails closed;
  successful reprojection preserves terminal state and never dispatches again.
- Live, focused, history and badge views derive from the same terminal revision.
  The terminal writer saves the normalized status and public failure category
  with that exact revision in the existing compact ready-answer metadata. A
  replacement revision gets its own fields even when it carries no category.
  Outbox acknowledgement and historical repairs publish the same fields through
  the terminal writer, fenced by the exact revision.
- Once exact terminal history is persisted, the existing last-message projection
  advances before optional accounting and global journal-index work. A slow or
  failed journal rebuild cannot hold a readable final until another user turn.
  The journal uses the project directory captured at admission for the exact
  run. Checkout cleanup, Task removal and Workspace directory changes do not
  retarget that terminal. A legacy managed checkout can be attributed by a
  unique repository key in the configured directories. An unresolved legacy
  turn retains its existing outbox entry.
  The current terminal revision is checked before this publication; outbox ACK
  still requires all canonical projection readbacks below.
- A retry for a pending journal projection can reuse an exact terminal history
  receipt. The history writer commits the receipt with the history and its
  indexes. It matches the provider, Thread, turn, revision, effective history
  input, accepted receipt display data and the canonical Journal rows read for
  the turn reconciliation and model lookups. New or unproven input uses the
  full history writer, and independent missing-history recovery still reads and
  repairs the requested turn. The receipt neither advances journal retry
  eligibility nor acknowledges the outbox.
- Terminal completion and history payloads retain the raw root prompt separately
  from body-only live user projections. Their `clientUserMessageId` is nonempty
  and at most 200 characters; invalid or conflicting provider identity and its
  origin are omitted before `payload_json` and outbox serialization.
- Versioned response-annotation source locators for user, final agent and
  non-final agent provider items attached to the turn prompt are
  retained byte-for-byte through terminal history persistence and reload after
  intake validation; terminal coalescing cannot strip or retarget them.
- Delivery uses a durable outbox. A missing UI ACK retries delivery without
  reverting terminal state or regenerating the provider effect.
- The current terminal payload is held once. The matching outbox revision can
  reference it with an empty payload column, resolved by exact provider, Thread,
  turn and revision. Superseding the current revision preserves its raw payload
  in the older outbox row in the same transaction. Legacy outbox payloads remain
  authoritative for their own revisions. Staged SQLite maintenance removes only
  byte-identical current duplicates in bounded pages. Unclassified legacy command
  rows retain their payload until the existing command migration resolves them.
  The reverse pass restores full payloads before a downgrade to a build that
  predates references. A rollback pair containing a release that can write
  references keeps its target under guarded pointer custody in both directions.
  A retained installer that only understands the legacy rollback field cannot
  reactivate the writer or select the older reader.
  Current rollback and failed-install recovery check storage compatibility
  before selecting a reader that predates references.
- A runtime snapshot can also reference an exact outbox revision for a legacy
  completion after the handoff verifies both durable copies and the restored
  legacy body. Supersession preserves the referenced revision for late
  consumers. A changed notification retains its own body until its handoff
  succeeds. Snapshot references do not acknowledge or reschedule the outbox.
- An exact later provider terminal may correct a previously committed Codex
  status through the same revision-CAS owner. Its new revision reprojects
  history, journal and command outcome without a second ordinary completion
  commit or Telegram notification, even if the older notification ACK is
  missing. Old unsent Telegram intent is retired; an uncertain external attempt
  stays recorded as superseded-uncertain but cannot be retried. Queued Telegram
  delivery verifies the exact current revision before an external send and
  retires a superseded item on reopen. A late ACK for an already issued attempt
  may still be recorded; an external message already sent cannot be recalled.
- Recovery may stage a bounded batch of exact outbox revisions and perform one
  shared journal projection. Every revision remains unacknowledged until its
  history and journal data are persisted and the shared projection succeeds.
  Projection failure preserves retryability; a superseding revision retains its
  own delivery identity. Ordinary live completion does not wait for a batch.
  Independent revisions within the existing at-most-16 batch prepare concurrently;
  each retains its own claim, history, terminal-revision and readback fences.
  Shared journal input keeps the original page order. After the flush, individual
  persistence fences are admitted together through the existing state owner so
  it can coalesce snapshots; each ACK still waits for its covered durable save.
  The next batch starts only after every admitted delivery has settled.
  Startup reconciles outstanding command intents before Ready. History, journal,
  usage and Telegram recovery start after Ready. Writing repaired history leaves
  the outbox pending until its durable readback and ACK. A verified
  terminal completion date retains its revision in chat history across restart
  while the journal catches up.
- The durable terminal outbox is the sole retry owner for terminal projection.
  A projection revision is acknowledged only after canonical readback confirms
  its exact journal record, matching immutable accounting fields in the
  deterministic usage fact, and a turn index produced from a journal revision
  at least as new as that record. The index and its source revision are replaced
  atomically by the existing journal projection owner.
  An already-complete projection is acknowledged without rewriting richer
  display metadata or account attribution. Projection-only recovery never
  repeats the provider turn, command trace or Telegram delivery.
  An older terminal payload can omit the completion time or carry no reported
  usage. If exact terminal evidence establishes a valid completion time for that
  identity, recovery uses it to correct the journal, turn index and usage fact before ACK. Otherwise it
  can retain the valid time already stored for the exact journal turn. Both
  paths preserve independently reported journal usage. The managed history and
  completed answer list use the same proven time without changing retained raw
  terminal evidence. The index and usage fact
  must match the journal record. Explicit image counts and accounting
  estimates must also be covered according to the same normalization and merge
  rules used for a journal write. Recovery persists the exact terminal
  history and checks its current revision before saving and acknowledging the
  outbox. Terminal payloads retain their original time and usage evidence.
- Ordinary Codex terminal revisions retain the completion time of the same
  exact provider, thread and turn, including when the in-memory completion is
  gone. Recovery of an older outbox revision with a missing time reads the
  latest valid prior revision of that identity, then exact provider terminal
  telemetry. A verified later status correction still owns its own time.
  Observation, retry and commit clocks are separate from completion time.
  If recovery resolves a time from terminal evidence, the exact-revision
  outbox acknowledgement also updates the ready-answer index in the same
  SQLite transaction. Raw terminal timestamps and read cursors stay intact.
- The configured `TurnEndDeliveryService.recoverJournalCompletion` supports a
  read-only preview and an explicit addressable apply for a legacy Codex
  terminal revision with missing time. The caller pins the current terminal
  revision and the exact erroneous journal timestamp. The standalone
  `turn-completion-recovery.mjs` command supports only read-only preview.
  Apply uses the configured owner through `recoverCompletionFromDatabase`.
  A turn-local interprocess lock protects the pinned revision through mutation
  and readback. Writers changing a legacy revision with a missing timestamp
  share the lock, and ordinary valid first or repeat commits keep their existing
  SQLite path. The journal owner preserves the original timestamp and updates the same
  local usage fact and rebuilds the affected day indexes. Retries can finish
  the projection after an interrupted apply. The operation does not reopen
  the outbox or replay provider, history, command or Telegram effects.
- Transient SQLite busy/locked and journal-revision conflicts receive one
  runtime-scoped, bounded single-flight retry with capped backoff. Conflict
  recovery re-reads the exact projection before another write. A retry of an
  already durable terminal cannot infer its historical account from the
  runtime's current ambient account; independently persisted attribution may
  still be retained or enriched by its existing evidence owner.
- Projection recovery reads only projection-pending outbox rows in durable
  least-recently-attempted order. A bounded page of permanent failures moves to
  the back without starving later rows. Exhausted fast retries and enumeration
  failures remain eligible for the existing owner's low-frequency pass; no
  zero-delay full-page loop is allowed.
- A later user turn cannot suppress or mutate the previous terminal entity.
- Projection overlays the exact latest terminal independently of a later active
  turn, so both entities remain visible in provider sequence.
- Managed Codex completion commits the final and known response attachments
  with the exact pending discovery record. It releases admission before
  optional rollout discovery. This discovery resumes after Ready on restart,
  reads only the committed turn, and can add attachments in a later revision.
  It never restarts the provider turn or delays the next admission. A failed
  or incomplete scan retains the record and retries outside the terminal transaction.
- Generated response attachments belong to the exact provider turn and are
  materialized into both the terminal completion and its history snapshot.
  Importing a file for live history is not evidence that terminal persistence
  contains it.
- A richer exact-turn terminal revision supersedes an earlier empty revision.
  Notification deduplication must not discard generated attachments merely
  because the same terminal identity was already delivered without them.
- Attachment projection may update the same final card after a short bounded
  materialization delay, but it must not require a page refresh, reopening the
  Stream or another user turn.

## Generated attachment runbook

When a final answer mentions a generated image but the final card has none,
inspect the chain in this order:

1. Confirm that the provider created the image under its generated-image root.
2. Confirm that the rollout associates the generated-image source with the
   exact terminal `turnId`.
3. Confirm that the attachment importer created the durable private copy.
4. Inspect `provider_turn_terminals.payload_json`: both
   `completion.responseAttachments` and `history.responseAttachments` must
   contain the same generated attachment IDs.
5. Confirm that the latest terminal revision, rather than an earlier empty
   revision, reached the projection outbox and final card.

Required regression coverage includes direct ImageGen, multiple ideate outputs,
an empty terminal delivered before a richer generated-image revision, and
exclusion of viewed or supplied input images from generated response outputs.

## Payload-free transport memory observations

The existing Codex transport diagnostics expose fixed RPC classes and wire-byte
counters, without payloads, arbitrary method names or Thread/Turn content. Byte
counts use the existing decoded UTF-8 JSON-line boundary, excluding its framing
delimiter, not retained heap measurements. They do not reconstruct invalid UTF-8
bytes already replaced by the existing decoder. Active full-read page volume sums received page envelopes
(including duplicate items); it is an inclusive wire-volume proxy while that
read is assembling its result, not an exclusive allocation estimate. Hydration
queue occupancy ends at replay; it does not measure downstream callback memory.

Only 64 recent dispatched timeout identities are retained for diagnostic
attribution. Eviction is counted; an unmatched reply has an unknown request
identity/classification rather than inferred timeout or zero bytes. This window
is not a receipt or recovery authority. Counters survive within the transport
instance across child generations, and recorded request/observed generations
remain separate. Normal timeout outcomes, full history and attachment content,
request dispatch, hydration ordering/coalescing and terminal owners are unchanged.
Observations do not establish a memory fix or authorize another provider read.
