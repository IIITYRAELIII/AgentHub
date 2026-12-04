# ADR-HUB-656: Managed Task rebase onto published main

The registered Git owner chooses the destination from the local main ref and
its matching published repository record. It computes the existing source-only
projection of that exact commit. The original Claim base and older lifecycle
receipts keep their original identity.

The owner subtracts commits already reachable from the publication by object
identity. It replays the remaining commit graph in parent order, retaining the
effective first-parent delta of each merge and its rewritten side parents.
Both sides of each source delta use source-only trees. This preserves manual
merge content and leaves release metadata with main and PreRelease.

The initial receipt identifies one managed journal. A later control request
can inspect, continue or cancel that journal using the original receipt ID
and arguments hash. A conflict is staged in a detached, issued worktree. A
prepared result waits while the live Task worktree contains local edits or an
ignored path which Git would overwrite. Active Git sequencers and merges
refuse cutover even with clean porcelain. The owner verifies Task revision,
repository, publication, branch, index and
worktree before the branch transaction. Backup refs retain the original graph
and the prepared result. The atomic transaction installs the exact new branch
tip and its effective-base and completion refs. Those refs support readback
after a lost response, including settlement of the original SQLite receipt
after a failed completion write. A Git refusal before promotion keeps the original
branch. A partial cutover is restored only when the index still matches its
owned materialization; new edits stay in place.

Ordinary Integrate uses the effective base bound to the exact rewritten result
or its first-parent descendants. Historical results continue to use their own
base and original receipts. Rebase leaves dev, PreRelease and workflow status
to the existing operations.
