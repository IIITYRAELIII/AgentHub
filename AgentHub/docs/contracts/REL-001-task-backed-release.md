# REL-001 — Task Git integration

## Nonblocking integration variable advisory (HUB-354)

Ordinary dev/Test returns a bounded `integrationAdvisory` to the executor.
The owner's canonical lifecycle outcome retains it in `evidence.response`.
Integrate compares the exact before and after trees from the native journal,
analyzes complete changed JavaScript files, and reports new unresolved uses in
successfully compared files. Accept carries forward the diagnostic from the
exact tested result when available. The original operation, stage, commits and
trees remain alongside the file, line and identifier details. See ADR-0354.

Warnings direct the executor to inspect the source Task and coordinate a removed
or renamed declaration with its owner. They neither veto integration nor require
ACK, Blocked, automatic restoration, automatic messaging or release validation.
Unavailable/partial diagnostics remain explicit and preserve the primary result
or error. Existing native history, leases, source fences, Task CAS, acceptance,
UNKNOWN readback and original receipt rules remain authoritative. This advisory
is not a publication prerequisite or evidence that the code is correct.

## Shared Git PreRelease (ADR-HUB-592)

The Release Manager can preview and confirm a one-time migration of the actual
standalone PreRelease. The preview binds the request, registered repository,
main, current PreRelease commit and tree, previous prepared manifest and
journal, and the complete current Await results for that Workspace and
repository. The existing Await and repository owners serialize the transition.
An empty bootstrap from main requires a canonically empty Await set for the
repository. Missing or incomplete legacy evidence cannot discard an Await result.
The same confirmed request may resume its retained intent or return its
original receipt. A change to the proof requires a fresh preview.
The preview reports any accepted Task whose content is missing in the actual
candidate. A confirmation of such a preview fails before writing migration
intent or Git refs.
The owner verifies the original ordered preparation before replaying each
selected result against the historical common ancestor of that preparation
base and the result. Changes inherited from that ancestor are distinct from
the selected Task's own delta. A later manual amendment may replace inherited
content while preserving each selected result.

Activation requires an exact clean managed PreRelease worktree in the
registered Git common directory, owned PreRelease and archival refs, and
the original selection demonstrably present in the exact transferred tree.
The legacy checkout, checkpoint, manifests, operation receipts and release
artifacts stay at their original locations. The primary HEAD, index and
participant files are read-only during preparation and migration.
The Release Manager can bind an explicit local-main and origin-main approval
to the migration preview. Both ends must name the same exact main above the
repository's recorded publication. Confirm rechecks the approval. The receipt
authorizes history checks for newly integrated results claimed at that main
while the local main and recorded publication still match the approved input.
Existing selected results keep their original history proof, and the approval
does not update the published revision.

Under the historical PreRelease workflow, Accept appends the exact Test result to the
current PreRelease and verifies the whole accepted composition. Ordinary
Git conflicts use a separate Hub-owned worktree in the same common directory.
The Release Manager pins a clean, detached build worktree with its own
immutable commit and tree. Pinning checks the Release Manager's exact input,
managed checkout and ref. Accept and release verification own composition
proof. Later accepts can advance PreRelease while that
build retains the checked bytes. Publication stays separate and requires exact
main and origin to match the verified build before manual delivery is confirmed.
Legacy repositories continue using their existing ownership until migration.

## Dev-based releases (ADR-HUB-751)

The current release source is the exact integrated dev tree. An ordinary
Accept matches the Task result to its latest successful Integrate receipt and
verifies that the recorded integration of that result is in current dev
history. The owner records the tested result and dev identity with the Await
CAS. Accept leaves Git refs and worktrees unchanged. The recorded dev tree ID
identifies that observation. Combined Task closure retains its own content
verification. See [ADR-HUB-767](../decisions/ADR-HUB-767-accept-integrate-receipt.md).

An ordinary Defer reverses the Task's unpublished Integrate effects in reverse
order. Each effect is the change between the actual dev parent and integrated
dev tree, including manual resolutions. The owner applies the inverse to the
current tree using a three-way merge. The Git commit preserves dev ancestry
and later work. Conflicts use a separate resolution checkout bound to those
exact inputs. No intermediate tree changes dev or Task status. The Task
operation publishes the verified tree before committing Blocked and retains
the Task branch, prior result and original receipts. A matching original may
reconcile its own Git intent after an interrupted effect. Manual status
continues to change only the displayed status.

Integrate from In Progress or Blocked checks the base against recorded
published main, including its source-only projection. A stale base produces a
nonblocking advisory in the successful Integrate response and original
receipt. It identifies the Task base and published main and recommends Task
Rebase if needed. The ordinary Git merge and conflict paths still apply.
Test-to-Test Integrate may update a correction.
Integrate after Defer restores the effective dev change and applies the
Task correction. Reachability of the original Task commit does not prove its
effect is present after a Defer.

The release Task pins the complete dev commit and tree. For Test and Await
results, the pin matches each exact result to its successful Integrate receipt
and checks that the receipt's dev commit belongs to the pinned dev history.
Before the first pin, the release owner reports new commits on that Task's
branch above its recorded result and explicit Git reverts in dev that name
the result or its Integrate by SHA. It returns the affected cards and commits
so the Release Manager can ask for ordinary Integrate or Defer. The report
does not select an operation or create a pin. Later integrations of other
Tasks do not trigger the report by themselves. Pinning does not replay old
Task patches. Existing pins and legacy Await evidence remain valid. See
[ADR-HUB-779](../decisions/ADR-HUB-779-dev-release-pin-receipts.md).
The native linked checklist identifies the included Tasks. A release preparation checkout starts at the pinned
commit. Each build owns a separate detached checkout and retained ref at
the exact candidate SHA and tree. The pinned source and build survive later
dev work. The existing installer, installed verification, main publication
and Task completion boundaries still apply.

