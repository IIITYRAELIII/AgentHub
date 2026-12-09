# ADR-HUB-719 — Keep native chat selections during redraw

## Context

Replacing a live timeline or retained card moves Chromium's Range out of the
removed subtree. A mouse selection can also include an empty endpoint at the
start of a later row. Inserting cards before that row leaves the endpoint in
place but extends the selected text through the inserted cards.

## Decision

Capture the current single-source Selection before its synchronous chat
projection. Keep an intact browser range. When a redraw changes it, recover
the original UTF-16 offsets and direction only in the uniquely identified
surface of the same chat binding. Use the existing citation message identity
for bodies; for trace text, bind the provider's native item and exact group.
OpenCode's partial-answer and commentary forms share its native step and
text-part position. Text validates the source and original range after
identity has been established. An unchanged prefix of the same live source
can survive an append. An empty browser edge outside the source can be
normalized to the source boundary, but selected text outside it cannot.

When the selected trace stage moves from live to durable history, the exact
matching disclosure stays visible for that selection. With no selection the
existing default applies. Normal refresh, copy, citation and navigation keep
their owners. Selection is neither saved across reload nor reconstructed from
earlier pointer activity.
