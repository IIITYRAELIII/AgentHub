# ADR-HUB-826 — Reference confirmed legacy notifications by revision

The legacy completion registry serves late Codex events while the terminal
and outbox own their durable result and delivery. A confirmed duplicate body
adds its entire size to each general runtime save.

The existing handoff proof checks the source against the current terminal and
its exact outbox revision. A reference can replace the snapshot body once
that revision also projects the same legacy body. The registry associates
the reference and its normalized body fingerprint with that source version.
An identical notification can recover the same revision fence before its
reference becomes readable. A changed version persists its body.

Startup and the existing recovery path read unresolved references through the
read-only terminal Worker. A failed read leaves the saved reference eligible
for recovery. Supersession preserves the previously referenced payload in the
outbox. A late commit using the restored source remains fenced to its revision.
The existing outbox owns all delivery state, retry eligibility and ACKs.

Older snapshots with complete bodies continue to restore. The reference
format follows the legacy completion registry's existing removal condition.
