# ADR-HUB-619 — Cold history and terminal recovery

Status proposed.

Selecting a cold chat reads the committed, indexed history page first. The
existing post-paint refresh starts missing-terminal discovery and durable
identity repair through the existing owner. Later latest-page reads still
return committed rows while that recovery runs, including an empty page when
replay of its first turn is pending. A provider refresh can otherwise join the
same write queue and block these reads. A separate bounded wait
observes the completion for the selected Thread, then the ordinary page
readback uses the settled cursor for older paging
because a replay may insert a turn before the first page. The reading anchor,
existing identity fences, and exact citation validation still apply.

Bulk recovery is bounded by the local history window. When that window is full,
journal turns that finished before the first retained storage position began
would be inserted ahead of the window and evicted again on replay. Exclude
them at candidate selection, even if a later position has an older date. An exact older citation
continues to use the durable terminal and the existing locator checks. A
materialized terminal is still protected from stale writer snapshots; the
Journal and chat read model have separate commit evidence.

Use the opening trace ID for first paint and the deferred candidate search,
terminal payload read, replay, and existing SQLite queue/write measurements.
The original runtime trace gives aggregate recovery time; isolated tests
attribute the new stages without replaying personal message bodies.
