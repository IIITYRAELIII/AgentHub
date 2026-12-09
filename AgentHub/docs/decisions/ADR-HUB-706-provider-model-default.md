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
hides the star action and uses the Codex catalog fallback until the supported
upgrade window no longer includes runtimes without the preference field.

The new Stream button opens the settings card as a client-local draft for its
original Workspace. Explicit cancel discards the draft. General close offers
save, discard and continued editing, even when the draft is untouched.
The same submit path handles both save buttons, preserves values on error and
uses the creation UUID again on retry. The catalog uses that UUID as the Stream
identity and commits the initial settings and rules together. A replay of that
identity observes the committed row and cannot edit it or allocate a second Stream.
Existing clients can still create a Stream without an explicit UUID. The tab
opens after the catalog acknowledges creation. The first send owns Thread
creation, and the star action remains a separate provider preference.
The draft follows the automatically selected model until an explicit model
choice. Saving an automatic choice waits for any in-flight default write for
that provider and resolves the effective model again. An explicit choice is
submitted unchanged, including when a preference write fails.
An ambiguous preference response requires the original command's receipt
before automatic creation for that provider. The runtime commits the receipt
and preference together. The read runs through the same writer queue and
returns the receipt alongside the current preference. A draft can retry the
read or use an explicit model if the receipt is absent or unreadable.
Only a refusal issued by the preference owner before any change, or after a
confirmed rollback, resolves the operation as not applied. Transport errors
can follow a committed preference even when their HTTP status is 400.
