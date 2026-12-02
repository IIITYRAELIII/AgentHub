# ADR-HUB-613 Task-owned working folders

Task work has one disposable local container. The existing managed checkout,
ignored WIP, Task-specific Git conflict captures and scratch share its lifecycle.
Git common directories, durable operation evidence and kept Task artifacts
remain independently owned.

Ordinary Close removes the linked worktree registrations before removing the
Task branch and container. The existing Task lease serializes work with Close.
Claim, Start and workflow admission reread the existing card and any active
Close intent before creating files. Resuming Close uses its original receipt.

An issued legacy capture stays at its original path until it is explicitly
closed. Its verified Task binding authorizes cleanup of the checkout. Entries
without a readable Task binding stay with the legacy owner. This compatibility
path can be removed once the old capture population has been retired.
