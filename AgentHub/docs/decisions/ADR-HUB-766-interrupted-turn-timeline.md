# ADR-HUB-766 — One timeline for a retained interrupted turn

The retained turn card shows "Ход прерван" outside its collapsed "Выполненные
действия" section when the local interruption is proven. The text is a display
outcome, not a synthetic message, provider terminal or final-answer marker.

In the section, exact user anchors position saved inputs among the existing
reasoning and tool-series descriptors. A matching native item ID and phase
place the original commentary or partial message at its trace position once.
Rows without an exact anchor keep their retained order relative to placed
messages; timestamps and text do not establish additional order. Tool series
keep the existing exact, lazy detail reads.

Turn links focus the card. Message links and citations can expand the section
and reveal their original targets. The history and terminal owners, including
the handoff to a later genuine provider final, do not change. This is a display
change for existing histories and requires no data migration.
