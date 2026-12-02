# ADR-HUB-564 — Manual Task card controls

Explicit archive and reassignment belong to the Task aggregate. The user's
request supersedes the previous-executor idle requirement for reassignment.
The existing authorization, Workspace boundary, task address and revision
remain authoritative.

Explicit archive with artifact retention keeps files, Git references, workflow
status and history. The published Close path keeps its existing cleanup and
durable intent.
The Task store commits the closed card and its exact receipt together.
The retained archive uses a distinct confirmation token. A stale token
is refused before Git inspection. Inventory confirmations and previously
admitted cleanup retain their existing meaning.
Publication, release-service closure, optional Git cleanup and permanent
deletion retain their separate proof and confirmation paths.

Reassignment atomically commits the exact destination with a durable receipt.
A new destination Stream is inserted through the catalog row writer in the same
transaction. Existing provider bindings retain history and lose authority over
the current result after displacement. The old turn and inputs are left intact.
Archived cards retain their closure status and time.

The existing launch path may continue when the previous executor is available.
Otherwise the card offers an explicit start in its assigned Stream. The Task row
keeps the original checkout holder across successive assignments. The launcher
checks that holder's active runs and queue, prepares the current assignment by
revision, and admits one launch using the existing Task start protocol.
If another reassignment supersedes an admitted launch, that launch's
destination becomes the recorded holder. Its queue or active turn continues
to block a new start after the launcher's local send finishes.
An explicit message to an existing destination Thread uses a context reference
in the busy case.
A recovered assignment receipt does not replay a possible launch and reports
unconfirmed delivery separately from the committed assignment.

Verification covers metadata-only archive without a publication receipt,
preservation of Git and history, concurrent exact-revision assignments,
same-request replay after a later assignment, late provider results and the
Dashboard controls at desktop and mobile widths.
