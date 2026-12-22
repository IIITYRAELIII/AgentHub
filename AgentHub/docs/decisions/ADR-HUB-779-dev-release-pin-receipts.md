# ADR-HUB-779 — Pin the complete dev tree using Integrate receipts

The release source is the exact dev commit and tree. Pinning binds each
current Task result to its successful Integrate receipt using the same
history check as ordinary Accept. Subsequent commits may rewrite, extend or
revert those changes. The Release Manager reviews them in Git history;
pinning does not try to reconstruct the original patches in the newer tree.

The release selection, pinned tree, legacy Await evidence and build ownership
stay with the existing release Task. Accept, Defer, and the content checks used
for combined Task closure and legacy activation keep their existing contracts.
