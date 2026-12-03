# DashBot batch delivery and text triage

The Hub repeatedly lost partially read DashBot chunk responses and charged
each download failure to the shared poll backoff. The exact hop responsible for
the historical stalls is unknown. A response timeout after headers does not
identify the failing hop.

The Dashboard relay keeps bounded, command-local download progress. The signed
Worker route can return an exact suffix of the same immutable chunk. The Hub
tries one immediate suffix after progress, otherwise waits for the existing
relay lease, with a short timed wake while that claim remains outstanding.
The longest server cooldown seen while draining started downloads takes
precedence over the local retry window.
Hashes and final publication retain the existing authority. A lost
acknowledgement uses the original command and Task identities.

The existing DashBot Codex Stream classifies Task text after durable intake.
Startup enables triage by default for the shared Dashboard relay. It applies
the configured Task-board model to this Stream, initializes legacy Spark or
absent settings with gpt-6-luna, and preserves explicit
opt-out, configured available alternatives, and the original Stream and Thread
IDs. Voice transcription stays with DashBot-Terra. Provider calls are serial
and have the existing ninety-second deadline. A completed or failed Task
classification is not retried on delivery replay. Pending triage and an
interrupted model call are eligible for startup recovery.
The catalog verifies Thread ownership and persists the pointer atomically. A
result that returns after a Thread move is discarded.

DashBot classifies in the background. The catalog recognizes existing service
Streams and Threads by their stored identities. A new Codex Thread carries
the DashBot source marker in its first rollout record, before the classifier
can save the binding. The durable Stream remains in Other. Manual opening
shows its completed conversation history. The catalog entry carries no
running, recent or unread activity, and terminal delivery produces no
notification. Internal rollout and delivery traces remain available.
When the local index is cold, the first source refresh returns the bounded
rollout tail. The existing refresh cursor then makes older completed turns
available once their import finishes. The complete scan uses a separate bounded
cache. When the import shifts SQLite offsets, the client replaces the provisional
range and restores the viewport by message identity.

The trace joins relay bytes, timing, durable intake, result and model phases
through the original command UUID. Neither byte progress nor a provider turn
is evidence of a delivered Telegram notification.
