# RST-001 — Restart and maintenance recovery

## Independent local emergency panel

The Windows installation has an independent RuntimeHost entry for emergency
control. The installed panel release remains pinned separately from the selected
server release so a failed or older branch cannot remove access to the panel.
An installed package can advance the pin to a verified newer panel capability.
Branch launch transfers the panel after the exact launch receipt reaches Ready.
The transfer leaves the Ready Hub and its turn admission unchanged.
For a branch launch after turns, the panel uses the selected runtime's
admission scope when a Windows alias and the physical installation path differ.
The scope is read over authenticated Desktop IPC and must resolve to the same
installation and data directory. Refusal diagnostics keep the original
operation ID and bounded cause codes in the existing receipts and trace.
The browser's Server tab embeds the independent panel in a collapsed section.
An authenticated local session grants an expiring embed URL scoped to its exact
parent origin. The local browser entry opens Hub only when the running local
instance proves readiness, and otherwise opens the full independent panel
without changing the Hub runtime. See ADR-HUB-643.
The separate Agent Hub Window shortcut opens or focuses one branded Chromium
app per runtime installation. Its native owner and private Playwright pipe
are independent of both Hub and the management panel. The same Page displays
the proven Ready Hub, shows the independent panel during a stop or update,
and restores its last Hub route when the listener proves readiness again.
After displaying a Ready Hub, the window switches to the panel on the fifth
consecutive unsuccessful readiness probe. A successful probe resets the count.
A failed attempt to reestablish the local session or load its replacement
document keeps the last displayed chat subject to the same five-probe rule.
The window admits agent calls only after confirming the session and loading
the Hub document successfully.
When no Hub listener can prove startup or readiness, opening the window
shows the panel immediately. A loopback listener that proves its active
startup generation opens the existing startup screen in the same window,
using the saved Hub route when it belongs to that origin. The screen follows
the existing stage model. Its startup session permits only the shell and
stage reads, including after the web routes become active. The window
upgrades that session after DOMContentLoaded and confirming readiness of the
same generation.
This enables the working interface and its agent calls.
When the listener issues a startup session, the window records its document
at verified navigation commit. A working session issued during entry waits
for DOMContentLoaded before agent calls can resume. While the startup document
is shown and Web is enabled, missing HTTP probes keep it on screen as long as
the configured data directory's single-instance channel remains held or its
status is inconclusive.
After the existing five misses, confirmed channel absence or an explicit Web
disable opens the panel.
Channel presence preserves the display only. Ready proof and session
promotion are still required for business routes and agent calls.
The installed shortcut shows the cause of a failed open and the launcher log
location without launching the ordinary browser. If the worker exits before
confirmation, the report gives its exit code and available stage and error
from that same open attempt. An incomplete pinned Chromium cache with an
installation marker and a missing executable is repaired before launch. The worker confirms the
window after loading and branding it. Closing it leaves Hub and the panel
running. Restart and package update preserve an existing independent window
and leave a closed window closed. On the first upgrade, a legacy chat exits
with its Hub, while a legacy management window stays open until the user next
invokes the shortcut. The shortcut then joins the legacy owner before opening
the replacement. The ordinary browser shortcut retains its existing entry.
Neither shortcut submits a runtime action.
The Windows installation also creates one Desktop shortcut for the fixed local
entry. Repeated installs preserve an existing shortcut and respect user removal.
An interrupted shortcut publication resumes from its exact staged shortcut;
absence of both the staged and published shortcut is not a reason to recreate.
Creating it offers one automatic open when the Hub and interactive desktop are
ready. The Hub consumes the exact shortcut's first-open proof before opening
the window; later startups and updates do not reopen it.
When recovery restores a Host that lacks the app command, the existing stable
file transaction removes only shortcut bytes whose creation proof still matches.
If a user takes the old shortcut's name during recovery, rollback preserves the
user file and retains the displaced shortcut. Unavailable Desktop cleanup does
not block restoration of the older Host.
The installer verifies displaced bytes before retiring them. Restoring an older
Host can retire an exact staged shortcut from an interrupted publication even
if the final shortcut was never moved into place.
See [ADR-HUB-725](../decisions/ADR-HUB-725-independent-chromium-window.md).
The independent HTTP listener binds to loopback and accepts a command only
with its same-origin panel token. A disconnected health endpoint does not
establish process absence.

Explicit emergency restart joins the exact installed Host Job and can end
active turns immediately. Emergency Stop uses the same retirement proof and
does not launch a replacement. The durable local original precedes retirement, has
one native launch permit, and settles Ready only for the selected release and
the newly launched Host/Node pair. A different Ready settles a previous
launch as superseded only after the old native cohort is proven gone. An
explicit retry may retire a still-live exact previous launch and records its
original outcome before admitting the next command. Interrupted turns and durable commands keep
the existing recovery semantics. Ordinary restart keeps its drain policy.
Branch preparation uses the selected connected Git reference and exact commit,
a detached source checkout, and the pinned external builder. Preparation
precedes retirement. The panel lists the current connected development and
publication branches. Archived preparation refs and release-owned working
branches remain under their release owners. A selected branch is recorded in the
verified runtime manifest closure and kept through normal restart.
Existing installation ownership publishes the candidate.
For a package declaring an essential runtime dependency, the recipient and
branch preparation owners verify or provision it before the retirement boundary.
Installation checks the same requirements before pointer publication. Failure
names the dependency and leaves the previous runtime and its settings in place.
The existing dependency-free capability of historical packages is unchanged.
The pinned Pillow probe reports its interpreter over encoding-independent JSON
and verifies the returned executable before publishing the receipt. An unreadable
interpreter path in a historical receipt is repaired under the same dependency
lease when the first uncached thumbnail needs it. Verified environments and
working receipts are reused. See [ADR-HUB-696](../decisions/ADR-HUB-696-windows-text-boundaries.md).
Source installation submits its configuration to the runtime installation owner.
The owner prepares dependencies before writing settings, carries the saved usage
sync address into the new configuration, and publishes the pointer only after
the configuration and required secret are ready. Failed pointer publication
restores the original configuration when the installer still owns its writes.

The standalone and embedded panel render the same two control groups: Hub
management and branch launch. Feedback and reconciliation for those actions
remain in the corresponding group. See ADR-HUB-643-two-control-groups.
The desktop-width groups share the height of the taller group. Embedded sizing
tracks content changes from the signed frame, and the narrow layout stacks the
groups without hiding their controls.

## Manual lock recovery (ADR-HUB-599)

The authenticated local lock API reads evidence independently of the server.
An unavailable Desktop IPC connection makes live state unknown. Durable task
rows and on-disk lease observations remain available through their own readers.
The API uses the existing loopback Origin and session token, then uses
authenticated Desktop IPC for actions that belong to a live Hub.

Manual retirement of an interprocess lock requires the observed native file
identities and exact owner. The interprocess owner admits retirement only
after proving that owner dead, mismatched or already released. A replaced
owner, an ambiguous record and a failed read keep their own dispositions.
The local command receipt records the effect and returns a fresh read of
the resource on repeat. Loss of the action reply never reruns a Task,
Git operation, installer, or input.

The local caller saves the exact manual stop result before acknowledging it
to Desktop IPC. Retrying the same panel command after a lost reply reads that
receipt. A cancelled context reservation cannot start compaction or rotation
after a wait. The exact reservation enters starting before the provider call.

An installer wait can be refused through its maintenance original while the
verified v2 waiter is still in the open wait phase. The request binds the
original and revision. Native-stop admission and wait cancellation contend
on the same CAS. A committed stop permit is still governed by the installer
and native retirement owners.

## Application and independent package boundary (ADR-HUB-463)

The application owns status, Ready evidence, maintenance admission, package
installation and original maintenance receipts. Independent pinned build/ZIP
and recipient installer tools use the explicit JSON maintenance CLI. They do
not require a release operation, generation, freeze, recovery or publication
API. Startup runs no release worker, automatic continuation or finalization.
Historical records remain unchanged. RuntimeHost/process/pointer, UNKNOWN,
backup/restore and Ready invariants below remain mandatory. `publication-lock`
and its Windows native publisher remain installation mutual exclusion.

The original OpenCode managed path and historical 2.4.5 manifest remain
readable. Required application dependencies still use the existing pre-stop
preflight. Provider CLIs use the incoming runtime's recommendation list and
provider-local activation after startup under UPD-001. This allows an old
management window to apply the package without having to understand the new
reconciliation. A provider failure does not reverse the Hub update or block
the recommendations for other providers. It does not change exact Ready or
installer checkpoint rules. See [ADR-HUB-770](../decisions/ADR-HUB-770-recommended-provider-cli.md).

Terminal outbox cleanup and its reverse pass operate on a staged SQLite copy.
Rollback to a runtime that predates payload references refuses before changing
the pointer while the database has references or a capable writer is live.

## New owned replacement Job (ADR-HUB-450)

The native launcher still proves the suspended replacement is outside every
inherited Job before assigning its fresh per-Host Job. The resumed Host admits
that Job only through the same launcher's one-use local entry connection: native
pipe peer PIDs, pinned live launcher image/security identity, original operation,
exact child PID and actual Job membership must agree. A matching Job name or
an environment flag alone grants no admission. Foreign/inherited/unknown entry
refuses before Node. This proof does not forbid later foreign reassignment.
Existing Ready/commit/abort, whole old-Job refusal, lost-reply UNKNOWN and joined
cleanup remain unchanged; no second launcher or new execution deadline follows.

