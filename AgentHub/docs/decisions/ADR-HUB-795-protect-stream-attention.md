# ADR-HUB-795 — Preserve attention during bulk answer acknowledgement

The two activity controls acknowledge ordinary ready answers through the existing
per-account, per-Thread read cursor. Advancing that cursor would also cover any
earlier unread failed turn. The inter-Stream control skips Threads with an
unread failure. The read owner enforces the rule on the authoritative
projection and rechecks before advancing the cursor inside its SQLite
transaction. The clear-all control can acknowledge failed turns.

An explicit read of a queue entry keeps its existing behavior. Pending questions
continue to come from the approval projection and remain open when a ready
answer in their Stream is marked read.
