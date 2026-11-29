# ADR-HUB-584 — Scope the dev owner to Test cutover

## Context

In 2.1.32, a Claim spent 1163.888 seconds waiting for the dev owner.
A Test held that same owner for 1704.2 seconds while preparing and applying a
result. Await also took the owner to read committed integration history.

## Decision

Ordinary Claim uses its Task owner and creates its base ref in a Git transaction
that compares the current main commit. Ordinary Await reads a pinned dev commit
and uses the Workspace Await owner for its standalone PreRelease operation.

Ordinary Test computes an automatic merge and writes its commit to the existing
Git object database under the Task owner. Await uses the same operation inside
the existing release repository, reusing the accepted prefix when available.
A conflict, protected changelog difference or local merge override uses the
existing isolated owner. A temporary ref keeps the exact commit reachable
from journal creation until dev promotion or completed Await. A continuation
can verify the originally recorded
ordered parents, tree and selected content directly from those Git objects.
Historical and issued conflict captures remain readable through their existing
isolated repository.

Test takes dev ownership for cutover, compares current main and dev to the
prepared commits, materializes the target and retains the dev owner through
one terminal readback and the durable result. A changed base restarts
preparation. The direct path adds no checkout, repository or object transport
to a conflict-free Test.

## Verification

Hold dev inside a real Test. An unrelated Claim and the committed Git evidence
used by Await can complete before the Test terminal write. Verify stale dev
causes restaging and the same interrupted Test can recover its original result.
