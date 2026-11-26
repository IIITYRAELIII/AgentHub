# ADR-HUB-342: exact terminal absorption in the provider catalog

The Codex catalog receives both a provider Thread projection and the existing
bounded rollout activity observation. A retained provider `inProgress` for a
turn already terminal in that observation could recreate `activityUnknown`
without an active native identity. The shared UI correctly put that unknown
Stream in Active, even after its completed compaction marker was visible.

The existing catalog projection treats exact `completed`, `failed` and `aborted`
native turn identities as excluded alongside its existing internal-turn set,
unless the native observation also lists that same turn as active. Selection
of an existing run cannot mask a different exact current native turn when the
old selected run is already terminal. No text, file age, elapsed duration,
compaction label or final from a different turn supplies terminal proof.

The retained managed run's runtime and execution-owner shortcuts apply only
to the same selected turn ID. A different native turn uses the existing
runtime activity and owner resolvers for that exact turn; catalog projection
does not mutate or retire the retained original run.

This changes no terminal record, managed-run admission, read cursor or unread
criterion. No timer, cache, provider call, process stop or reconciliation owner
is added. Missing/foreign evidence, ambiguous live identities and contradictory
native activity remain conservative. The current UI renders the corrected
canonical activity; unknown activity is not hidden by the renderer.

For the reported A1 incident, the actual native metadata proves that the user
turn and compaction completed. The 09:43 snapshot retained unknown; a later
10:18 snapshot had cleared it without Stop or read-cursor mutation. The exact
provider Thread input to the earlier catalog build was not retained. The
late-`inProgress` mechanism is reproduced against installed 2.1.9 owners using
the exact completed compaction identity, with a controlled provider projection;
it is not claimed as uniquely established historical attribution for 09:43.
The old accepted HUB-342 capture and original UNKNOWN remain unchanged.


## Cold catalog read

An aged rollout can return no terminal rows on an empty cache. For a
provider turn still described as in progress or retained by the runtime
registry, the catalog can then consult terminal status through the existing
durable owner. The lookup is read-only, uses the exact provider, Thread and turn
key, and does not read the final body or drive delivery. Evidence for a
different turn cannot affect this decision. A contrary native active ID keeps
its original treatment. Failed, aborted or completed status can absorb the
late signal; unavailable or missing evidence preserves uncertainty.
