# ADR-HUB-535 — Phased Codex output in chat

Status: Accepted
Contracts: UI-001, TURN-001

App Server notifications and native rollout records supply the phase and exact
item ID. The existing turn trace retains commentary, partial answers and each
associated tool group. The chat displays commentary directly and labels partial
answers, which remain available in saved history. The source item and trace
locator continue to address citations.
Distinct items with equal text remain separate.

The existing answer body carries explicit final answers and the established
unphased compatibility path. Completing an item leaves the turn running.
Interrupted or bounded snapshots may omit a previously observed partial item,
so the read model retains exact partials from the same turn, anchored against
shared neighbouring items when available. A stale read cannot replace newer
partial text observed on the live run. The same canonical owners still settle
the turn, persist its delivery and manage queue occupancy and read state.

### Turn exchange

Keep the initial prompt in the conversation and show same-turn accepted
follow-ups and visible phased output in one adjacent disclosure. Provider
item identity determines their order and remains available through SQLite
history and exact citation reads. The live disclosure opens by default;
canonical terminal history closes it and retains the same items for reopening.
Older groups without enough identity to position them against a follow-up
remain visible in the trace. The existing trace still owns tool steps.
