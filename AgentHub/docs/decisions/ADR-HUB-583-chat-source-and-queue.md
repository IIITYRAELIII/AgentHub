# ADR-HUB-583 — Exact commentary and post-turn checks

Quote confirmation reads the exact group from the current rollout. A displayed
provider item can be a merged projection or outlive a rewrite of the source.
For a turn above the shared projection budget the exact-group worker can
retain its validated result for that group, rehash the same prefix on reuse,
and inspect any suffix. The retained result cannot authorize a different group.
Archived-page prefix hashes and legacy quote validation keep their semantics.

Post-turn compaction checks the latest context reading against the configured
threshold before reading the rollout for idle evidence. It rechecks the
threshold before calling the provider. During one idle check, the same rollout
snapshot can reuse its parsed activity result while the file identity, size and
write timestamps match. A change causes a fresh read, and a changing read
cannot authorize compaction. The existing quiet interval, deadline and
admission ordering apply to both compaction and rotation.
