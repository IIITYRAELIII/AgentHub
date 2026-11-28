# ADR-HUB-584 — Scope the dev owner to Test cutover

## Context

In 2.1.32, a Claim spent 1163.888 seconds waiting for the dev owner.
A Test held that same owner for 1704.2 seconds while preparing and applying a
result. Await also took the owner to read committed integration history.

## Decision

Ordinary Claim uses its Task owner and creates its base ref in a Git transaction
that compares the current main commit. Ordinary Await reads a pinned dev commit
and uses the Workspace Await owner for its standalone PreRelease operation.

Ordinary Test binds the detached merge journal and its imported exact target to
one invocation. It takes dev ownership for cutover, compares current main and
dev to the prepared commits, materializes the target and retains the dev owner
through the durable result. A changed base triggers detached preparation again.
Specialized and interrupted operations retain their original recovery path.

## Verification

Hold dev inside a real Test. An unrelated Claim and the committed Git evidence
used by Await can complete before the Test terminal write. Verify stale dev
causes restaging and the same interrupted Test can recover its original result.
