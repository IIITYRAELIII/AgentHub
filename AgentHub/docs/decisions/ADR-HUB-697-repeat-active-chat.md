# ADR-HUB-697 — Repeated active chat selection

The Workspace and Stream controls can select a chat that is already visible.
Treat that click as a no-op when the visible message surface and the client's
canonical history page belong to the same selection and no reading target
needs to be resolved. Preserve the existing DOM, draft and reading position.
History may paint before the server confirms the selection. If selection
fails, another click can retry it. A response from a superseded navigation
cannot confirm the newer selection.

A different layout or selection, a changed Thread, an unloaded page, a missing
saved anchor, an unread opening target or a return from an exact turn keeps the
normal navigation path. The message surface confirms visual ownership. The
client keeps authority over the page, the route and the reading target.

Carry the captured click ID into existing navigation, request and paint
measurements. The interaction itself is observable even when it needs none of
those stages.