The same Host validates at most two manifest members concurrently. Each member
still receives fresh path, reparse-point, size and complete-byte hash checks.
Success requires every member; a refusal joins all started validations and
closes their handles before returning the original first-in-manifest error.
No Node starts before this join. Later members are not admitted beyond a known
failed prefix. This is local startup I/O overlap, not cached verification or a
new global worker policy. Numeric counts distinguish actual open/stream overlap;
summed member durations can overlap and are not additional wall-clock time.

## Public update initiated by an active Hub agent

A capable runtime admits one exact package maintenance original before stopping.
Its public installer acknowledgement identifies `yield_current_turn`. The active
agent finishes its existing response and turn so the restart owner can drain work.
Readback of the same known pending original carries that handoff after a lost
reply. UNKNOWN and terminal outcomes never grant another install or stop.
The existing native continuation must survive retirement of the initiating
Node/provider Job, then prove that entire old cohort closed before backup,
installation and one replacement launch. The same original's settlement, exact
Ready and retained conversation/configuration/data establish completion. The
non-protocol legacy manual bootstrap keeps its external-operator boundary.

### Bounded owned retirement and incoming continuation (ADR-HUB-429)

Before the initiating turn yields, the incoming verified public package binds
one independent native continuation to the SAME maintenance original. Its
manifest, Host, entry, request and original binding are immutable. The old
protocol1 controller retains ordinary final response/drain and its old native
attempt. Incoming admission neither replaces that executor nor holds the root
gate while waiting for it. Kernel handle/birth or positive process absence
proves old native closure before a separate recovery intent is admitted under
the existing root gate. The prior row, native attempt and input remain intact.
Only a positively closed pre-backup attempt qualifies. Installing, launching,
foreign or unproved effects retain reconciliation and never replay.
If the ordinary controller settles the same immutable original during incoming
admission, intake returns that canonical terminal without a yield instruction.
An unchanged original binding is required before resolving a bridge error this way.

The native owner captures the exact old Host Job and process handles before
retirement and proves itself outside every Job. After a bounded graceful period
it may durably authorize forced termination of that exact held Job, then joins
its writers. A complete Job PID list and signalled process handles establish
retirement. ActiveProcesses alone and elapsed time do not. Unknown membership
or foreign/live reused identities refuse. Other installations and processes
outside that held Job remain outside the termination authority. Historical
work and UNKNOWN effects are retained across forced closure.

Host manifest verification/admission and Node Ready have separate bounded
observation phases. Exact Host admission starts the Ready budget. A timeout
retains UNKNOWN and one launch intent; later startup may settle the SAME
original. Definitive joined installer failure retains the failed update and
uses the existing verified previous-current recovery path. It grants no
second install, data replay or rollback on an ambiguous installer outcome.
Remove the incoming protocol1 compatibility route when all supported installed
sources can admit an incoming executor before their ordinary controller arm.

## Explicit package next attempt (ADR-HUB-398)

### External package scratch and closed acceptance disposition (ADR-HUB-422)

New package handoff preparation creates its owned scratch alongside the verified
external public installer. Ambient TEMP does not choose a backup destination.
The binding retains the scratch directory's physical identity. Preparation and
the actual pre-stopping preflight prove an external physical parent and absent
backup destination. Replaced, linked, internal or occupied destinations refuse
before stopping. The stopped backup repeats these guards and keeps exclusive
creation, complete durable scope, SQLite reservations and integrity checks.

A closed isolated acceptance original has one explicit maintenance-owner
disposition for the exact pre-backup internal-destination refusal. Fresh original
revision, complete binding and row digest, closed acceptance marker/fence,
physical runtime/data custody, unchanged old pointer/full payload/stable Host,
retained selected data and exact public assets must agree. Eligibility requires
the typed owner proof or the narrowly pinned protocol-v1 revision7 owners in
ADR-HUB-422. Generic UNKNOWN or historical error text cannot authorize it.

The SAME original stores the entire prior UNKNOWN row and one durable disposition
intent before native admission. The native owner retains the existing root gate,
and the existing physical installation lease excludes concurrent pointer writers
through fresh current/data checks and the canonical disposition write. It
requires all recorded old/native/launcher processes closed (a reused live PID
refuses), and verifies any surviving original Job is empty. An unavailable Job
query refuses. Its fresh handshake is repeated immediately before settlement.
The closed fence remains in place. Only this qualified original becomes FAILED
with `retained-stopped-current`, retaining its graceful retirement, native attempt,
backup refusal, input and history. This disposition invokes neither installation
nor launch and grants no generic NO_EFFECT, reset, automatic retry or reopen.
An admitted or lost reply is read on the same request. A mismatch leaves UNKNOWN
and its original history intact. Normal future automatic updates require a new
isolated acceptance with the corrected mechanism, independently of this closed
case. Remove the pinned legacy route after the addressed originals are settled.

Package preparation and the actual controller preflight verify the inspected,
digest-bound package, manifest identity and exact current installation before
stopping. The autonomous recipient checks the exact previous installation and
package identity before admitting retirement or backup. The current recipient
owns that decision and the stopped install. It uses the selected package's
verified filesystem and installation primitives without executing its archived
installer policy. The stopped installer repeats its stopped-writer, immutable
release ID and manifest checks. Any
explicitly selected verified package is eligible regardless of the ordering of
its version or build number. See ADR-HUB-464-manual-restart-launch-authority.

After a positively joined nonzero installer exit, the same native owner may
restore only the unchanged admitted current: physical roots, current pointer,
manifest bytes, complete payload, stable Host and native retirement must still
verify. It persists one recovery launch intent and uses the existing one-use
Host admission and exact original/release/PID Ready proof. The update settles
FAILED, retaining installer error, backup, native and attempt history even when
the previous runtime is Ready again. No install or launch is replayed. Signal,
timeout, lost reply, changed/partial current or unknown ownership remains
reconciling; this is not permission to roll back or reset an original.

A definitively failed package original remains readback-only under ordinary
intake/bootstrap and generic terminal transitions. Only an explicit existing
maintenance-owner `resume-package` may admit its next attempt: exact immutable
business input, failed revision/binding, fresh current release/PID/pointer/
manifest/instance, identical public assets/selection and physical roots are
required. Positive controller-owned pre-stopping backup-preflight failure
evidence, or the bounded protocol-v1 revision proof below, is required;
historical error text or absent effects is insufficient.
UNKNOWN, prior native/backup/launch admission, an undrained old invocation,
stopping and a competing active restart refuse. No old receipt is rewritten.

Every prior failed attempt/result/binding is retained in the same original's
history. A fresh attempt still uses ordinary work waiting, stopping, native
retirement, strict stopped backup, installer and one-launch/Ready guards.
The retained exact continuation request is idempotent before preparation and
after process reopen; a lost response never grants a second install/spawn.
Changed input/CAS/current/assets/ownership refuses. No new update identity,
terminal reset, effect replay, separate ledger or inferred pre-stop authority.

Protocol-v1 compatibility admits only a first untyped failed terminal at revision
2, with schema1 exact package binding and no earlier attempt/recovery/history or
native/bootstrap/backup/launch admission. Creation is revision1; every native
package dispatch first awaits a committed nonterminal package intent, and a later
failure consumes another revision. This positive topology cannot describe a
failed revision2 after such dispatch. It establishes eligibility before package
intent, never retroactive global NO_EFFECT or a fabricated typed pre-stop proof.
Unknown schema, later revisions or partial/UNKNOWN outcomes retain readback-only
history. The complete old row and its binding are copied unchanged to attempt
history; new recovery metadata records the distinct compatibility authority.
Remove this compatibility route once untyped first-attempt records have received
their addressed disposition. It has no automatic scheduling or adoption path.

All production entry points, including direct Telegram polling, consult the
actual controller's in-flight join before continuation preparation and again
at the existing mutation/CAS boundary. Recovery must finish before that join
clears. Readback of an already admitted identical request stays idempotent.

An isolated whole-update check uses actual application and native owners with
separate data, secrets, IPC, ports, current/releases and owned processes. A
hash-bound root-contained acceptance import may control only external peers
and deterministic I/O scheduling. Ordinary production and recording startup
do not inherit that import or ambient NODE_OPTIONS. Local transport and fake
external providers do not establish public TLS or account acceptance.

After acquiring the existing instance owner, the same MiniAppServer may bind its
configured listener before infrastructure integrity completes. That starting
listener opens no journal and exposes only existing static startup assets,
health and local session handshake; data, events and business intake refuse.
Its exact host/port and existing auth remain fixed. Configuration after safety
does not activate intake: the existing ordinary web start owns activation after
application ports bind. Startup failure drains both listeners before releasing
instance ownership; an unjoined close refuses that release. Serving this shell
is neither business availability nor Ready.

Startup's existing SQLite recovery coordinator retains both admission locks and
the detached DB/WAL copy until its full inspection worker has replied and exited
and inspection cleanup has completed. Worker transport, I/O or cleanup failure
cannot certify health or publish Ready. Mapped live SHM is neither copied nor
modified; corruption, quarantine, intent rollback and replacement keep the same
owner. No saved healthy flag, size/mtime/TTL shortcut or new recovery ledger is
introduced. See ADR-HUB-297-startup-inspection-phases.

