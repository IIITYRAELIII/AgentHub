# ADR-HUB-583 — Completed commentary and post-turn checks

Codex commentary can be attested by the exact provider item completion or
the exact completed turn payload. The resulting digest describes the complete
raw commentary text. It follows that native item only while the text and identity
match. The browser checks the digest, the selected range and all three original
citation hashes. The original source identity remains the locator for the saved
citation. A preview without matching evidence uses the exact-group worker.
Archived-page prefix hashes and legacy quote validation keep their semantics.

Post-turn compaction checks the latest context reading against the configured
threshold before reading the rollout for idle evidence. It rechecks the
threshold before calling the provider. During one idle check, the same rollout
snapshot can reuse its parsed activity result while the file identity, size and
write timestamps match. A change causes a fresh read, and a changing read
cannot authorize compaction. The existing quiet interval, deadline and
admission ordering apply to both compaction and rotation.
