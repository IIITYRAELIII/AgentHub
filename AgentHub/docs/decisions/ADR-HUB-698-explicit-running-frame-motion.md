# Explicit Dynamic selection controls running frame motion

Accepted for UI-001. Refines the reduced-motion rule of ADR-HUB-420.

The default status effect respects the document's reduced-motion preference.
An explicit Dynamic selection overrides that preference only for the running
frame, including the Nexus compositor and the SVG indicator. Static keeps the
frame visible without movement. This preference is local to the browser or
WebView. Existing saved `dynamic` and `static` values count as explicit
selections, and choosing the already displayed Dynamic default saves an explicit
choice. No storage migration is needed.

The change does not override reduced motion for compaction, answer-arrival or
theme backgrounds. Hidden cards still pause and ordinary updates keep the
running frame's animation phase.
