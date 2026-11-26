# ADR-HUB-564 — Manual Task card controls

Explicit archive and reassignment belong to the Task aggregate. The user's
request supersedes the previous-executor idle requirement for reassignment.
The existing authorization, Workspace boundary, task address and revision
remain authoritative.

Ordinary archive retains artifacts, Git references, workflow status and history.
The Task store commits the closed card and its exact receipt together.
Publication, release-service closure, optional Git cleanup and permanent
deletion retain their separate proof and confirmation paths.

Reassignment atomically commits the exact destination with a durable receipt.
A new destination Stream is inserted through the catalog row writer in the same
transaction. Existing provider bindings retain history and lose authority over
the current result after displacement. The old turn and inputs are left intact.
Archived cards retain their closure status and time.

The existing launch path may continue when the previous executor is available.
The launcher rechecks activity and the committed assignment before delivery.
Otherwise launch is a separate explicit action. An explicit message to an
existing destination Thread uses a context reference in the busy case.
A recovered assignment receipt does not replay a possible launch and reports
unconfirmed delivery separately from the committed assignment.

Verification covers metadata-only archive without a publication receipt,
preservation of Git and history, concurrent exact-revision assignments,
same-request replay after a later assignment, late provider results and the
Dashboard controls at desktop and mobile widths.
