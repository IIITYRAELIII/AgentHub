# Direct replies take priority within a Thread

The chronological latest final still owns lifecycle and history catch-up. When a
later inter-Stream-only turn finishes, the saved last-message record carries
the most recent direct final's identity, revision and time. The account's existing
read cursor decides whether that earlier final still needs attention. No second
answer body or unread list is stored. Restored older last-message records retain
their existing marker until a direct final is observed.

Opening a mixed unread Thread uses exact turn navigation. The displayed direct
final advances the cursor to its own revision. A later inter-Stream reply can
then show its dotted mark. Clearing all replies explicitly advances to the
observed latest final. Clearing dotted marks skips a solid mark.

An ordinary chat entry starts at the bottom. Statistics arrows, turn routes and
priority markers share exact turn navigation. Selection, history rendering and
initial placement complete before the target chat paints. Re-entry at the same
address applies placement again. Subsequent background layout must respect it.
