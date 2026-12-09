# ADR-HUB-706 — Default model per execution provider

The existing runtime SQLite store owns one revisioned default model per
execution provider. A targeted write commits through the runtime database
mutation queue and returns the saved preference. Snapshot projection uses
the same rows and includes their revisions in its cache identity. An existing
Stream's explicit model and an active turn's captured model retain their
current owners.

The picker updates the default star before the write completes. Each client
orders writes per provider and overlays the latest pending choice on the
confirmed preference. A failed write removes its overlay on settlement.
Snapshots and successful responses advance the confirmed preference by
revision. Paint, queue wait and persistence use the same command trace ID.

New Codex Streams use the confirmed preference when listed in the catalog.
Without an available preference they use the existing Terra fallback when
available, then the first catalog entry. Provider switches in the draft
apply the available preference or the picker's fallback. A missing catalog
can arrive later and supply the draft model after a provider switch. Stored
preferences are retained when their model is temporarily unavailable.

Installations with older state have no preference rows and use catalog
fallbacks. A client seeing an older runtime without the snapshot capability
uses the pre-existing Codex creation payload and hides the star action.
That payload fallback can be removed when mixed client/runtime revisions
without the capability leave the supported upgrade window.
