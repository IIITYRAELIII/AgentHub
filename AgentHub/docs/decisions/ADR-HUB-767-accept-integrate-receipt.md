# ADR-HUB-767 — Accept records the tested Integrate receipt

After repeated Integrate, later work can replace parts of a Task's tested
effect. Reviewing and accepting the tested Task result can therefore succeed
while the final release composition still requires its own verification.

Ordinary Accept matches the card's exact result to the latest successful
Integrate receipt since the last Defer. The result must be an ancestor of the
receipt's dev commit, and that commit must be in current dev history. The
existing leases, dev head fence and card revision CAS bind the receipt,
observed dev identity and Await transition. The dev tree ID in the receipt
identifies the observed commit's tree.

Accept uses Git history for fresh acceptance and leaves refs and worktrees
unchanged. Defer retains inverse application, and combined Task closure
retains content verification. Release pinning is governed by
[ADR-HUB-779](ADR-HUB-779-dev-release-pin-receipts.md). Recovery of historical
operations keeps the original durable identity and rules.
