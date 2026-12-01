# ADR-HUB-581 — Shared packs for Test and Await

Fresh Test and Await repositories link immutable object files from the existing
owned pool. The producer stores only missing Git objects. Consumers create
their own Git refs, index, config and worktree. Each linked file is retained by
its consumer's directory entry, so a pool repack or removal does not break an
existing consumer. Filesystems without hardlink support fail explicitly.

A pack that contains archive or unrelated objects is excluded from fresh
consumer input. If a legacy or repacked pool cannot cover an exact selection,
Git writes only the uncovered subset into a shared pool pack and later
consumers can link that pack directly. The original archive restoration path
still verifies the complete retained object set and its raw files.

This supersedes the per-consumer packs and file copies described in
ADR-HUB-568 and ADR-HUB-574. Existing consumers retain their original receipts
and layout. Existing duplicate bytes are the responsibility of the capture
retention owner. Test fixtures account for shared payload once by physical
file identity and check separate refs, successful fetch and recovery.
