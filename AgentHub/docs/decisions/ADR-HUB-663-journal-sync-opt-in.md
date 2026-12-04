# ADR-HUB-663 — Journal synchronization is opt-in

## Decision

The private config owns `journalSyncEnabled`. Missing settings evaluate to
false on fresh installs and upgrades. The existing URL migration does not infer
consent and does not overwrite the saved switch, endpoint, enrollment or local
data. The Server page applies the saved switch to both existing background
owners. Usage Sync retains its explicit manual actions; local Web, Worker
control, device registry and local accounting retain their owners.

The existing signed control pull advertises live snapshot reads. Once the
Worker has that capability, an authenticated GET requests the current
compact client snapshot through the existing control lane. HEAD only
authenticates and checks the route. One in-flight read is shared for the
same user, source and known version. Larger foreground replies reuse the
existing chunked snapshot transfer with a version-checked readback. This
is independent of the journal switch and performs no periodic upload.
The existing receipt and result outbox own completion of that read. The live
read releases the control pull before snapshot delivery waits for bytes.
An in-flight read keeps its command ID across a repeated lease. Concurrent
live reads are bounded by the control batch size, and close aborts and joins
them.
A Worker that has not seen the capability keeps the existing cached
route for older Hub processes. For a Worker-only upgrade, pin the exact
Worker release and verify that the previous Hub still reads through the
cached route. Check the new Hub with that same Worker for an authorized cold
read and an updated read after an action with synchronization off. Promote
the desktop update after both checks.

Use the existing SQLite publication worker and Mini App journal routes. A signed
status request negotiates the receiver protocol. A full capture produces a
manifest of source identities. When the receiver confirms that exact base, send
upserts and deletions. The receiver checks the base and publishes a complete
new generation only after all content checks and writes succeed. The sender
records an ACK only under the exact content and version. Captured state is
persisted before transfer and exact staged parts are skipped on retry.
For delta and full journal uploads the sender authenticates the current
receiver base in each part, binds it to the content identity, and
persists it with the original pending attempt. The receiver carries
that bound base through staging and checks it at manifest commit.
An exact replay of the current published identity returns its ACK.

A receiver that does not implement status keeps its existing signed full
journal and client snapshot formats. An ordinary failure or auth error does
not switch protocols. A compatible response acknowledging the full legacy
journal establishes the legacy baseline only. Future upgrades automatically
negotiate the newer protocol. No receiver deploy is implied by installing
the desktop update.

## Bounds and verification

The shared Mini App background lane defaults to 64 KiB/s. It charges every
attempt. HTTP backoff is bounded and status refusal stops before a journal
capture. This transport admits at most 256 × 64 KiB compressed parts and
32 MiB of serialized input per upload. The Worker materializes JSON, staged
bytes and the projection in one isolate. This budget leaves room for those
allocations within its memory limit. A known oversized version stays deferred
across a restart while the prior publication stays readable. The legacy JSON
snapshot endpoint also retains its 1 MiB request budget.

A deployment must verify actual receiver compatibility and memory for its
dataset separately. The observed legacy journal near 259 MB cannot be
published in one generation through this transport. Deferred data remains
available locally. Tests use synthetic content and compare source size,
HTTP body bytes, request count, preparation, transfer and retained data.
