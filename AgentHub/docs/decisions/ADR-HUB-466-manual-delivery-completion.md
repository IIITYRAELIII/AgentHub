# ADR-HUB-466 — Task completion after manual delivery

## Context

The retained Task cleanup reader uses historical publication state. A later
manual installation may be Ready and present in main/origin while Complete
reports an old revision. Ignoring that refusal or manufacturing a publication
generation would replace the original evidence. Ignored WIP and dependency
receipts also outlive Git clean status and must not be discarded to close a card.

## Decision

The existing RM-only Task Complete surface has explicit `manual_delivery` mode.
Revision, release ID and raw manifest hash are pinned; the runtime root comes
from the configured installation owner. The reader uses the existing installed
verifier and authenticated desktop-control `runtime-health`: live/ready and
exact PID/release must match the process observation. The endpoint descriptor
is stable around each probe and across verification; retained Ready lock/PID
alone cannot certify delivery. The reader reads exact main/origin, proves every
Task result and current managed head is included, and compares runtime source
to Git using the existing source line-ending/LFS policy and compiled Host hash.
Pointer, manifest and process identity are rechecked. Evidence belongs only to
the Task outcome; publication state and original outcomes are unchanged.

Workflow Done precedes closing. Preview and confirmation bind the Task revision
and delivery/retained-artifact description. Existing SQLite lifecycle closes the
card while preserving all branches, worktrees, ignored files and receipts.
Dirty or unrepresented later work refuses. Cleanup remains a separate operation.

The retained `synchronizeMainIntoDev` service accepts explicit `manualSync` with
that verified installation, original operation ID, Workspace and expected dev.
It reuses the existing isolated native synchronization journal, directory/lease
fences and dev CAS. Conflicts leave dev unchanged and expose the isolated
checkout; a normal reviewed resolution is consumed under the unchanged binding
and fresh delivery checks. Partial delivery stays with its original journal.
No generation, publication receipt, orchestrator or implicit adoption is added.

The actual manual main/dev history has multiple best merge bases. The retained
native virtual-base check accepts the manual policy as well as the historical
publication policy, preserving the complete sorted base set and all original
dev/result/operation bindings. No old identity is rewritten.

Two actual completion forms also require explicit support. A canonical Task
result may supersede a historical repository which must remain intact. The RM
can supply exact `retained_repositories` managed-path/head pins for only those
unrepresented repositories; they are recorded as retained, never published.
Canonical results/current source heads cannot be excluded through this input.
A manually delivered Task without a Test ref instead proves all owned managed
heads against the actual installation. RM `hub_task_status_update` Done with
`manual_delivery` and exact Task/status CAS uses the existing workflow journal,
preserving empty Test refs. Complete still requires Done and its own preview.

An old failed read-only manual Complete preview can have an UNKNOWN MCP receipt.
Reconciliation may classify only its exact hash-bound original business form,
with no confirm flag/token or other effect inputs. The read-only contract is
positive evidence of no business mutation; missing lifecycle rows alone are
not proof. Confirmed Complete originals continue to require their admitted
lifecycle/outcome evidence and cannot use this classification.

## Validation

`node --test tests/infrastructure/filesystem/manual-task-delivery.test.mjs`
covers Git containment, mismatched installation inputs, SQLite close/reopen and
idempotence, preserved ignored evidence, and isolated conflict/resolution with
later dev work and origin drift. The affected MCP case checks RM authority and
manual completion argument forwarding. A real dev CAS with a lost reply is
recovered through the same original journal. The public Complete test loses
the terminal MCP write after the SQLite outcome and reconciles that original
without replaying proof, closure or Git cleanup.
The affected readiness test uses the real authenticated local control transport
and covers absent/foreign control, PID/release mismatch, not-live/not-ready and
endpoint/instance drift. The unrelated-live-PID counterexample refuses with the
default installed verifier and status reader.

## Existing owner inputs

The authenticated RM calls `hub_task_complete` with `completion_mode:
"manual_delivery"` and `manual_delivery: { revision, releaseId,
manifestSha256 }`. It reads the preview, then confirms a fresh original with
`confirm_cleanup: true` and the exact `expected_cleanup_token`. Workflow Done
is still an independent preceding operation. A lost reply is addressed by
`hub_task_operation_reconcile` on that original, never by a replacement Complete.

The existing configured Task Git service accepts:

```js
await taskGitWorkspaces.synchronizeMainIntoDev({
  projectRoot,
  publishedRevision: revision,
  manualSync: {
    operationId, workspaceId, expectedDevCommit,
    delivery: { revision, releaseId, manifestSha256 },
  },
});
```

On `review_required`, only the returned isolated `nativeConflictRoot` is
resolved and reviewed. Dev remains unchanged. After review, the owner repeats
the exact same inputs; changed main/origin/runtime, expected dev or directory
identity refuses. UNKNOWN uses the same journal and effect readback. This
service input does not create a release tool or a public synchronization API.

## Current published-main/dev compatibility

The normal isolated main-to-dev merge can meet later Task-only maintenance
work that was originally wired through the deleted release classes. Preserve
that maintenance without restoring an execution state machine or release API:

- `task-publication-history.mjs` reads an exact abandoned FAILED original and
  completed/superseded retention generation from the historical SQLite tables,
  in read-only transactions. It keeps authorization, generation hashes, selected
  checklist, receipt and predecessor-chain checks. A stored execution owner
  refuses archive; the existing Workspace Await lease and repeated Task guard
  surround the existing preview/token/confirmation lifecycle. There is no local
  release worker in this application composition.
- `TaskIntegrationGitService` supplies the existing historical generation bundle
  and selected-repository retention factories under their original Task,
  generation, repository and installation leases. The typed transport owner is
  `TaskGenerationTransportRetention`; its original maintenance kind/owner ID
  and retained namespace remain unchanged for pending original readback.
- The existing storage composition wires those historical readers and the
  existing Task Git artifact owner. An exact three-owner post-removal registry
  may append the retained owners, preserving pending original identities. A
  foreground subset must preserve the canonical relative owner order. Foreign
  reorder, unknown policy, stale bindings and missing proof still refuse.

Historical rows are never migrated, fabricated, settled or rewritten by these
readers. Only disposable tests seed archived records directly. Deleted compose,
executor-amendment and publication workers remain deleted; their worker-only
checks are retired with them. Retained Task, native content, timing, historical
archive and cleanup behaviors are checked through the real remaining owners.