The early listener and ordinary startup project the same ordered stage list and
process generation from the first HTML or health response through Ready. An
observed retirement or backup under the original maintenance ID opens that same
view in an existing browser. A transport failure preserves the latest known
stage as stale and grants no restart evidence. During stopped backup, its owner
can temporarily answer only the loopback health read with numeric copy counters.
It joins that listener before apply or replacement and does not open business
intake or assert Ready. See ADR-HUB-590-unified-startup-progress.

Installed sync-endpoint migration (ADR-0329) belongs to the existing runtime
installation owner before stable-file/pointer publication. It does not launch
or restart Hub, enroll a device or write journal/credential/cursor files. A
retained new config key is backward-compatible with the old runtime after a
failed cutover; retry must preserve it. Original release identities and unknown
effects remain under their original owners.

## Background storage policy (ADR-0126)

The released runtime can use its three retained owners with an exact known v4
registry that contains additional historical owners (ADR-HUB-425).
The retained registry and historical child receipts stay in their existing
store. The first background or approved pass reserves already pending historical
receipts for addressed reconciliation before it can admit a fresh intent. The
retained receipts do not consume the background admission budget. Fresh eligible
artifacts use the normal preview, intent, lease, and reconciliation. Unrecognized
registry shapes still defer.

A Task-native transport with an absent adjacent capture checkout may use the
same bundle owner if the Task is closed and its original native integration and
Task/MCP evidence are terminal. The canonical source's durable publication and
managed dev ref must anchor the exact input/merge commits and every advertised
commit. Tags require their exact original tag ref. The owner verifies bundle
prerequisites and complete local object connectivity without fetching,
reconstructing the checkout, or letting a Task/private ref or alternate stand
in for published history. The registered source may verify the exact durable
publication through the already owned standalone publication clone when its
origin/main lags. The existing dev lock has bounded admission and holds the
ref evidence through the Windows sealed file effect. Changed inputs, a
reappearing checkout, or an unresolved original retain the bundle. A lost reply
reconciles that same original transport and never starts a second delete.

Normal installed startup schedules versioned storage maintenance after actual
ready, then periodically; update installation itself does not launch the runtime.
Test/recording/acceptance isolation and development do not construct production
cleanup owners. During ordinary active turns, only the automatic runtime-package
and update-backup owners can admit work. Storage maintenance reuses the
existing maintenance-operation store in its own runtime scope; it is neither a
user turn, a dispatch reservation nor a restart UI marker.

Bounded owner discovery and previews precede durable artifact admission. An
eligible preview whose pass budget is spent may persist on the SAME canonical
unadmitted child and bounded parent pending list. It is reusable only for the
same runtime release, exact candidate and approved binding. It never replaces
the artifact owner's fresh prune validation or grants authority after the
cooperative admission budget. Restart recovers that child through the existing
store; release drift requires a new preview on that SAME unadmitted identity.
An admitted or uncertain effect still follows original-owner reconciliation.
A lost reply remains with the SAME original child and is reconciled, never replayed as a
new delete. Reconciliation rotates pending originals while fresh eligible
artifacts can use the same pass's remaining time and units, including artifacts
from the same owner. Before creating a child, admission checks the existing
parent metadata byte budget and reserves room for progress. If no space remains,
the discovery cursor stays on the same candidate until reconciliation frees space.

A manual restart checks the current storage-retention pass before entering
cutover. If a pass is still active, the original restart settles as a pre-cutover
failure, input stays open, and the pass keeps its lease and original intent. The restart trace
identifies the phase that was in progress without recording its binding or paths.
Once installer cutover starts, storage retention defers effect admission and
keeps its automatic retry for a still-Ready runtime. Shutdown cancels future
passes and drains the actual effect before closing stores or releasing the
instance lock. A timeout does not prove the child stopped. Policy v1 owns
redundant completed/published native merge transports. Policy v2 adds only
explicitly retired runtime bodies with exact current-pointer custody, fresh
current/rollback/running/prepared/source pins and original child identity. The
public source-free manifest remains an exact current/rollback pin when its raw
manifest hash and physical root match the existing installation binding.
A separate well-formed manifest without a sourceRoot declaration supplies no
source dependency. Its omission alone grants no retirement authority. Explicit
invalid sourceRoot values, unreadable manifests and changed current/rollback
bindings still defer. Confirmed absolute source dependencies remain pinned.
The same installation pointer can recover a free retirement slot from an
original Local Window branch Ready receipt matching the present release and
commit. Before native launch, the original retains the installer's current
manifest hash and physical directory binding. Ready and its reconciliation
carry that same observation. Discovery compares both the raw manifest and
physical directory against it. Legacy receipts carrying only release and
commit leave the directory outside automatic retirement.
The existing Local Window dispatch lease protects branch reuse, with dispatch
acquired before the installation lease. Pending launches, selected releases,
rollback and the independent Chromium window remain protected.
In explicit technical artifact disposal only, the signed live set may supply
the exact original prepared manifest for an unselected source-free body.
The owner verifies the original bytes against the packaged parent digest and
the live release root binding, then follows the recovered source and its Git
dependencies under the installation lease. This proves source reachability for
that disposal, without admitting the runtime body for retirement or changing
current/rollback custody. See ADR-HUB-685-prepared-source-proof.
No whole-body rehash is added before each batch; installed custody, bounded
manifest reads and the existing native per-batch content guards remain owners.
Automatic cleanup favors completing one productive runtime package under its
original operation. A partial batch checkpoints progress and keeps the next
pass short. Other owners retain their pending and discovery order within the
shared budget. A pinned or unconfirmed package yields priority without
settling its original or losing its existing custody.
For a pruning record whose original is absent from the maintenance store, the
same owner verifies pointer custody and protects present replacements.
It can settle an absent name or continue the exact remaining body through a new
durable admission recording the missing operation ID. The old row is never
recreated. An existing original always stays on its own reconciliation path.
See ADR-HUB-796-runtime-retirement-recovery.
An active lease may reuse its verified runtime native producer between batches,
without retaining target handles or target verification. After producer readiness
and source verification, the runtime owner rechecks its leases and stop or cutover
fence at dispatch. A deferred batch keeps the original and uses no producer sequence.
Each reply identifies
one invocation; it is not a maintenance original, retry or replacement ID.
Missing/invalid replies remain unknown and join the real child before rejection.
A failed binding cannot restart within that scope, including after another
resource runs. Other independently admitted resources retain their existing
guards. Shutdown closes the bounded producer lifetime before releasing the
owning lease; no process timeout or abort abandons native work. See
ADR-HUB-385-runtime-native-executor.
The same finite producer scope covers native-capture retirement without caching
target handles or checks. A failed capture binding cannot restart inside that
scope; producer failure drains/joins before rejection. The existing maintenance
original preserves its batch sequence/latest bounded timing summary, while the
existing rotating Task timing recorder flushes failure and final producer-join
observations under that original. Process reopen creates no retry authority;
original-owner reconciliation and full fresh leased archive proof still apply.
See ADR-HUB-385-native-capture-executor.
See ADR-HUB-363-source-free-runtime-pins. The same owner also permits only
the exact compile-proven historical Whisper cache described
by REL-001/ADR-HUB-385-generated-runtime-cache. It retires before its manifest
source in the SAME original batch. The existing pruning record retains exact
pre-unlink directory custody to reconcile cache/directory reply loss; it grants
no name-based empty-directory waiver or separate ledger.
The manifest, pointer custody, UNKNOWN interpretation and native batch bounds
remain unchanged. Unknown or foreign generated data still refuses.
The reviewed owner-list append
preserves v1 pending intents. Partial batches remain
attached to the same admitted child; unknown outcomes are not replayed as new
deletion. An older or unknown registry/version defers without clearing state.
Policy v3 appends only redundant release-generation bundle transports after the
original release owner proves its exact current generation completed, all approved
publication targets applied and hash-bound validation/finalization receipts applied.
The release filesystem owner rechecks original capture/clone/object connectivity
under its existing per-generation lease and native single-file deletion custody.
Known v1/v2 registries preserve pending children when appending this owner; unknown
registries and rollback remain fail-closed. No replay/publication/Task transition,
recursive generation deletion or age-based legacy adoption follows from this policy.
Other persistent artifacts
remain under their existing cleanup contracts and are preserved until those
owners supply their own verified eligibility/effect adapters.

ADR-HUB-385 extends the existing native-merge-transport owner with a distinct
native-capture-retirement-v1 :repository resource. Its legacy bundle IDs and
pending originals retain their meaning. The new resource archives every local
Git object and raw non-object file in the owned immutable object store before
admitting handle-bound repository retirement. Exact terminal Task/MCP evidence,
publication, source/alternate pins and original native composition verification
remain required. Archive intent and pruning intent precede their effects; partial
or lost replies retain the SAME child. Historical readers consume its verified
archive, while live integration refuses to reconstruct a retired capture. New
native provisioning shares only immutable object files with independent metadata;
existing release holders remain standalone. No new database, maintenance registry,
Task closure, UNKNOWN settlement or generic directory scavenger is introduced.

HUB-425 adds the explicit `release-selected-repository` adapter described in
ADR-HUB-425-selected-technical-repository-retirement. Its distinct typed original
binds a literal completed technical clone and published selected source evidence.
It preserves every local Git object and raw index/refs/config/worktree before
unlink. Existing Task, repository, release Git, installation and archive leases
cover the finite series. Each joined native result is persisted on the SAME
original before the next batch. UNKNOWN, failed progress persistence or changed
mutable authority stops the series. Historical readers use its exact verified
archive, while current-checkpoint consumers prevent retirement. Background legacy
discovery and transfer of a native-dev UNKNOWN original remain unsupported.