The legacy branch retirement compares current Await results, available Git
objects and the whole effective tree against dev. A conflicting merge or a
clean merge that would change the dev tree requires proof that the unique work
has been carried into dev before retirement. The old branch head is retained
under its own archival ref before losing reachability. Existing receipts,
historical checkout paths and archived build identities remain readable.
If later legacy-approved work changed an individual Await effect, the
confirmed legacy manifest can bind that exact Await revision to its whole
prepared tree. Activation and release pinning prove that tree's effect from
its original base in the proposed dev tree. An exact older receipt alone
cannot attest the effect, and a new Test cannot use a legacy acceptance.
If the migration changes paths of that composition, the preview can bind
the migration Task and its exact Integrate operation. It verifies the old
manifest's effective tree in dev immediately before Integrate, applies that
operation's actual before/after delta to the old tree, and verifies the whole
projected effect in the new dev tree. The activation digest binds the
projection and both original trees. Later pins reconstruct that projection
from the retained commits and verify its effect in the pinned dev tree.
If retirement stops after detaching the managed checkout and before updating
the refs, confirmation with the original digest revalidates the recorded intent
and current Git and Await identities before continuing the ref transaction.

## Exact retained insertion (ADR-HUB-460)

The existing literal replay proof may also verify one pure insertion independently
of Git's ambiguous hunk alignment. For unchanged regular-file mode and nonbinary
UTF-8 bytes, the exact inserted block must already occur in the candidate and its
reinsertion must reproduce the entire replay byte for byte. No removal,
replacement, semantic or cyclic equivalence gains this credit. Native graph,
selection, identity, replay boundaries and the other content proofs remain intact.

## Task card archive (ADR-HUB-466)

Ordinary card archive does not attest delivery. It can clean exact, clean,
Task-owned branches and worktrees using the existing published-result proof
independently of which runtime is currently installed. Unverified repositories,
later or foreign branches, and dirty or ignored data are preserved. Confirmation
binds current Task revision, the exact cleanup preview and any retained
artifacts. Partial cleanup leaves its originally admitted plan for readback,
and an addressed continuation observes the remaining artifacts without
repeating the deletion. Closure with unapproved leftovers requires a fresh
explicit confirmation.

## Connected GitHub account (ADR-HUB-254)

The Hub owns one optional GitHub connection for its managed Git work. The
account owner verifies the account before saving its credential under
current-user Windows DPAPI and the existing private-directory ACL. No credential enters a Task,
command receipt, agent instruction, provider environment or ordinary diagnostic.
The shared public profile contains only name/email and a generation-bound credential
helper locator. GitHub permissions remain those of the user's access token.
Browser OAuth uses the shared registered application. An explicit sign-in through
authenticated Hub control starts it (ADR-HUB-610). The GitHub callback marks its bounded attempt at the isolated OAuth Worker.
The initiating Hub polls over HTTPS and proves its possession of the PKCE verifier.
The exchange uses the Worker's secret, redeems only once, and sends the token only to
that caller without storing it at the Worker. The existing account owner verifies
the final token before atomic selection. The OAuth
request matches the existing Git and GitHub CLI scope set
`gist read:org repo workflow`. Actual permissions are the intersection of the grant,
account rights, and organization policies. No separate private email scope is
requested; the authenticated account's numeric noreply address is the fallback.
The same authorization URL opens in the Hub-owned agent Chromium when its
visible mode is available. Preparing Chromium is cancellable and precedes
issuing the OAuth attempt. The GitHub web session stays in that Chromium
profile. Verifying or establishing a web session for an existing connection
uses the website and leaves the Git credential lifecycle independent.
See [ADR-HUB-768](../decisions/ADR-HUB-768-github-chromium-session.md).
The shared Git/gh/API credential owner enforces expiry and renews an expired
access token in the background or on demand when the connection has a valid
refresh grant. Authenticated sign-in can return both tokens to a compatible
Hub. Both tokens are protected by DPAPI and rotated atomically under the same
Git profile identity. Temporary failures keep the account selected and save the
five-minute retry deadline with the original attempt across restart.
The Worker holds the encrypted result long enough for the next recovery cycle.
For an uncertain admission, readback first reconciles the original attempt.
An unknown result permits an explicit retry of the exchange with the original
proof after reconciliation. The Worker rechecks admission and the stored result
before retrying, preserving an active exchange, a completed result or a rejection.
An expired access token with recoverable authorization is shown as recovering,
and only a usable access credential is shown as connected. A disconnected or replaced profile stops
the old recovery. A legacy connection without a refresh grant, an expired or
rejected grant, or a confirmed unavailable completed result requires explicit
sign-in. Application registration and real grants belong to the deployment
owner. See ADR-HUB-640 and ADR-HUB-733.
Cancellation/replacement invalidate pending authorization immediately, but replies
join the existing credential writer through publication/readback and cleanup.
Pre-publication cancellation preserves the original selection; a publication that
wins is reported as the actual selected account. A completed reply cannot report
an old account and then be followed by that cancelled attempt's publication.
Quiesced snapshots join the same section; ordinary live reads stay independent.

