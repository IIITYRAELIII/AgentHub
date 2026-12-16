# ADR-HUB-745 — Codex working directory and Task Delete

Status: Accepted

The durable Thread catalog continues to identify the original Codex Thread
and creation path. After Delete removes the Task row and its managed
checkout, the terminal outcome in the Task lifecycle store proves the
original Task, Stream, Workspace and checkout. The checkout must be absent
and the binding must already exist at the time of deletion. Pending and
failed operations confer no authority.

The direct Delete outcome records its cleanup plan. If the original Delete
continued after partial cleanup, use the original confirmed plan retained
in that same terminal outcome. When Delete removes an archived card after
Close already removed the checkout, the earlier Close outcome must record
that checkout for the same Task, Stream and Workspace. The Close outcome
must fall between the Thread binding and the terminal Delete. These are
existing durable formats and require no data migration. The plans establish identity for history
selection and launch. They confer no file or Git authority on a deleted
checkout.

The explicit Stream cwd takes priority over the Workspace cwd for Codex,
including on live managed checkouts, after Close, and after Delete. When
neither is configured, a verified live checkout can still supply cwd. A
retained Thread with an absent checkout needs an available configured cwd
for provider launch. The sandbox mode does not affect this choice.

Opening the history performs selection only. The deferred command owner
keeps the original message ID, Thread and acceptance rules when the user
explicitly retries.