The exact canonical v4 owner list may append this explicit adapter. Known v1/v2/v3
prefix registries may reach that same list through their supported upgrade.
Existing pending entries and UNKNOWN child rows retain their identities and
bindings. Foreign lists, policy drift and rollback refuse. Normal composition
registers the adapter with empty discovery, but its pending children wait for a
fresh `runApproved` input. Background cadence preserves them and continues its
other owners. Independent claim custody at `task-custody/<epoch>/repository`
participates in the fresh Git/common-directory/recursive-alternate borrower proof,
including a borrower attached after an earlier positive batch.

The canonical Task Git owner may explicitly retire a separately typed completed
Task private Git artifact below its ignored WIP (ADR-HUB-425-task-git-artifact-retirement).
The source directory, branch, archived card and original lifecycle rows remain.
A new literal maintenance disposition is not a fabricated historical creation
receipt. Existing Task execution must be terminal; retained-unknown effects stay
unchanged. Every private/unreachable object and distinct staged/raw/working
version is archived before native unlink. Independent claim custody, live or
unresolved originals, runtime/source pins and recursive borrowers retain the
artifact. The SAME finite archive-lease/native-progress rules apply. Historical
readback uses that typed original's full archive. Other ignored files, packages
and arbitrary non-Git trees remain outside this adapter. Its exact known owner
append preserves pending/cursor/cycle state and remains explicit-only.

An allocation evidence read may open the existing maintenance store read-only,
without schema initialization, migration or a writer reservation. It verifies
the original admitted partial retirement, but cannot settle, replay or continue
it. Its existing resource owner and scheduler retain all effect authority; see
ADR-HUB-363-partial-retirement-allocation and REL-001.

Catalog reads during startup must not indirectly launch optional historical
pricing backfill. Before readiness the terminal owner reconciles unresolved
command intents so recovered terminal commands cannot be admitted twice.
The coordinator schedules history, accounting, journal repair and Telegram
recovery after readiness. Optional Web transports and their initial journal
publication also start after readiness. The local listener remains available
during startup. The idempotent Telegram command registration runs after Ready
with bounded automatic retries for transient failures and honors Telegram's
retry interval. An exhausted or permanent refusal is an optional startup
diagnostic and can be retried without restarting the Hub.

## Task Git retirement evidence (HUB-524)

An individual Hub exit leaves the Windows Job witness able to retire its own
Git tree and publish matching admission and completion records. Before execution,
recovery may instead take the exact durable launch permit. The native owner
must consume the same permit before it can resume Git. The existing
Task and Git owners validate the evidence and persist recovery before removing
the guard. A missing or damaged receipt cannot be replaced with PID absence.
A generation without Job evidence keeps the existing after-guard boot-proof
route. See ADR-HUB-524.

A guard carrying the named Windows Job protocol can also be recovered when
admission or completion records are unavailable. The exact Git owner fences
the original launch permit and verifies through the kernel that the named Job
is absent or drained before removing its guard. This proves that the original
invocation can no longer write. Git effects and the original operation's
outcome still come from the original owner and its durable journal. The
stopped-runtime local panel can address a repository guard without a Task
using its repository, scope, guard ID, original operation ID when present,
and selected record. Rechecking the same recovery preserves a later guard.
While Hub is running, both the local maintenance client and the owner panel
use the live Git owner for a selected repository guard without a Task. The
owner panel has the same access for a protected local session and a paired
domain owner. Recovery acquires the original repository lease. It can reuse
exact retirement evidence, fence a launch permit, or prove a named Job absent
or empty with a query-only handle. A live Job or busy lease keeps the guard
and does not stop the Job. The original Git operation and its outcome remain
under their existing owner. See ADR-HUB-798.
For an older anonymous Job with matching launch and admission records, recovery
can ask the original helper to stop that Job under the same exact owner lease.
It releases the guard only after matching completion arrives. The stop request
itself does not prove retirement or the original Git result.
For a selected historical repository guard without a Task, the stopped panel
can also verify that Windows already booted after the guard was created. It
binds that proof to the selected record and leaves the guard in place if Windows
cannot attest to a later boot.

## Identity and owner

The optional GitHub account owner pauses credential mutation intake at actual
cutover and joins admitted validation/writes before instance release or stopped
backup. Failed-cutover recovery resumes that same service; final shutdown disposes
it. It never cancels provider turns. Its encrypted account/profile directory is
part of the existing durable-state backup scope, retaining credentials and rejected
connection identities across update/rollback without plaintext export (ADR-HUB-254).

Provider sign-in admission pauses with reversible timer cutover and resumes with
the restored runtime. Pending attempts retain their identity and local state
through an early failed restart. Before provider transport closes, the existing
sign-in owner joins cancellation of its own attempts and CLI; it never stops
provider turns. Permanent disposal belongs to finalization and cannot be undone
by timer recovery. Requests queued across the pause cannot start after resume.

At actual cutover the existing transfer service fences new background preparation
and GC, stops its timer and drains already admitted filesystem work before the
instance lock can be released. Its SQLite remains open until successful replacement
finalization. Failed-cutover recovery resumes that same service and its original
GC cadence; it does not recreate requests or close/reopen the store. A pending
restart alone does not invoke this fence or block ordinary user communication.

Restart and compaction are persisted operations with `operationId`, kind, exact
Stream and Thread, optional provider turn identity, status and revision. They are
not user turns.

Post-turn automatic maintenance requires a nonempty provider turn identity.
The progress/admission cleanup of a rejected or unconfirmed launch is not a
completed provider turn, even when that Thread retains high context usage.
Repeated cleanup preserves the original input and does not start compaction.

The client may show an explicit compaction boundary with before/after context
as a system maintenance marker. Codex uses its preliminary provider estimate,
labelled as approximate; missing evidence remains unknown. Context maintenance
does not generate measurement turns, including after rotation. Former marker
text has no special classification or suppression rule. The retired generated
probe `client_id` remains an exact historical identity guard (ADR-0073).

The 19 November user override (ADR-HUB-476) removes the complete automatic
old-user-turn recovery mechanism, superseding ADR-HUB-470's narrower settlement
policy. Startup has no runs-recovery operation or retry dependency. Reconnect,
failed replacement and ordinary UNKNOWN observation do not prepare, reattach,
resume or query a previous user execution for recovery. Ready never depends on
that old Thread's loaded/error/response state.

Under the already acquired single-instance data-root owner, canonical runtime
restoration records a previous-local-execution disposition through the existing
lifecycle store. Exact old run/command/provider/Thread/turn/Stream custody is
preserved, including pre-ACK and legacy absent fields. Only the old local
admission is retired; raw state, history, queued input and attachments survive.
No provider terminal, worker stop, prompt replay or after-turn maintenance is
inferred. A persistence failure aborts startup explicitly without dropping the
saved snapshot. The retained-only registry cannot reacquire the old lane; a
fresh current run has no restored-custody proof and cannot be retired this way.
Historical reboot dispositions remain readable with their original strict proof.

Automatic selection observation no longer creates a managed admission owner for
independent external work. Ordinary explicit new input still checks actual
current/external ownership and reports its own errors; it never adopts or stops
a foreign live turn. Provider context/history loading, completed-terminal
projection recovery, Task/Git reconciliation and installation rollback remain
separate functions, not old-user-turn recovery. Existing startup/admission traces
measure local disposition and Ready/new input without message content.

## Invariants

- Runtime packaging includes each declared non-JavaScript companion whenever its
  owning module is included. The Codex executable custody module requires its C#
  companion in the same installed directory and exact runtime manifest. A missing
  required companion refuses preparation before current-pointer publication;
  older sources without the owning module do not require it. This does not grant
  authority to rewrite an already installed immutable runtime manifest.
  The sealed native capture module likewise requires its exact declared C#
  companion in normal preparation, source selection and import-closure checks.
  Its producer hashes it into the immutable manifest; missing companion refuses
  before dependency work. Unrelated C# sources remain excluded. A rejected old
  artifact stays immutable; the corrected producer creates a new target.

- Native candidate membership and immutable module reads include the same six
  declared release-progress viewer assets as runtime preparation. Their shared
  declaration includes the identity, reader and server modules; unrelated files
  in that directory cannot satisfy a shipped import or enter the package.

- File transfer shutdown fences new preparation/GC admission and drains the
  admitted intake, background copy and complete GC filesystem/SQLite settlement
  before closing its store. A completed close cannot reopen SQLite through a
  delayed collection. Explicit GC failures retain their own outcome.
- A preserved direct gateway with changed generated configuration is handed off
  by its existing controller only after the former parent process is absent.
  Exact executable, command line, PID/creation identity and unchanged regular
  executable/config bytes are required before terminating that managed gateway;
  the same open process handle fences PID reuse. A live or unknown parent and
  any identity/file drift refuse the effect. No competing listener is launched.
  Gateway shutdown also drains a pending observation/handoff before returning.

- Timeout is ambiguous until reconciliation; it does not authorize duplicate
  non-idempotent starts.
- Publication readiness binds the expected current release to both the ready
  instance lock and the responding control snapshot's release and PID. A new
  endpoint serving an old release is not successful cutover. A publication may
  cold-start the verified installed launcher only after process absence is
  confirmed; a failed or timed-out restart RPC never authorizes that fallback.
