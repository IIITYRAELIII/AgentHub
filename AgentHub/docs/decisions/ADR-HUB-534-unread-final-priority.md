# Direct replies take priority within a Thread

The chronological latest final still owns lifecycle and history catch-up. When a
later inter-Stream-only turn finishes, the saved last-message record carries
the most recent direct final's identity, revision and time. The account's existing
read cursor decides whether that earlier final still needs attention. No second
answer body or unread list is stored. Restored older last-message records retain
their existing marker until a direct final is observed.

The terminal transaction indexes the turn identity, terminal revision, completion time
and verified answer origin. The read model selects entries at the account cursor using
the chronology index. Legacy last-message identities seed the transition. Pre-index
answers already overwritten in a legacy projection do not require a history scan.
Selecting an answer acknowledges its chronological prefix. Clicking "Вниз" in an idle Thread only scrolls. Clicking the running turn
acknowledges the observed tail. New arrivals retain their own marker. The selected
Thread’s current run projection owns the button label through tab changes and history completion. Clearing dotted marks skips a solid mark.

Each document keeps a scalar viewport anchor and offset per catalog binding. Ordinary
switching restores it, including after a newer answer. A fresh document or missing
anchor opens the first queued answer, then the tail if no answer is available. Explicit
turn addresses always win. Anchor restoration, journal jumps and fallback opening
preserve the unread cursor. Re-entry at the same address reapplies placement.
The legacy automatic-read path can be removed once all supported snapshot producers
supply the ready-answer collection.

A same-status terminal revision can omit its completion time. The existing
terminal store supplies its verified completion time to the ready-answer projection while keeping the current revision, answer,
and classification. Commit and exact recovery ACK maintain the same index.
The raw terminal revisions are retained. A late ACK cannot move a newer answer.

An observed Codex turn may retain its accepted root alias in providerStart and its
history item while losing the origin on completion. For this historical shape,
the ready index requires the exact turn, the matching root alias, and the
successful send audit covering both the envelope and the stored message body.
A direct user follow-up keeps the mixed turn direct. Older ready entries recover
this classification in the post-Ready title pass. The regular projection timer
retries a failed pass until it succeeds.
