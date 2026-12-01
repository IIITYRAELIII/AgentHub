# Typed retirement of completed Task Git artifacts

Status: implementation; operational activation remains explicit.

Task cleanup intentionally retains ignored WIP. A completed Task can still hold
several private Git materializations with different heads, unreferenced objects,
staged bytes and working bytes. Removing its WIP because the card is Done would
lose that custody. Retaining every physical copy indefinitely also lacks an
artifact lifecycle.

The canonical Task Git owner exposes an explicit `task-git-artifact` retention
adapter through the existing storage service and maintenance store. Its empty
discovery does not automatically adopt old WIP. A new literal maintenance
disposition selects only a private Git repository below an exact completed
Task's ignored WIP. It does not pretend to be a historical creation receipt or
certify the private head. It preserves the source directory, branch, archived
card and every old Task original, including retained-unknown cancellation data.

The adapter requires the canonical completed Task/reference, unchanged source
branch, terminal original execution, no independent claim namespace, a plain
managed artifact path, no current/runtime/prepared source pin, and the complete
registered plus explicitly declared recursive object borrower census. A live or
unresolved execution, unknown custody, path substitution or borrower retains the
artifact. A terminal row with retained-unknown effects remains exactly that;
this operation neither settles nor replays it.

Before unlink, the existing object pool archives every local Git object,
including detached/unreachable/tag roots, and every distinct raw index, config,
refs, reflog and working file. A dirty or private variant is preserved rather
than replaced by the published Task result. Alternate/shallow/partial repositories,
registered worktrees and arbitrary non-Git transport/package trees are outside
this first adapter. Their artifact owners still need their own supported input.

Task, native repository, installation and archive leases cover one finite series.
Full archive proof runs inside the real archive lease on entry. Mutable Task,
source, lifecycle, borrower and physical native checks remain fresh each batch.
Every joined positive native result is durably recorded on the SAME maintenance
child before the next native call. UNKNOWN, failed durable progress or changed
authority stops and joins the producer. The existing native limits and failure
fence are unchanged. Historical artifact readers use the exact typed child's
verified archive; there is no automatic reconstruction into a live source.

The canonical known owner list can append this explicit adapter without changing
old pending/cursor/cycle data. Foreign registries and rollback refuse. Background
cadence skips its explicit pending children while continuing other owners.
Ordinary Complete/Delete still refuses any remaining ignored data; no Task,
branch or source cleanup shortcut is introduced.

Operational accounting uses one physical File-ID union: actual native unlinks,
incremental archive/SQL/proof cost and retained blockers stay separate. The
category is "private Git WIP materializations". A future automatic policy would
need the same positive lifecycle/custody conditions; this change supplies no age
policy, public mutation, blanket legacy adoption or numerical savings promise.