- Compaction lifecycle writes and context-estimate classification/observation use
  the same Thread-scoped asynchronous mutation queue. Concurrent provider event
  handlers cannot deliver the estimate before its queued compaction boundary;
  boundary timestamps are captured at event admission, before persistence waits.
  SQLite contention retries only persistence under the same operation identity,
  never the provider RPC. Completion/failure cancels its watchdog only after the
  durable transition succeeds. A successful enclosing user turn cannot become
  evidence of compaction failure: its exact compaction item confirms success,
  while absent evidence remains unknown and accepts a later exact completion.
- Hub-requested dedicated compaction turns retain an explicit persisted marker.
  Terminal reconciliation accounts their usage without emitting a user response
  or changing the last message. Inline compaction inside an ordinary turn and
  legacy operations lacking that marker do not authorize suppressing its final.
- Admission that would launch a new turn is blocked by an exact active Stream
  context-maintenance operation. An ordinary Stream-addressed steer with an
  exact active Hub-owned turn may be admitted and dispatched during that turn's
  provider-internal compaction, without waiting for compaction to settle.
  Its expected-turn guard and unknown-acceptance readback remain unchanged.
  Hub-managed compaction and rotation reservations and actual runtime stopping
  remain admission barriers. Idle, missing/unbound or foreign turn identity,
  explicit after-turn queue and direct exact-target service operations do not
  gain this ordinary-steer exception (MSG-001, ADR-0136).
- A restart requested with no selected Stream and Thread is persisted under the
  explicit runtime scope; a target naming only one of them is rejected.
- The Desktop configuration button, `restart-server` and `requestSafeRestart`
  wait for Hub-managed turns of every provider to finish naturally, including
  their finishing phase. The panel retains explicit emergency interruption.
  Telegram and package restart retain their existing provider policies.
  The ordinary Desktop path observes pending intake, background work and
  maintenance before the stopping fence, then joins in-flight durable writes
  and delivery. A pending request leaves normal intake open until the fence.
  See ADR-0127, ADR-HUB-684 and ADR-HUB-464-manual-restart-launch-authority.
- One durable restart launches one owned RuntimeHost tree. Windows restart never
  submits an escaping WMI start, retries an ownership timeout or adds a fallback
  launch. The controlled Windows path uses the existing Host's pipe-connected
  `--spawn-replacement` entry. It creates one suspended child through the same
  verified external desktop parent, proves that child outside inherited Jobs,
  and assigns a fresh per-Host Job before resuming. An existing same-name Job
  refuses without changing that Job. The launcher retains the exact child and
  Job handles until the original caller proves operation/release/instance Ready
  and the native owner confirms that Ready Node belongs to the new Job. The
  caller joins the launcher's commit before returning, leaving no relay in the
  old cohort. Abort/EOF cleans only that exact new Job and confirms zero before
  recovery; missing replies or unjoined cleanup remain unknown, without retry.
  No live old writer is subtracted from historical Job retirement.
  Cold `--spawn-independent` uses
  synchronous native process creation with the pinned actual desktop shell as
  explicit parent and the requester's primary token. A suspended child must be
  outside every Job, have that exact parent and the same effective security
  context before Resume. The shell may itself be in a Job: Windows applies its
  documented breakaway policy at creation. The same check applies to the
  independent Chromium worker. Missing or
  changed shell/token/job proof fails visibly, with no flags-only or WMI fallback
  or delayed launch. This observation does not prohibit later foreign Job
  assignment. VS Code reports a definite native refusal and briefly suppresses
  health-driven reattempts for the same launcher; a replaced launcher or a
  running Hub clears that refusal. See ADR-HUB-775. Cold start
  cannot carry a managed restart operation identity.
  The expected release is persisted before launch; exact operation/release/PID/
  instance evidence fences readiness. The old owner recovers only after confirmed
  cleanup of its owned replacement. See ADR-0114.
- Only the synchronous transition into actual stopping closes provider admission.
  Its readiness check includes existing pending admission/steer ownership, active
  blocking runs, background jobs and maintenance, with no asynchronous gap before
  the stopping fence. An admission already underway protects its run through
  registration/launch; a later input remains durable in its exact lane and original
  identity without a provider-start claim. Every real input/queued dispatch factory
  receives that stopping fence. Ordinary terminal completion still wakes the queue
  while a restart is pending; the restart rechecks safety rather than starving it.
- A replacement runtime finalizes only the original named by its verified
  launch and bound to its release before it publishes Ready and starts
  deferred-input timers. Cold boot may record an interruption but carries no
  completion authority. A newer branch can reach Ready while an older original
  remains UNKNOWN. Queued commands are admitted once under their original
  `clientUserMessageId`.
- Every new Hub instance captures its active installer original, if any, at
  startup before exposing turn admission. That original and its later
  revisions do not fence the new instance's turns or context maintenance.
  Native health and the queue's restart-wait display use the current runtime's
  admission state. Startup's normal queue wake retains FIFO, user pauses and
  deduplication. The installer record and its independent recovery and
  stopped-writer checks keep their authority. Installer operations admitted
  during the current instance still use the existing cutover fence.
  See ADR-HUB-799.
- When replacement fails and the previous runtime restores ownership and its
  services, recovery settles that exact persisted restart as failed before
  clearing its request and publishing readiness. The restored runtime marks
  itself ready before resuming timers. Deferred cutover uses the same settlement
  even when it did not run through the initial request scheduler.
- A runtime whose startup fails exits after best-effort shutdown even when
  partially created handles would keep the process alive, so a half-started
  process never keeps holding its instance lock. The previous runtime waits
  for the exact replacement identity captured at lock ownership: when that
  process exits before readiness the wait ends at once and recovery proceeds
  without the readiness timeout. A different or stale lock owner does not end
  that wait.
- Runtime startup wakes the queue owner, which reconciles recoverable persisted
  `task-running` and `activity-unknown` lane heads against current occupancy
  before FIFO dispatch. A stale external-observation reservation therefore
  cannot survive startup as authority after exact external-process absence is
  confirmed; unavailable process evidence remains unknown and blocks safely.
  Concurrent Thread checks share one bounded process snapshot per runtime
  cadence. Queue retries use capped exponential backoff with jitter; an exact
  completion or wake cancels that delay and rechecks the lane head immediately.
- Current-process uncertain ownership is projected honestly as unknown. It does
  not invoke an automatic old-turn recovery service. Previous-process local
  records are retained-only and create neither running/UNKNOWN occupancy nor a
  Stop target for a newly admitted input. Real provider terminal evidence remains
  distinct from local lifecycle disposition.
  At startup a read-only Worker checks bounded pages of prior dispositions
  against the exact completed command, completed terminal and delivered outbox
  revision. A settled run is omitted from the restored registry and subsequent
  runtime snapshots. Missing, mismatched and unavailable evidence retain the
  previous recovery path (ADR-HUB-826).
  An existing current Codex run may regain its running display only after its
  ordinary observer freshly confirms that same native turn as in progress and
  its exact rollout remains nonterminal. The same fresh native Thread has its
  exact requested ID and active status; idle, missing or foreign Thread metadata
  cannot confirm a retained in-progress row. A retained start marker, absent or
  interrupted native turn, failed read or changed identity
  cannot clear uncertainty. This never creates or rebinds a run (ADR-HUB-373).
- Before provider discovery finishes, the initial catalog resolves retained
  Threads against existing visible Workspace/Stream bindings read-only. It does
  not expose an unbound historical Thread as a synthetic Stream. Discovery
  failure preserves unknown activity without promoting it to running; exact
  managed runs remain independently authoritative for activity and admission.
- Startup performs one bounded read-model reprojection for recent terminal
  turns whose retained payload identities are all confirmed by exact terminal
  command-ledger bindings. The reprojection is idempotent, preserves terminal
  state and never dispatches a provider effect; ambiguous evidence is skipped.
  Candidate discovery uses terminal-store-owned persisted payload-byte metadata
  and deterministic covering-index order; the read-model owner never scans or
  sorts terminal JSON to discover candidates.
- Startup migrates missing legacy terminals that own a message command and
  reconciles indexed current command intents in bounded pages. A running
  command without a terminal keeps its owner. Abandoned projection claims,
  history, journal, usage and Telegram recover after Ready from the same
  durable outbox.
  Previously confirmed legacy notification bodies are restored by their exact
  outbox references in bounded read-only Worker pages. An unavailable revision
  remains a reference for an existing recovery pass, and a carried legacy
  body still restores from the older snapshot shape.
  Only initial startup may return abandoned `projecting` rows to their exact pending identities;
  same-runtime periodic recovery claims pending rows only and cannot steal an
  active projection. The projection drain never replays a provider turn or
  sends Telegram notifications and is disposed with the runtime timers.
  ADR-HUB-409 reduces repeated accounting payload reads and resolves existing
  bounded Workspace reference groups through fresh catalog reads. A journal
  revision changed during callbacks is refused before facts/rendering; final
  transaction CAS, exact outbox readbacks/ACK fences and
  the replacement readiness deadline remain unchanged.
