# Desktop restart waits for active turns

The Server Configuration button and the safe restart script request the
same Desktop restart. Its original waits for all Hub-managed active turns
and their finishing phase, including providers whose workers could survive
replacement. An external observer alone does not reserve local admission.
The existing panel continues to own explicit emergency interruption.

The owner checks current blockers and closes admission synchronously when
stopping begins. A pending restart leaves intake and queue behavior in place.
The cutover drains in-flight writes, launches one replacement and settles
only the restart original named by its verified Ready identity.

Older Desktop originals can carry the `manualCutover` marker. The active
restart owner interprets it as the Desktop source with the same wait policy.
Telegram and package restarts retain their provider-specific policies.