Internal commit/merge/commit-tree writers and both provider launch paths consume
that same profile for new work. A persistent provider reads the latest atomic profile
on each Git invocation; reconnect does not restart a turn. GitHub HTTPS credentials
go only to Git's credential pipe; the gh launcher supplies its token only to its own
GitHub CLI child and redacts accidental token output. Foreign hosts receive no Hub
credential. HTTP 401 and Git rejection apply only to the exact credential used.
An earlier credential cannot reject a newer pair. Authenticated requests are
never repeated after a permission refusal.

Global Git configuration, existing keys, original commit objects/authors/hashes,
Task ownership/CAS and native content/history guards are unchanged. New synthetic
archive anchors bind their Git identity once to the original archive receipt, so
retry cannot change an already-created anchor after account reconnection. With no
connection the previous Git defaults remain; this is not a server-side authorship
enforcement or signature policy. Offline historical source projection is not a new
interactive writer and must not re-attribute historical work to the current account.

## Exact retained insertion (ADR-HUB-460)

The existing literal replay proof may also verify one pure insertion independently
of Git's ambiguous hunk alignment. For unchanged regular-file mode and nonbinary
UTF-8 bytes, the exact inserted block must already occur in the candidate and its
reinsertion must reproduce the entire replay byte for byte. No removal,
replacement, semantic or cyclic equivalence gains this credit. Native graph,
selection, identity, replay boundaries and the other content proofs remain intact.

## Task working folder and archive (ADR-HUB-466, ADR-HUB-613)

Confirmed Delete removes the card after removing its listed managed worktrees
with all of their contents, including Git-ignored files. The Git cleanup owner
checks the exact Task, repository, branch and worktree path before deletion.
An existing Git worktree lock refuses before removing files. The original
Delete records the directory and registration identities before removing a
worktree, so a partial removal can continue only on the same directory.
It removes the checkout without following directory links and unregisters the
absent path. The containing directory is removed when empty. External link
targets, neighboring checkouts and separate artifact owners keep their data.
See ADR-HUB-741.

Ordinary Close archives the card and removes its managed working directories and
local Task branches immediately, including dirty or unpublished work. It
preserves the Task record and workflow history. Desktop, Web and a bare
hub_task_complete call use this command. It needs no publication evidence,
runtime verification, network access or cleanup preview. The durable close
intent lets the original operation resume if deletion was interrupted.
The Task container is `data/task-worktrees/<task-id>/`. The repository checkout
has an ignored `WIP/`. New Task-specific Integrate and Accept captures and local
scratch are siblings of that checkout under the container. Store non-Git
artifacts that should survive Close under
`data/task-artifacts/<task-id>/<artifact-name>/` as soon as they are identified,
with a `README.md` alongside them.

Close removes the whole container, after removing linked worktree registrations
and the Task branches under the existing Git and Task owners. It also removes
legacy conflict checkouts by their original Task binding. A queued operation
must recheck the Task under its lease before creating any files. Unidentified
legacy entries, original receipts, shared Git objects, dev, PreRelease and the
separate Task artifacts remain available.

Codex uses the explicit Stream working directory, or inherits the Workspace
working directory when the Stream setting is empty. This applies on Dashboard
Task Start and when starting or resuming a turn on an existing Thread, including
after Close or a confirmed Delete. The sandbox mode is independent of cwd.
An available managed Task checkout remains the edit and Git operation binding.
With the release workflow disabled, a Task without a managed checkout uses the
ordinary project access rules.
See [ADR-HUB-723](../decisions/ADR-HUB-723-codex-cwd-after-close.md).
See [ADR-HUB-745](../decisions/ADR-HUB-745-codex-cwd-after-delete.md).

Explicit `archive` with `retain_artifacts=true` closes the card in the Task
store and preserves workflow status, Git artifacts and publication evidence.
Its confirmation binds the exact Task revision and needs no Git inspection
or release receipt.

The explicit legacy archive mode does not attest delivery. It can clean exact, clean,
Task-owned branches and worktrees using the existing published-result proof
independently of which runtime is currently installed. Unverified repositories,
later or foreign branches, and dirty or ignored data are preserved. Confirmation
binds current Task revision, the exact cleanup preview and any retained
artifacts. Partial cleanup leaves its originally admitted plan for readback,
and an addressed continuation observes the remaining artifacts without
repeating the deletion. Closure with unapproved leftovers requires a fresh
explicit confirmation.

## User-selected Task status (ADR-HUB-628)

Dashboard status selection and explicit MCP manual status update the card even
in a release-enabled Workspace. The Task revision, visible status and original
lifecycle outcome are saved atomically. Manual changes preserve the underlying
release status, release revision, selected results, Git references, turn bindings
and prepared PreRelease. Moving a card manually to or from Await does not add
or remove an accepted release result. A successful ordinary workflow transition
replaces the manual selection and uses the existing release evidence and owners.

Manual Done leaves the card open. Close remains a separate operation with its
usual artifact, publication and cleanup checks.

## Verified manual delivery (ADR-HUB-466)

