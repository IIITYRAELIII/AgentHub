# ADR-HUB-741 Confirmed Delete removes local worktree contents

The existing explicit Delete confirmation authorizes the destruction of each
listed managed checkout, including unpublished and Git-ignored files. The
cleanup token binds the new worktree-contents authority and the existing
Task revision and Git plan. Close and artifact retirement keep their own
policies. Independent custody remains with its artifact owner.

On Windows, native Git worktree removal can traverse a directory junction.
The Delete owner verifies the managed path, repository, registration and Git
worktree lock under the existing leases. Before removing files it records the
physical checkout and Git administration directory in the same durable
transition. It removes the checkout with the filesystem API that unlinks
directory junctions, then asks Git to unregister the exact absent path. It
continues to remove refs with the existing HEAD checks. An unexpected entry in
the container is outside the listed worktree removals.

If deletion is interrupted, reconciliation uses that saved physical identity
and the exact Git administrative back-pointer, branch and HEAD to remove the
same remainder or finish unregistering its absent path. A replacement
directory or a locked registration refuses. The card is removed after cleanup.
Existing previews keep their historical preservation rules and confirmed
successes remain available by the original request ID.
