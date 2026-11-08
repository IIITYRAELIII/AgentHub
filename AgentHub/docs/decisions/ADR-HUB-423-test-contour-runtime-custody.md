# ADR-HUB-423 — Addressed legacy TestContour runtime custody

Status: accepted for the explicitly requested independent maintenance correction.

## Cause

Contour preparation correctly avoided publishing its candidate. Its later ready
activation wrote a new current/previous object, dropping runtime-retention
custody. Therefore many complete old packages remained unproven to the existing
RuntimeReleaseRetention owner. Directory age or a manifest alone cannot repair
that missing authority. The current release composition is not expanded by this
maintenance Task; ordinary product delivery remains a later release operation.

## Decision

Ready activation captures the actual package binding and uses the existing
runtimePointerTransition under the physical installation lease. Recovery of the
same ready candidate is idempotent; preparation and an unrelated healthy process
cannot publish a pointer. Pointer republishing serializes with installation too.

The existing runtime owner exposes previewLegacyRetirement, admitLegacyRetirement
and reconcileLegacyRetirement for an explicitly addressed TestContour set. No
directory-age discovery or automatic isolated-runtime cleanup is enabled.
Preview binds the exact physical root, literal IDs, manifests, pointer/control
hashes, current ready contour original and current/previous package identities.
Unresolved/failed preparations, active/rollback roots and source borrowers stay
pinned. Only bounded fixed control metadata is read; tokens are not copied into
the plan. Unknown or substituted metadata/root fails closed.

Admission takes the established contour operation lease, then installation
lease. A new storage-retention MaintenanceOperationStore original persists the
plan and expected after-pointer hash before adding observed retired bindings to
current.json. This records a new intentional retirement disposition, never a
historical installation receipt. The original identity/hash and root scope are
checked on every reuse. The same canonical store, not a parallel journal, owns
terminal and UNKNOWN state. A lost before-write reply cannot repeat the write;
same-original reconciliation requires the exact after-write pointer, unchanged
control pins and all bound package identities. Changed context remains unknown.

The native cleanup child remains separate. retireLegacyPackage records each
explicit root-scoped artifact original in the same MaintenanceOperationStore,
then invokes the existing native effect/reconciliation under the held leases.
It does not put a contour child into the production scheduler's parent/registry
or claim that a contour is a non-isolated production context. Its exact child
metadata is checked after intake and on every same-original continuation.
An intake that never reached the pointer's pruning intent still requires the
complete first native body; reconciliation does not grant partial-body admission
before that boundary. Receipt readback and native reconciliation use the same
installation/contour leases, including absence after pointer completion.
An explicit finite withLegacyRetirementSeries keeps those actual root leases
across the addressed invocation: an older installed contour writer must not drop
new custody between batches. Its private async context reuses only that same
owner's real leases, serializes its calls, closes new admission on callback exit
and joins in-flight native work before release. It has no daemon/cache or future
lease flag. Coding, preview and review do not hold this series; a live invocation
conflicts only with operations on that actual contour/installation root.
An admitted legacy binding is not
eligible until its exact disposition succeeded. Per-batch selection repeats
current contour/control/root/source pins and the canonical original proof under
the same leases. Existing native manifest/hash/ADS/reparse/hardlink/no-writer
validation, 64-file/256-MiB/ten-second caps, partial SAME-original continuation and
child close remain unchanged. Foreign/unmanifested user files refuse deletion.
User databases, attachments, credentials, source and histories outside the literal
package roots are outside this owner entirely.

If a later legacy activation loses an already positively partial child's pruning
entry, previewLegacyPackageRecovery binds that SAME child and its succeeded
disposition to fresh contour controls, current/previous packages, source pins and
the unchanged selected root/manifest. recoverLegacyPackageCustody records an exact
repair intent in that child's existing maintenance metadata before restoring only
its pruning entry. The child retains UNKNOWN and its original disposition and
binding. This custody operation performs no native deletion or intake of siblings.
A lost repair reply requires exact after-pointer and protected-binding readback.
A before or different pointer retains the uncertain intent without rewriting it.
Only the separate original-bound native reconcile may settle the artifact outcome.

## Evidence and limits

Maintained owning tests cover the parent activation failure, multiple future
activations, explicit intake, stale/foreign/protected/substituted custody, lost
intake/terminal/native replies, real 64/1 native batches and foreign-file UNKNOWN.
Existing contour readiness and owner-crash recovery remain applicable. Native
Windows checks do not certify production data or authorize a live effect.

Operational source/caller, exact selected scope, protected resources, full cost
model and reviewer pins require a separate concrete approval before effects.
Manifest-declared/logical bytes and historical allocation are not reclaimed-space
claims; actual native effects and preservation/proof/SQLite growth need separate
physical-ID-union accounting. This change adds no throughput promise, sweep,
provider request, runtime installation, release membership or global stop.

Remove the addressed legacy admission API when supported contour installations
have either retired or explicitly retained all pre-custody packages. Keep normal
pointer custody and historical maintenance-original readback afterward.