- Restart UI appears only for a real persisted restart phase and cannot hide a
  final response.
  A disconnected health request alone never asserts a restart. While waiting
  for replacement, the screen shows no stage progress inherited
  from the previous process and does not claim readiness. During transient
  connection loss in the same startup, its last confirmed stages remain visible
  with explicit stale status and frozen observed elapsed time. A newer positive
  startup generation replaces that observation; an online event or an older
  response cannot establish replacement. The replacement wait shows the
  measured time since this replacement wait began, independently of a preceding
  transient connection loss. Repeated events for the same wait preserve that
  boundary; a canonical terminal predating it cannot settle the new wait.
  The screen says the previous process still
  answers only after a successful health response. A snapshot served after a
  failed restart carries its recent persisted reason, shown once per operation,
  until a later restart settles successfully; elapsed time is not delivery and
  cannot expire this terminal reason. It is part of the snapshot source revision,
  so neither a failure nor a later success can be hidden by an unchanged cache. Known failed
  startup details remain available during ordinary connection loss. Fresh
  health and the canonical connection state remain the reconnect authority.
- The startup screen retains failed-stage details and exposes authenticated
  retry and restart actions. Retry is fenced by the exact runtime startup
  generation, coalesces concurrent requests, and runs only failed recoverable
  stages plus their skipped dependencies after initial startup settles.
  Completed stages and command dispatch are never replayed by a retry.
  An unavailable control plane requires the installed local launcher; a browser
  cannot start a process on an offline host.

## Optional startup enrichment

A ready replacement may resume the exact pending publication completion
described in REL-001. This background continuation starts after readiness and
uses the canonical publication lock, without inheriting the previous publisher's
lock-bypass session. It does not build, deploy, push Git or request another
restart. Installed release, ready instance and control snapshot must agree
before completion; a mismatch remains pending/failed evidence, never success.
An explicit `awaiting_finalization` result schedules the same background owner
again after a bounded delay and within one bounded attempt budget. Canonical
completion or budget exhaustion with an explicit diagnostic stops that cycle.
Duplicate readiness notifications do not create another owner or repeat
completed publication stages.
The publication journal and Task finalization store retain their own existing
authority; this hook creates no second restart operation.

Full provider catalog/pricing enrichment is background work after the mandatory
startup and readiness barrier. It is measured and retryable, but does not reopen
the startup barrier or hide the ready interface. Durable previous-local disposition,
terminal projections and the persisted restart remain ordered before dispatch.
Background enrichment reuses one existing owner, yields between bounded units,
and stops admitting more units during shutdown. See ADR-0030.

## Squash-transfer recovery

An exact squash transfer is a versioned workflow transition reserving the
survivor and source Task together. Restart/unknown reconciliation acquires both
Task recovery locks and the existing repository lock. It accepts only the
persisted transfer hash and exact `(old dev, new result, accepted tree)`
integration. If dev is still exactly old dev, it may resume that same transfer;
if the exact integration is present it first proves or completes its
non-destructive managed worktree/index materialization, then commits the pending
two-row outcome. Ref-only application, local tracked/untracked bytes or any other
dev head remain unknown without deleting those bytes. A normally completed Git
command creates no process guard, so this exact squash recovery does not require
a fictitious guard ID. A real unresolved guard remains fail-closed until its
existing exact recovery proof succeeds. Generic recovery/read errors do not
create transfer or terminal evidence. All cutpoints converge on the existing
lifecycle outcome; there is no second recovery registry.
The hash distinguishes the previous accepted survivor result from the reviewed
clean-before commit, so recovery cannot widen the owner delta or remove foreign
dev residue after a restart.

The local Progress-to-Test squash bootstrap persists its cutover proof in that
same transition. Recovery recognizes exact pre-stage, fully staged-before-ref,
survivor-ref-applied, dev-CAS and pending-materialization states. The reviewed
commit is already present from preview, and the immutable preserved ref proves
the approved pre-cutover tracked/untracked tree. Recovery may advance only the
next exact CAS or materialization step; a partial or changed worktree, late
ordinary bytes, changed main/dev, missing preserved evidence or mixed cutover
hash remains unknown without cleanup. The final SQLite commit still waits for
the ordinary squash Git proof and records both hashes in the existing lifecycle
outcome. No bootstrap-specific registry or direct database/ref recovery path is
introduced.

The frontend startup overlay follows authoritative health readiness. A ready
runtime with a failed optional capability remains usable and exposes that
failure separately with the existing targeted retry. Failed or delayed health
reads do not turn an already-ready runtime into an asserted startup/restart;
connection diagnostics remain owned by the ordinary banner. A fresh unready
health response still blocks, including before startup stages are available.
Queued restart intent is waiting, not evidence that replacement started.
Telegram transport failures retain bounded allowlisted cause codes in their
existing error/health diagnostic; messages, credential-bearing URLs, tokens and
request bodies never contribute to that summary. An old generic fetch failure
without retained cause codes cannot be retrospectively diagnosed by a later
successful request.

A preserved direct gateway awaiting the existing owner's verified configuration
handoff may report `DIRECT_GATEWAY_CONFIG_HANDOFF_REQUIRED`. This exact refusal
does not prevent independently configured Worker or quick-tunnel startup. The
existing Mini App lifecycle starts those services once in the same generation;
only their actual publication callbacks may select a fallback menu URL. Other
gateway failures keep their existing failure behavior. The original handoff
error still rejects the cached transport-startup promise after independent work,
so main readiness or Worker availability never becomes full gateway readiness.
Gateway health recovery does not replay Worker startup or settle that promise.
Shutdown/generation changes fence late publication and menu callbacks. No new
retry loop, gateway writer, process authority or restart is introduced.

## Fixed Windows lock-publication capability

Event-loop quiescence (`beforeExit`) is not terminal process shutdown. A source
consumer remains usable when a caller schedules more work after idle. Explicit
shutdown still permanently fences that instance and joins admitted native work;
it never resurrects a closed consumer or retries publication. Actual process
exit may synchronously retire only an idle exact-identity owned bootstrap body.
An active unresolved call or changed/replaced root retains its bootstrap body.
Unknown canonical lock effects remain with the existing interprocess owner;
bootstrap cleanup never removes those ready/canonical lock bytes or grants retry.
The exit hook performs no asynchronous launch, global scavenging or foreign cleanup.

The existing RuntimeHost has one fixed directory-publication mode. Its paths are
stdin data and its no-replace operation cannot enter Hub startup, lifetime logs,
restart, acceptance, provider or publication workflows. Source execution prepares
its hash-bound native consumer through the existing builder before lock admission,
without requiring that lock or an already installed Host. The same four declared
Host source inputs are retained by the ordinary runtime producer and source
membership selector. Prepared consumers verify their complete manifest, own Host
and source/binary hashes; missing or changed inputs refuse without compilation
or installed-launcher fallback. Source bootstrap coalesces only within its
process. Normal shutdown fences calls, joins native work and retires only its
exact owned temporary body; forced termination may retain an orphan, with no
global cache or scavenger. This capability does not itself recover an unknown
lock or start any runtime.

## Exact public-package restart (ADR-HUB-376)

### Update backup retention (ADR-HUB-383)

For new copy-free installer originals, the stopped release tree is published by
same-volume rename of the verified ZIP extraction. The selected installer and
Desktop handoff keep shared data and configuration in place and use the exact
retained previous runtime for rollback. The backup provisions below apply to
historical originals whose admitted protocol included a backup. See
ADR-HUB-471-single-tree-installation.

ADR-HUB-471 extends this SAME owner to autonomousInstaller/autonomousBackup.
Autonomous and package backups share the existing five slots. Authenticated
previous-ready rollback without unresolved retirement permits disposed-artifact
cleanup; active/UNKNOWN resources stay protected. Before-copy physical namespace
and planned names bind future partial backups. Whole exact descriptor/hash proof
binds owned extracted payloads and downloads; borrowed inputs remain excluded.
Retired creator, physical ancestry and native final-entry deletion are required.
Original updates/history and compact receipts are preserved.

Historical canonical complete backups can locate only their exact producer
cache for verified migration into a NEW canonical storage child. A historical
unrecorded partial requires explicit current delivery-owner custody, an exact
current identity/hash preview, whole disposed original and a named verified
successor/current pointer. That addressed route is never automatic adoption of
unknown directories. It records contemporary custody rather than old creation
proof. New files/root/current drift refuse. Remove it after those admitted legacy
roots are retired. These bounded extensions supersede the older exclusions below
only for positively bound installer artifacts, not arbitrary scratch/archives.

The existing after-ready StorageRetentionService automatically converges to at
most five confirmed update backups across their original scratch roots. Discovery
uses bounded read-only pages of canonical restart originals, never a disk scan.
Only exact packageHandoff binding and packageBackup inventory authorize a copy;
update originals themselves remain immutable. Failed, active, UNKNOWN, missing,
changed, linked or otherwise unproven copies retain their recovery evidence.
Protected copies still present consume the five slots; if they prevent convergence, cached
health reports the actual known count, protected/unverified count and limitMet=false.
Unregistered legacy/offline directories are outside this inventory and never adopted.

New successful backup checkpoints also bind generated copied-database WAL/SHM
files for retention; this is not raw copying of the source WAL. Historical
inventories acquire no new files or digest. Whole file/hash and directory equality
is required before admission, including rejection of extra empty directories.
Only the admitted backup tree may be traversed. Runtime data, WIP, packages,
source checkouts and sibling scratch files are never cleanup candidates.