Manual release verification checks the exact runtime, manifest, source and
main/origin once for the release. Ready requires the authenticated live desktop
control owner, matching PID/release and a stable endpoint. Manual Done reads the
same Workspace/repository/revision/release/manifest from the completed manual
main-to-dev synchronization journal, sealed after the final dev readback.
An older journal without confirmation requires readback through its original
sync owner. Done verifies local Task-result containment and records the journal
binding in its own durable outcome. The original Done request ID is replayable
from that outcome. An Await-to-Done transition binds
the configured project root and exact Task revision/status. Close is a separate
operation; neither install verification nor origin access is part of Done.
Manual Complete checks the published Git revision and exact Task-result
containment, independently of the current installation. It checks remote main
once per invocation for a standalone publication clone. Later checks in that
invocation recheck local repository and artifact identity.
Manual main-to-dev synchronization verifies the installed bytes in one proof
per invocation. Before checkout, ref promotion and terminal readback it checks the
same manifest, installation, runtime endpoint, published authority and verified
files' identities and change metadata. A change invalidates the invocation's proof.
Immediately before each effect and terminal settlement it checks current dev state
and physical ownership. Partial effects keep the original recovery identity.
See ADR-HUB-569 for the one-proof boundary.
For Integrate against the exact publication, an independent update of the installed
pointer's retired-runtime list can coexist with the baseline proof when both
retirement records are valid. The active and rollback selections and bindings,
other pointer fields, and exact active manifest bytes still bind the proof.
Retained-source history continues to require its original retirement evidence.
Preview/confirmation uses existing Task CAS. Complete removes only the listed
clean managed branches/worktrees after exact published result/current HEAD
verification, then archives the card. Every present worktree must independently
pass current Task ownership before planning and again when consuming cleanup,
including repositories with canonical Git refs and historical source pins.
A published HEAD alone grants no ref ownership.
An absent historical workspace can supply an artifact-only branch only when its
name matches the existing Task UUID/repository branch or current numbered Task
branch. This check also applies on consumption/reopen; old evidence is not a waiver.
Ignored WIP/dependency receipts and dirty or unpublished/later work block cleanup
and remain intact. Their artifact owner retires them separately.
A partial cleanup retains its admitted original intent;
addressed reconciliation checks the remaining subset and finishes that original.
An already closed archive can receive a fresh read-only cleanup preview and
confirmation without rewriting its status, workflow or completion time. An old
canonical manual Complete can pin its source via completed_operation_request_id.
Missing receipts require fresh publication and Task-source proof. Preserve-only
old confirmations and already admitted legacy cleanup keep their original meaning.
If physical cleanup already removed the exact owned Task/repository-key path,
its still-registered Git worktree can be listed separately in the same preview.
Positive path absence, unchanged branch/head and the exact non-reparse managed
Task parent are checked again before targeted native worktree removal and branch
CAS. Existing/replaced/foreign paths refuse. No global worktree prune is used.
When the registered primary remains behind an already published main, the
configured Hub-owned standalone clone is the read-only delivery authority.
Its existing marker must bind this primary/common directory and managed layout.
Its clean main/HEAD/origin and actual origin main must match the requested
published revision. A foreign remote/root, stale tracking, or changing identity refuses.
Proof and confirmation retain that binding while primary HEAD/index/tree stay
unchanged. Without an existing clone, the retained primary-only proof remains.
The explicit main-to-dev service may bind the same proof to its existing
isolated native sync journal and expected dev revision. Normal conflict
resolution and fresh delivery fences precede dev CAS. Historical publication
and UNKNOWN receipts retain their meaning; no release generation is made.
Distinct dev and published object closures are combined by the existing owned
object store and invocation-only math view, not by fetching into primary or
altering its refs. The normal isolated journal still owns resolution and dev CAS.
When the issued manual merge needs additional Task compatibility beyond its
automatic/conflict composition, the same service can receive a separate exact
`nativeResolutionReview` (`requestId`, original `text`). Its existing
`native-merge-review-v1` envelope must be backed by a successful authenticated
inter-Stream receipt bound to the Task Workspace and exact review context.
Agent rules govern reviewer selection. Ordinary conflict-only merges do not
require a compatibility review receipt.
The bound operation/delivery/identity, all bases, original journal and issued
stages, canonical automatic inventory, exact candidate/tree and complete
before/after changes are recomputed. The full selected-content consumer accepts
only that exact reviewed delta. Foreign/stale/changed/unaccepted input refuses.
The same native journal retains this input before normal continuation; reopen
cannot lose it by omitting an optional argument. Its real receipt is rechecked
through full validation and delivery fences. Business identity and original
manualSync arguments remain unchanged. No release worker, new approval ledger,
path allowlist or fake publication evidence is introduced (ADR-HUB-466).
The native sync math binds every best merge base for both retained publication
and verified manual policies, including criss-cross histories. It rejects a
changed set rather than selecting one convenient base.
Delivered managed source may prove manual workflow Done without an Integrate ref;
the existing status owner requires exact Task/status CAS and records the
confirmed release/managed-head evidence without manufacturing an Integrate result.
An unrepresented historical repository may only be explicitly retained with
its exact managed path/head pin. Its contents are preserved, not certified
published. Canonical referenced repositories and managed source still require
the full delivery proof; retention cannot exclude them from it. A cleanup preview
identifies this retained repository as an obstacle instead of deleting it.

## Agreed local main synchronization (ADR-HUB-594)

