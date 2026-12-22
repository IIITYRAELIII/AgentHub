# ADR-HUB-779 — Pin the complete dev tree using Integrate receipts

The release source is the exact dev commit and tree. Pinning binds each
current Task result to its successful Integrate receipt using the same
history check as ordinary Accept. Pinning does not try to reconstruct
the original patches in the newer tree.

Before creating a new source pin, the owner reports commits above the exact
result on the recorded Task branch and explicit Git revert messages for
that result or its Integrate in dev. The report identifies the exact
candidate and affected Tasks and returns Integrate and Defer as choices.
The Release Manager asks the user and uses the ordinary operations.
An already-integrated observation does not erase the evidence of a revert.
Pin repeats and build pins continue to use the original source receipt.

The release selection, pinned tree, legacy Await evidence and build ownership
stay with the existing release Task. Accept, Defer, and the content checks used
for combined Task closure and legacy activation keep their existing contracts.