Policy v4 adds the update-backup owner first while preserving the exact prior
v1/v2/v3 owner identities and pending children. Ordinary active turns permit
automatic work by the update-backup and runtime-package owners. Their sealed
artifacts are checked by their respective owners. Other owners and explicit
approved passes retain their busy gate. A paused owner keeps its discovery
cursor while later permitted owners checkpoint progress in the same cycle.
Readiness, stopping, installer cutover, lease, timer and
cooperative batch limits still apply. The normal restart admission and shutdown
drain continue to join or refuse an in-flight pass. See
ADR-HUB-650-active-turn-backup-retention. One canonical retention child
stores proof, cursor and per-entry intent before each native handle-bound delete.
Ancestor identities are checked separately from that final-entry primitive.
Unknown deletion is never repeated: same-child absence readback under unchanged
parents may advance; an existing/replaced entry remains UNKNOWN. Partial batches
continue only their not-yet-admitted entries. Errors never imply a successful cap,
and neither ancestry checks nor hashing claim an atomic filesystem snapshot.
When the native deletion joins with a lost reply, the owner may confirm absence
and save progress immediately. A faulted producer cannot admit the next entry
within that scope. SQLite contention retries the original progress checkpoint
without retrying deletion. A failed follow-up census cannot undo an already
committed deletion receipt. The last cursor and compact receipt share one
checkpoint. A historical final cursor may be compacted under its existing child
only with exact proof, unchanged ancestors and confirmed absence.


`restart-package` is an authenticated local action on the existing restart
request service and maintenance-operation original. Exact tag, canonical
publisher asset URLs/digests/lengths, whole runtime manifest, source/version,
physical runtime/data roots and current old instance are captured before actual
stopping. A pending request keeps ordinary work/admission running. Only the
existing synchronous stopping fence admits the capable-runtime cutover.

DesktopControl passes the exact package business input to that owner: original
`operationId`, `tag`, `archive`, `descriptor` and `installer`. The router does not
inject response-budget or snapshot fields into this action. It does not strip
caller-supplied extra fields either: the same strict package-input owner rejects
every unknown key. Authentication, local privilege, command fingerprint/replay,
package preparation, persistence-before-scheduling and active-work/stopping
fences retain their existing owners. Other actions keep their response policies.
The package command fingerprint includes every supplied field; the ordinary
tracing-field exemption cannot turn a changed package request into cached success.
A historical failed or UNKNOWN receipt is not retried or rewritten by this
correction; retained originals still require supported canonical disposition.
See ADR-HUB-396-desktop-package-input.

Package-only closure drains and closes normally preserved resources and
finalizes all writer stores BEFORE instance release. A native continuation
holds original process/Job handles and the root gate; old lock release alone is
never retirement. Complete membership and signalled retained process handles
prove that no writer remains, independently of ActiveProcesses accounting. Every backup/install/launch
boundary obtains a fresh reply from that holding native parent. Unknown,
foreign or changed evidence refuses without killing or replaying work.

Recipient transport recovery (ADR-HUB-387) is strictly before lifecycle dispatch.
A new exact physical/original/public-asset-bound preparation may continue only
on explicit repetition, with fresh authoritative canonical-row absence and no
saved request/dispatch intent. Partial historical/unbound transport is never
adopted. An exclusive flushed dispatch fence precedes the native subprocess;
absent SQL after that fence is UNKNOWN, not permission to spawn again. Preparation
is not a second restart ledger and does not relax modern lost-response refusal,
legacy manual stop, original Job proof or any stopped-data/launch boundary.

Backup uses the single `runtime-durable-state-v1` scope policy (ADR-HUB-380):
config and all top-level regular data files, plus recursive durable outboxes,
background jobs, failed updates, Claude run state, locks, diff indexes and custody
metadata. Custody epoch intent/snapshot must be regular nonlinked files, never
same-named directories; they and other scalar metadata are copied.
`repository` and `retained-wip` remain in place. Every direct ordinary directory
outside that durable scope is explicitly recorded as retained, not backed up,
with its physical identity. Known Git/WIP/dependency/payload trees are not traversed;
unclassified directories are labelled `unclassified-not-backed-up`, never claimed
as a complete backup. The unchanged installer does not modify those data trees.
Selected links/special entries and linked retained roots refuse; links inside
untraversed retained bodies neither grant authority nor enter the snapshot.
Read-only support inspection precedes modern/legacy admission and is repeated
before the modern synchronous stopping fence; work admission is rechecked after
that inspection. A fresh stopped inventory supplies backup, never the old preflight.
Live support inspection may exclude only exact ephemeral directories observed
from this process's existing interprocess lock producer. Physical identity and
confirmed same-producer publication/removal, not a filename or generic ENOENT,
authorize exclusion. Replaced, foreign/unobserved and durable entries still refuse
drift. This read-only call-scoped observation does not acquire a lock or mutate
state. Stopped inventory never consumes it and retains strict equality. See
ADR-HUB-398-live-backup-lock-observation. Ordinary intake/bootstrap keeps terminal
failed originals readback-only. Only the explicit next-attempt boundary above
can admit a fresh attempt; historical failed rows remain unchanged in history.
An awaited producer transition requires a fresh path read before excluding
confirmed absence; a replacement cannot inherit its predecessor's removal proof.
Observation promise rejection stays joined to the existing release error owner;
an I/O failure is neither confirmed removal nor an uncaught bookkeeping failure.
SQLite headers discover databases throughout the selected scope regardless of
filename suffix. All discovered writer reservations are held together through
SQLite backup/integrity and regular-file before/after hashes. WAL/SHM companions
are omitted only with their discovered database; orphan companions refuse.
Ephemeral bot.lock is not copied. Original config, auth, cursors and UNKNOWN outcomes remain in place;
backup never restores or replays them. The stopped-only installer retains its
own guards. A durable one-use launch intent binds the replacement Host, original,
release, instance and control readiness. Ambiguous install/start is reconciling,
not permission for another launch or automatic rollback. A cold launch cannot
consume an unresolved original; read-only `--check` cannot consume its admission.
An exclusive backup destination outside the runtime may be on another Windows
volume; normal TEMP and runtime roots need not share a drive. Same-root and child
destinations still refuse, and existing output is never overwritten.

The incoming public package provides the legacy entry when installed public
2.0.4 lacks this protocol. The user explicitly finishes work and manually stops
the reported exact old cohort AFTER arming from outside its Job. This is a
one-time manual maintenance window, not an old graceful port or an automatic
forced kill. Old admission cannot be fenced by new source: no new work/starts
may be introduced during that window. Manual termination may be crash-consistent;
the native old-Job zero proof and existing foreign process/SQLite checks are
still required. A lost modern request never falls back to legacy stop. Remove
this compatibility branch when non-protocol public versions cease to be
supported update sources. Runtime-root/data layout and an interactive same-user
security context are explicit v1 bounds; other layouts/authority refuse.

## Retained source after completed generation retirement (ADR-HUB-385)

### Autonomous explicitly requested recipient update (ADR-HUB-467)

The common recipient entry offers "Дождаться ходов, если Hub умеет ждать"
(`--mode wait`) and "Завершить все ходы" (`--mode force`). The selected
mode is part of the immutable request through independent worker dispatch.
Without an explicit CLI mode an interactive entry offers both buttons;
cancellation and noninteractive missing choice admit no dispatch.

Wait requires a live authenticated selected runtime with fenced drain. With
wait admission protocol 2, the waiting original leaves normal user admission
open. The selected runtime claims cutover through authenticated Desktop IPC:
the existing run owner checks current runs, maintenance and in-flight
admissions and commits the same original's stopping phase in one synchronous
idle decision. An earlier admission keeps the original waiting. Admission
after the fence uses the existing durable queue and original message identity.
A pre-stop refusal settles the same original, reopens admission and wakes that
queue on protocol 2. If a local branch wait loses the native retirement reply,
the controller consults native retirement status for the same original before
reporting the failure. A proven refusal reopens admission on the old Hub.
An unknown result retains the wait for later reconciliation.

The standalone installer also requires the authenticated predecessor to declare
maintenance admission protocol 1. Its context-maintenance registry checks the
same stopping original synchronously before reserving manual compaction,
rotation or automatic maintenance. A reservation that already exists is
counted as active until it settles. A request arriving after the runtime's
idle claim cannot add a provider maintenance turn. The native-stop CAS
requires that same protected idle proof at the current stopping revision.

The original protocol 1 and earlier protocol 2 runtimes without this fence
cannot prove that an idle snapshot remains valid. An interactive recipient
wait can verify the package, bind the authenticated old native cohort, and
retain a single original in `installer-awaiting-user-stop`. The user finishes
work, stops Hub normally, and confirms the stop in the originating console.
The installer observes exit on both retained handles, verifies the stopped
writer window and the same prior release, then advances the current original
by CAS without invoking native retirement of that old cohort. Package apply,
new Ready and recovery use the existing owner. Input and maintenance are still
owned by the old runtime until its operator stops it. Cancel or confirmation
while the old cohort is live cannot start application. A replacement writer
cannot authorize application or become an installer recovery target.
If the owner reply is lost on creation or manual stop confirmation, the worker
can proceed only after verifying the exact persisted binding, phase, revision
and, for confirmation, the same recorded decision. It does not reissue the
checkpoint. The console checks the retained worker before requesting or writing
a decision, and reads the journal again when that worker exits.
Noninteractive wait requires the authenticated automatic fence. Explicit
force is available when the user accepts interruption.
EOF or unavailable input at the manual confirmation prompt refuses the same
original with a diagnostic that explains how to retry from an interactive
terminal with a fresh explicit operation ID. The previous ID remains
available for readback. Only a supplied response can confirm the stop or
cancel it.
See [ADR-HUB-674](../decisions/ADR-HUB-674-behavioral-legacy-wait.md).