The operator's agreed local main advance can use the existing native
main-to-dev owner without publication or installation evidence. It binds the
original operation, repository, previous and current main, and expected dev.
The same native journal owns any conflict and the later dev CAS. A changed
main or an independently advanced dev preserves the original conflict and
refuses stale delivery. A completed retry reads back the original result
without moving later dev. Integrate with stale dev stops before preparing a
detached Task merge and leaves synchronization to the main owner.
An explicitly selected independent checkpoint may read an original completed
result by its journal hash and operation identity. The replacement's managed dev
must have the exact completed commit, tree and clean index and worktree, and
its main must equal the agreed revision. Its refs, object storage and linked
worktree metadata must be physically independent. The checkpoint readback creates no new
delivery, never applies an unfinished result, and does not retire the old guard.

## Scope after removal of the release mechanism (ADR-HUB-463)

The application has no release operation, generation, freeze, publication worker,
release recovery, automatic finalization or release-only MCP/HTTP/CLI surface.
`hub_release_*`, `release-api.mjs`, `release.mjs`, `recipe.mjs`, `publish-all.mjs`
and `publish-changed.mjs` are removed. Historical ADRs describe their former
behavior; they are not executable continuation instructions. No replacement
release orchestrator is introduced.

Tasks retain their existing CRUD, comments/history, requirements, checklists,
ownership, managed Git branches, Integrate, Accept, conflict continuation, return,
cleanup and absorption. User-authored rules, persisted receipts and historical
SQLite data are not rewritten or deleted by this change.

## Authority and original identity

Ordinary Integrate and Accept may recover the source locator for an installed
portable variant from an operator-configured, hash-bound retained prepared
manifest. The installer, public baseline, both manifests, exact checkout and
physical source/runtime bytes are validated by the installed-source owner.
Only the published or exact OWN base grants composition and metadata authority
(ADR-HUB-403). The source operator route does not replace the running runtime.

Task mutations require their genuine authenticated Workspace/Stream/Thread
actor, original request ID, complete arguments and exact argument hash. Card
revision/CAS and accepted Git result are distinct identities. Metadata changes
do not invent a new accepted result. Reconnect, lost ACK and UNKNOWN reuse the
same original; elapsed time or a CLI exit is not evidence of a settled effect.
Existing task-operation reads, supported stop and retained-unknown semantics
remain authoritative. No new global queue or lock serializes unrelated Tasks.

The persisted settings keys `releaseWorkflowEnabled` and `releaseManager` keep
their Task branch opt-in and acceptance/cleanup authority. The visible labels are
"Release workflow" and "Role: Release manager (RM)" by default. See
[ADR-HUB-805](../decisions/ADR-HUB-805-english-rule-names.md). Their built-in instructions describe the
user-agreed manual process, not an API or worker capability (ADR-HUB-463-policy).
Literal true enables each corresponding policy independently. A Folder
connection can also enable release workflow for its Workspaces. The Task
lifecycle and its SQL checks use the same effective release workflow setting.
The policy name and text are editable through the predefined rule. Provider
instructions place the effective policy before authored content at its scope.
Stored authored copies remain ordinary user content and are never recognized,
rewritten or deleted. Thread rotation and catalog reopen preserve this boundary.

The historical Task title rule (36 characters unless meaning requires more),
claim/dependency ensure/verify, native integration/absorption guards, resource
locks, primary protection and explicit user exceptions remain intact. Before
creating a Task, inspect all Workspace Tasks and their results; continue matching
unfinished work, account for completed work, clarify contradictions, and link
related results and differences for a new Task.

Manual delivery pins the checked dev composition without stopping executors.
Version and release notes are prepared in the release checkout. Installation
uses the built installer and verifies the actual Ready state, source and
affected behavior. Corrected candidates get a new build and installation.
Only failed and affected checks repeat without
another concrete reason. After success: exact checked main push, main-to-dev
sync, GitHub Release only if Workspace rules require it, verification of all
Workspace-required delivery stages, and Task Done/Complete. Cleanup and
backup retention are separate. Post-publication corrections belong to a later
release; published source, assets and original outcomes are preserved.

## Git effects of interrupted Integrate (HUB-524)

The Windows Job proves retirement of the physical Git tree. For the exact
original Integrate intent, the cancellation owner separately reads dev and the Task
result ref under the repository lease. The original lifecycle receipt retains
its interruption and actual Git evidence without another ref mutation. The
next Integrate requires ordinary ownership and admission. See ADR-HUB-524.

## Managed claim, Integrate and Accept

Claim returns the canonical managed checkout with its claim/custody binding.
For OpenCode 2.4.5 an active Claim also makes the returned worktree available
to native tools in the exact claiming turn. The original native session and
its Location remain the owners of history and message routing. See ADR-HUB-676.
Dashboard Start and Continue keep the OpenCode Thread at the configured Stream
directory or its Workspace fallback. The admitted start gives only its exact
turn access to the issued Task checkout through the native Claim scope.
A retained native Thread whose checkout is gone can move in place after an
exact direct Close and verification of the registered repository. See
[ADR-HUB-769](../decisions/ADR-HUB-769-opencode-start-directory.md).
An ordinary Claim owns its Task worktree and refs. Its first base ref is created
in a Git transaction that compares the accepted main commit. Ordinary Accept
records the committed Integrate in current dev history under the existing
Workspace Accept, Task and repository owners.
An ordinary Integrate for a Task outside Await admits under its Task owner. Its
repository dev owner protects the Git effect through exact terminal readback and
the durable Task result. An Integrate whose Task joined Await while it was queued
releases the Task owner before entering the Workspace Accept lock order. Accept
membership changes, absorption and the specialized recovery paths retain their
existing admission and authority fences.

