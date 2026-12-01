# ADR-HUB-535 — Phased Codex output in chat

Status: Accepted
Contracts: UI-001, TURN-001

App Server notifications and native rollout records supply the phase and exact
item ID. The existing turn trace carries commentary and partial answers in
provider order, with each following tool group below its associated text.
The chat displays commentary directly and labels partial answers, which remain
visible in saved history. The source item and trace locator continue to address
citations.
Distinct items with equal text remain separate.

The existing answer body carries explicit final answers and the established
unphased compatibility path. Completing an item leaves the turn running.
Interrupted or bounded snapshots may omit a previously observed partial item,
so the read model retains exact partials from the same turn, anchored against
shared neighbouring items when available. A stale read cannot replace newer
partial text observed on the live run. The same canonical owners still settle
the turn, persist its delivery and manage queue occupancy and read state.