A proven refusal before the first maintenance admission attempt is terminal in
the dispatch cache's declared `resultFile`. `--update-status` returns the same
refusal for the exact retained request when the canonical journal has no
original. An attempted admission with a lost response still reconciles
through the canonical original.
In force mode a joined refusal before the first native stop keeps the original
process selection and settles only that operation by CAS. This also covers a
lost reply after the retiring checkpoint commits. An unconfirmed settlement
leaves the original for readback. Neither outcome enters retirement again.
When retirement has already completed and no installer replacement was born,
recovery may prove absence of a live writer or preserve a separately proven
prior Ready. It has no authority to retire an independently started Host.
See ADR-HUB-464-wait-admission.
If the verified old Host uses a junction to the selected installation, wait
uses the running Hub's config-based admission key. The physical installation
and data directory must match before registration and again before retirement.
The same original retains the physical root for backup and retention.
Force uses the existing selected native handles and remains independent of old
API availability. Neither mode resumes/replays an old provider turn. History,
queued inputs, native/foreign guards, backup/rollback and real Ready remain.

The standalone recipient installer supersedes the legacy Enter/manual-stop
window above. Explicit force permits stopping the selected installation and
its active work. The autonomous installer first retains its input outside
the runtime and proves its worker is outside all old Jobs. Installed API/handoff
availability and stdin are not admission requirements. Other installations and
unrelated Node processes remain outside its authority.

The same recipient entry also exposes explicit `--offline` for an installation
already stopped by its user. It checks native process ownership before package
fetch and holds the same per-runtime native mutex as the autonomous installer
until the stopped-only installer returns. It passes the originally verified
physical root and rechecks its identity and the selected path before writing. It
does not run the autonomous worker or start or stop a runtime. A joined,
never-resumed worker rejected for Job membership can advertise this mode in
its diagnostic. Retrying the same autonomous original only reads its refusal.

ADR-HUB-477 replaces only this recipient's desktop-parent creation with local
Windows `Win32_Process.Create`, using explicit breakaway and suspended creation.
Provider success, a shell PID or a scheduler acknowledgement is not independence
proof. Fresh process birth/image/exact command, live retained process handle,
same user/logon/session/elevation, absence of every Job and the single native
thread's process binding are verified before Resume, except for the explicitly
proved selected-runtime Job scope below. The resumed worker rechecks the proof.
Before resuming the suspended worker, the initiator removes privileges that WMI
enabled above the initiator's effective set and verifies the resulting set.
An unprovable set refuses the launch. This keeps the replacement Host
compatible with the interactive panel's existing strict native owner check.
Unavailable, changed or unproved creation refuses before
selected-Hub retirement; there is one creation attempt and no launch fallback.
Only the positively bound new worker may be cleaned up, and its exit is joined.
An unverified returned PID grants no termination authority. Intent, provider
result, native proof and early refusal remain under the same retained request.
A lost reply cannot bypass its existing same-original dispatch fence. The
RuntimeHost cold-start/replacement native owner above is unchanged.

ADR-HUB-487 allows an ordinary autonomous installer worker in a Windows Job
only after the exact Ready Host and its Node are positively bound to the named
Job of the selected runtime and the suspended worker is proved outside that
Job. The selected runtime release/manifest and both process identities are
retained and rechecked at entry and before retirement. A changed or unavailable
scope refuses without retiring or relaunching a foreign Host. Recovery can
retire only the previously bound Host or its own exact replacement, once its
native identity is available. Historical continuation requests and proof of an
already stopped installation are unchanged.

Native handles, creation time, image and actual selected-tree ownership bind
termination. The existing maintenance original, stopped backup, verified package
and installation owners remain authoritative. Actual Ready must bind the new
Host and Node, not just a successful spawn. A joined failed replacement restores
verified prior code once and checks previous Ready, preserving current data and
all prior outcomes. Unproven/failed recovery retains UNKNOWN and backup evidence.
See ADR-HUB-467 for the layout boundary and compatibility removal condition.

A foreign Node entry requires positive installation layout and manifest/native/
entry binding. Generic owned MCP server.mjs children are ordinary descendants.
The explicit published8c09 pre-stop continuation binds the exact old refusal,
retired worker, unchanged pointer/input and still-live old Host/Ready Node born
before admission; absence or effectsAdmitted alone is insufficient. The existing
maintenance CAS preserves the entire prior UNKNOWN before the SAME original
continues. Backup/install/launch effects and their history are never replayed.

Retirement observes each retained original process handle immediately before
identity/termination and again after a failing native call. A signalled original
handle proves exit even when closing its Host's Job ended the child first.
Access denied on a live original handle remains an error. Capture uses one
initial and one fresh whole process inventory per batch while native handles
remain held. Creation/image/command/parent binding remains mandatory. The stop
budget is checked during capture and before each effect and wait. Payload-free
operation-bound timing and target capture survive failed retirement.

The explicit d148 partial-stop continuation retains the whole admitted UNKNOWN
and its previous pre-stop history. Only the exact d148 stopping failure, retired
workers, unchanged archive/root/prior code, absence of later backup/install/launch
boundaries and authenticated restored previous Ready can enter the existing
revision CAS. It can repeat validated selected-process retirement, then perform
its first backup/install/launch. Existing terminal outcomes remain readback-only.
Remove this compatibility after the bound d148 originals have been disposed.
Previous-version recovery uses the same exit-aware retirement and proceeds when
original handles are signalled.

The pinned a297 revision5 descendant-parent refusal may continue that SAME
partial-stop original only before its first backup/install/launch. Its complete
revision3 history, a297 request/script/retired worker, physical inputs and restored
previous Ready are revalidated before the existing CAS retains the whole row.
Remove this extension when those addressed originals are disposed.
An uncaptured child already absent grants no effect authority and requires no
parent effect binding. Live captured children retain native parent/birth checks.
Native rundown denial never proves exit: the original handle must signal.

For the autonomous recipient entry, configured local web capability and TCP
listener ownership must agree with the authenticated Node and launched Host.
The worker resolves the Windows account from its effective context before
stopping. Rollback probes the retained previous runtime address. An installer
failure before package application can settle the same original once a different
selected runtime has verified Ready. Unknown application effects remain unknown.
See ADR-HUB-582-installer-admission-recovery.
Headless installations keep disabled web semantics. Its existing observer may
continue while the exact Host is live; elapsed startup time is not a joined
failure authorizing rollback. Explicit startup capability failure or Host exit
uses the existing recovery owner; ambiguous startup remains nonterminal.

A runtime/prepared source remains pinned by its declared and physical path and
by every actual Git/commondir/recursive alternate object store. If the generation
owner has removed its live identity and Git metadata but left source files,
absence of Git alone is not custody proof. Only the exact existing generation
archive, stable plain identity/checkpoint/raw manifest, deterministic original
generation/repository paths and the SAME canonical completed-generation reader
may establish that this remainder has no Git object-store borrower. Its exact
completed candidate must match the runtime publicationRevision and sourceRoot.
This proof keeps the whole source remainder, WIP, prepared body and original
archive; it authorizes no source deletion or UNKNOWN settlement.

Missing/changed/nonterminal/foreign/superseded proof, redirected paths and ambient
Git history/storage inputs refuse. A restored Git marker/alternate borrower or
late ambient input invalidates the proof at the fresh boundary. Reads retain
the existing installation custody and exact per-generation lease with bounded
250ms admission; there is no global reservation, new ledger, cap or deadline.
The existing canonical readGeneration port passes through the same native owner
registry. No public tool argument, release receipt, publication identity or
runtime manifest is rewritten. See ADR-HUB-385-retired-generation-source-custody.

## Explicit consumable technical disposal (ADR-HUB-425)

The separate automatic native merge transport disposition (ADR-HUB-685)
applies only to exact closed and published Task conflicts and completed
main/dev deliveries. It protects current dependencies and retains the
original Git journals while disposing of the temporary repository and
transport. This scope does not extend the explicit artifact adapter.

The user-authorized no-archive exception is a distinct typed disposition in the
canonical Task artifact owner, described by
ADR-HUB-425-explicit-consumable-disposal. It replaces mandatory preservation of
regenerable historical audit/private-validation/WIP/transport/synthetic fixture
results only for those explicitly admitted consumable groups. Canonical source,
open-Task uncommitted work, actual live readers/donors/recursive alternates,
installed services and their files, user configuration/DB/history/attachments,
Task cards and original ledgers remain protected. Previous archive-preserving
retirement kinds are unchanged. The exact live-set input plus canonical census,
existing owning leases/process guards, handle-bound identity/hash checks, SAME
per-native durable progress, UNKNOWN stop/final join, finite approved input and
physical-ID/net accounting remain mandatory. No new archive of disposable bodies
is required; no background discovery, ordinary Task completion bypass, generic
user-folder cleaner, old-original replay or UNKNOWN settlement follows. Missing
applicability keeps a group; other positive groups remain independent.
The native executor can stop at the boundary between ordinary files and
hardlinks to the owned Git pool, including renamed aliases. A batch that only
reports this boundary leaves the original cursor unchanged. Actual shared Git
effects use the existing pool lease. Ordinary batches exclude pool publication
through the membership lease, including while the native effect is joined.
The existing SQLite checkpoint follows the completed or joined native effect.
The obsolete dependency junction allowed by REL-001 is an ordinary native
entry under that same checkpoint. Its absence is reusable only under the
original intent and inventory. The target's contents contribute no allocation
or removal counts.