A fresh ordinary native Integrate records the original Task snapshot and committed dev
input. It prepares an automatic merge in the existing Git object database under
its Task owner without a separate repository, fetch, index or checkout. An
Integrate conflict or protected changelog difference uses the existing owned
materialization. At Integrate cutover the dev
owner compares current main and dev with the prepared inputs. It binds the
prepared commit, tree and content proof to the original operation through its
terminal result. A changed input restarts preparation. Recovery reads the
original journal and Git objects. It may prepare against newer dev only before
a target is admitted. Historical captures and issued conflict checkouts retain
their original format and owner. See ADR-HUB-584.

A repeated Test can use the sealed agreed main for selected-content replay when
Git finds exactly that main and one earlier result of the same Task as the two
common bases. The earlier result requires a committed Test receipt and its
matching prepared journal. The recorded Test commit must have the exact tree
and ordered parents and belong to the current dev history. A new original seals
that evidence at preparation. Existing originals keep their recorded authority.

Task Git still validates exact main/publication baseline, registered repository
identity, branch, commit, selected content and worktree state. It does not adopt
rolling dev, another checkout or a broader operational aggregate as Task source.
A new Task base uses accepted local main. If a verified publication for the
same repository is known, local main must already contain its commit. A refusal
creates no Task base and preserves the original claim receipt. An existing
Task keeps its recorded base when it is claimed again.
The publication lock covers the freshness read and first base ref transaction.
Git verifies local main in that transaction, which also consumes an explicitly
overridden dependency wait when present.
Fresh ordinary Integrate uses Git authority from the registered Claim base,
committed inputs and exact publication. It does not inspect the installed
runtime or import its retained source history. Adopted results, historical
bases and resumed originals with publication or installed-source bindings
retain their corresponding verification. See
[ADR-HUB-584-ordinary-test-git-authority](../decisions/ADR-HUB-584-ordinary-test-git-authority.md).
A recorded dependency can pass ordinary Integrate when its exact result is
already in committed dev. A composition proved by the same live operation
can use its existing capture at terminal readback after checking the capture
identity and exact Git refs. See
[ADR-HUB-584-ordinary-integration-claim](../decisions/ADR-HUB-584-ordinary-integration-claim.md).
Dependency ensure, explicit reviewed custody recovery, empty-WIP fencing and
committed claim readback retain their existing checks and receipts. A historical
forward fence does not reserve the working copy against ordinary claims. Task
Git uses the established Task checkout and its existing locks. The withdrawn
request remains fenced from assignment and result writes. A new ordinary binding
also supersedes an unconsumed declared successor.

Dependency ensure reuses the existing installed set by exact dependency
compatibility under the shared input owner. That source remains stable across
updates of a regular checkout's `node_modules`. Each Task keeps a local
`node_modules` directory and its own cache. A warm attachment publishes
package directory references once without rehashing or linking individual
package payload files. Explicit verify still validates the installed source.
When the shared input is absent, a compatible installation already in the
registered main checkout seeds it once without running npm. The shared input
owns its own bytes so an update of main cannot change a running Task's
packages. Replaced per-file attachments retain their local files and cache. A
project with task-local install inputs keeps its local npm path.

A retained shared input with an npm success marker and no published proof can
be recovered explicitly after the addressed Claim has durably stopped. Under
the Task, dependency and shared input leases, recovery confirms the project,
runtime compatibility, intent, pinned marker, installed lock, package graph
and bounded inventory. The intent and marker must originate within the
original Claim's lifetime. For an unpublished input, one bounded inventory
records file and directory observations for publication. The installed lock
and package manifests read by graph validation also supply their inventory
hashes. The installed lock and graph are validated before any mode change.
Already read-only files keep their modes and timestamps. Writable files are
hashed through their open descriptors after sealing. For a graph file, that
hash must match the bytes already validated by the graph check.
After graph validation and the ownership fence, the no-replace publication
checks exact directory membership, file identity and link targets against
the bounded inventory, along with the retained evidence and staged proof.
A successful recovery atomically publishes the proof
without starting npm or attaching to the Task. The usual subsequent ensure
can use that proof. A different input, incompatible install or unresolved
process guard refuses and preserves the retained slot.

Integrate integrates the addressed Task result into dev through the existing native
Git owner. A conflict issues a bound native checkout; a normal resolution commit
must match the captured parents/stages, preserve automatic clean context and
retain all earlier and new owned content. Integrate failure/unknown does not imply
acceptance.

### Historical Accept compositions

The previous Accept workflow used `TaskIntegrationService`, `TaskCompositionPlanService` and
`TaskIntegrationGitService`. It reads the current selected Task set, canonical
accepted results, full native history and live Git authority. It prepares and
validates an isolated candidate, rereads authority at the existing promotion
boundaries, and commits the Task transition by its existing final CAS. A late
change refuses/rolls back through the existing owner; a partial prospective
composition is not an accepted PreRelease. Primary and unrelated checkouts,
prepared/checkpoint state and prior accepted results remain protected.

The current Task revision and repository select the
exact successful Integrate receipt. The receipt binds the tested result and its
dev integration independently of the current Task branch. A contradictory receipt
refuses acceptance. Historical results without a receipt retain exact first-parent
verification, and specialized transfer and selected-composition proofs keep their
owners. The existing Git promotion and Task CAS protect the candidate, checkpoint
and selected content. A partial composition remains under its original operation.

