# ADR-HUB-741 Confirmed Delete removes local worktree contents

The existing explicit Delete confirmation authorizes the destruction of each
listed managed checkout, including unpublished and Git-ignored files. The
cleanup token binds the new worktree-contents authority and the existing
Task revision and Git plan. Close and artifact retirement keep their own
policies. Independent custody remains with its artifact owner.

On Windows, native Git worktree removal can traverse a directory junction.
The Delete owner verifies the managed path, repository and registration under
the existing leases, removes the checkout with the filesystem API that unlinks
directory junctions, then asks Git to unregister the exact absent path. It
continues to remove refs with the existing HEAD checks. An unexpected entry in
the container is outside the listed worktree removals.

If unregistration is interrupted after removal of the checkout, the original
Delete reconciliation can finish the pinned registration after proving absence
and the exact repository, branch and HEAD. The card is removed after cleanup.
Existing previews keep their historical preservation rules and confirmed
successes remain available by the original request ID.