Ordinary acceptance uses the current owned PreRelease ref as the left parent
and merges only the exact accepted Test result. A previous prepared checkpoint
can describe an earlier ref. The new manifest retains the selected set and
binds the single append to its exact starting ref. The existing content proof
covers the appended result and all earlier accepted results on the final tree.
An already contained result keeps that ref after verification. A conflict is issued in the
existing private native merge checkout. Return and an explicit set rebuild keep
their existing composition path.

Original-ID reconciliation can continue an ordinary prepared promotion using
the exact pending Task transition, current publication and ordered selection,
original prepared journal, and the physical standalone clone. The prepared
target must already be checked out and match the entire index and worktree.
The old PreRelease ref and checkpoint must match the journal's saved state.
The owner verifies the retained native graph and selected content and
reconstructs the original manifest digest before promoting the ref by CAS.
No second checkout, merge or original Accept is issued. A journal addressed
to the original also permits readback of the promotion's own later ref and
checkpoint writes. Foreign or missing evidence leaves the original unknown.
Unaddressed v1 journals are compatible only at the detached, pre-ref boundary
with exact manifest reproduction. New ordinary Accept preparations record their
original operation ID. This compatibility read is needed only while a v1
preparation admitted by an earlier version remains unresolved. See
[ADR-HUB-530](../decisions/ADR-HUB-530-interrupted-await.md).

Ordinary Accept appends to the exact confirmed PreRelease and its durable
manifest. The owner checks the current canonical selection and reads current
Git and Task authority before promotion and CAS. The confirmed tree proves the
retained paths across disjoint appends. An overlap, historical metadata or an
unconfirmed prefix invokes the applicable native content or history proof.
When the historical replay leaves the confirmed file unchanged, an overlapping
append can prove a repeated insertion only for the exact clean incoming file.
The clean-side replay must insert one adjacent, byte-identical block already
retained at its mapped position from the confirmed prefix. Both sides of every
raw historical conflict must match their mapped block in the prefix replay.
The incoming merge and prefix still require their own proofs.
The retained insertion proof reads both incoming replay sides once. It uses
an entry only if both complete Git records show that the path, its ancestors
and descendants are free of unresolved conflicts. This includes conflicts
reported in structured messages without unmerged index stages. A conflict at
an unrelated path does not change this entry's proof.
The ordinary confirmed path requires neither the primary working state nor the
installed product. Exact upstream adoption and release publication keep their
origin/publication checks. Legacy and multi-repository preparations still use
the fresh acceptance plan pair from
[ADR-HUB-461](../decisions/ADR-HUB-461-fresh-acceptance-plan-pair.md).

For a fresh ordinary Accept in one repository, a local main behind the
publication does not require inspecting the installed runtime. An exact selected
adoption or a retained partial Git publication for the selected Tasks can still
require the installed-source proof. The native Git candidate owns the current
main, selected adoption refs and publication checks at promotion.
The application checks the current Task plan first. The Git owner reads
publication once after the mutable adoption and historical checks, using the
same record for the publish base and metadata. Each effect boundary reads the
live inputs again.

For a historical Claim in an approved common Git migration, Accept can use
the reviewed main to check the selected Task's inherited release metadata and
replay its own content delta.
The original successful Integrate receipt, native journal, selected result,
Claim, repository and exact dev merge must bind that same approved main. Keep
the composition, published and retained-content bases from the confirmed
PreRelease. Full rebuilds use this same proof for each exact selected result
whose Claim predates the reviewed main. Reread the original evidence at
promotion, on resume and when validating the prepared or retained selection.
This compatibility applies to
retained versioned Tasks from before source-only projection.

## Native content and conflict preservation

Task composition includes the exact selected result commits. A source branch
may contain ordinary merges from one or more Task branches. The final commit
is the input to both Integrate and Accept. Neither operation requires a separate
handoff, per-parent approval, return receipt or intermediate Integrate.
An ordinary Task merge into dev or PreRelease keeps the destination tree's
root `CHANGELOG.md`. The selected source commit and its parents stay intact;
the root changelog contributes no Task content or conflict. Release preparation
and synchronization from published main keep their existing authority over it.
See [ADR-HUB-562](../decisions/ADR-HUB-562-release-changelog-ownership.md).
New Agent Hub Task branches start from one deterministic source projection of
their agreed main. The Task base receipt still names that exact main. The
projection physically omits root CHANGELOG and the release version entries in
the application package and its lockfile. Task deltas use the projected base.
Scripts, dependency versions, the lock graph and non-metadata Git objects are
source content. The native composition preserves the destination owner's
metadata and uses the exact selected Task result as a parent. Historical Task
branches and receipts keep their original history and validation. See
[ADR-HUB-593](../decisions/ADR-HUB-593-source-only-task-trees.md).

A managed Task may rebase onto the exact recorded published main from its card
or through `hub_task_rebase`. Rebase writes neither dev nor PreRelease and
does not change the Task workflow status or a previously selected result. Its
new reference binds the exact rewritten result to its effective source base.
Integrate uses that binding for that result and retains historical Claim and
Test evidence. A conflict stays in the issued checkout until continued or
cancelled against the original receipt. See
[ADR-HUB-656](../decisions/ADR-HUB-656-managed-task-rebase.md).

Existing lifecycle receipts remain available to recover the exact older
operations they originally recorded. New Task-to-Task merges are normal Git
history. See [ADR-HUB-573](../decisions/ADR-HUB-573-task-commit-with-merges.md).
Every actual ordered merge parent, automatic tree, resolution binding and
selected result is checked. Normal issued resolution continuation stays within
the original native owner namespace and finite lock ownership; unresolved
checkouts remain available for their supported continuation.

When a sealed older publication precedes the Task Claim, native Test replays
from the Claim if it matches the main commit of the original Integrate and
belongs to the unique common history of the exact source and dev parents.
The common base can prove that ancestry without replacing the Claim as the
start of the full selected delta.

When a rebuild replays a previously accepted Task result, the Git owner can
read its exact prior resolution through the confirmed checkpoint and manifest
chain. This proves an omission only for complete, identical lines independently
added by both current Git conflict stages. The retained copy must match the
accepted location between the same unique anchors, and all other automatic
clean content must remain byte-exact. The binding is verified on reopen
against the same Task, result, manifest digest, historical parents and tree.

The existing independently verified automatic absence, contained publication
replay, ordered later automatic/resolution proof and exact literal duplicate
insertion guards remain unchanged. They do not grant whole-path, ancestry,
semantic-equivalence or once-accepted credit. Earlier/new loss, changed parents,
foreign/stale selection or publication, mode/type/binary loss, automatic-context
loss and changed authority still fail their owning proof. No live branch,
journal, reference, receipt or source result is repaired by a proof read.

Absorption keeps genuine original actor/source/survivor, revision/result/claim,
Integrate/return/full-content bindings, real prospective composition and CAS. A
successful fresh preview yields the exact cleanup token; confirmation is a
separate supported action. Old UNKNOWN history is retained. No source deletion,
implicit closure or second return is inferred from ancestry or a summary.

## Historical publication facts

Task Git may need a previously published base/selected composition to validate
existing branches. `task-publication-history.mjs` reads the old indexed SQLite
facts read-only, with unchanged original authorization/generation/receipt/hash
validation. Its pure legacy decoder is not a store, writer, state machine,
worker or new publication authority. Missing, ambiguous, foreign or tampered
facts refuse; reads never create a database or settle historical outcomes.
Legacy database tables, archived artifacts and retained runtime records remain.

The existing Complete command can preview and confirm an archive-only closure for the
service card of an explicitly abandoned attempt. The historical owner checks
the exact original revision, idle FAILED state, immutable generation, actor and
original selection against the service checklist. The confirmation binds the
same Task revision and custody. The archive keeps the card's workflow status,
member Tasks, all source custody and the original failure and effects as
recorded. It does not produce a release result or delete a worktree. The Task
lifecycle owns the archive receipt, and the legacy decoder is read-only.

## Build, installation and manual delivery

Standalone build/package tools consume the explicitly pinned external tool
package and exact source. Runtime maintenance retains status, verify, install,
package-install, config-validate and maintenance-read. RuntimeHost, restart,
drain, backup/rollback, Ready/readback, immutable runtime identities and their
installation mutex/native companions remain. A runtime `releaseId`,
`releases/` directory or installation publication lock is an installation
identity/primitive; it does not start a release workflow.

Manual delivery prepares the pinned dev composition in the release checkout,
builds an installer from the exact candidate, installs and verifies it, then manually
merges the verified result into main and pushes. This is a human-directed Git
and packaging sequence, not a new application service. Task Accept does not mean
installed/Done, and installation does not automatically finalize selected Tasks.

## Observable checks

The removal is checked by real Task CRUD/checklist/claim/Integrate/Accept against
disposable Git/SQLite, original receipt and history checks, DOM-level Task-role
behavior, application import/startup wiring and independent package/maintenance
checks. No old release full suite or old live release original is run to deliver
the removal. Exact checks and any unsupported environment checks accompany the
reviewed Git result. Historical failed/unknown runs keep their attribution.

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
An explicit live set may bind exact prepared source manifests to independently
retained public runtime bodies under RST-001. Their recovered roots and object
stores are checked with the same reachability rules as ordinary runtime sources.
For managed dev and Task linked worktrees, an absent external repository and absent
named registration are recorded separately from reachable object storage.
Restoring either changes the dependency proof before the next batch.
Explicit disposal and native object provisioning share the native Git object
store lease only while an effect batch unlinks hardlinks to pool files.
The native executor identifies these aliases by the file's volume-relative
hardlink names under the owned pool, regardless of the name in the disposal plan.
The native executor separates ordinary files and directory cleanup from those
batches. Existing process and repository custody checks precede the pool
lease, and unlink keeps the original inventory and file identity checks.
Pool publication and each ordinary native batch share a membership lease so
an inode cannot enter the pool between the batch's classification and unlink.
Provision reads and links out of the pool under the existing pool lease alone.
Publication acquires pool then membership. Ordinary disposal releases
membership before dispatching a pool batch.

A completed native Task capture may include one obsolete dependency junction
at `AgentHub/node_modules` to that same closed Task's absent managed dependency
directory. The explicit inventory binds the entry's own physical identity and
exact destination. Allocation and each effect use the mount-point handle
without walking the destination. A live, replaced, foreign or unrecognized
reparse entry retains the group. Archive-preserving retirement remains strict.

## Retained Task maintenance after main-to-dev compatibility

Exact abandoned FAILED service archive and completed/superseded generation
retention are historical Task capabilities, not release continuation. Their
read-only facts live in `task-publication-history.mjs`; Task integration owns
existing transport/selected retention leases and the Task lifecycle keeps its
preview/token/CAS and repeated inactivity/custody checks. Missing, active,
foreign, changed or incomplete historical evidence refuses. No release worker,
writer or automatic execution is restored. See ADR-HUB-466.
