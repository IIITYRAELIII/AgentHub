# ADR-HUB-628 — User-selected Task status without release effects

## Context

The Dashboard routed direct status selections through the release workflow.
Git checks could reject an intentional Done, and changing the same field would
also change which results count as accepted in PreRelease.

## Decision

Dashboard marks intentional status changes as manual. With explicit user
direction, MCP uses the same Task lifecycle owner via `status_mode: "manual"`.
The existing Task row holds an optional manual status, the revision and the
same durable lifecycle outcome, written in one SQLite transaction. Existing
cards use their stored status until a manual choice. The canonical release
status and revision, selected results and Git evidence remain intact. Manual
operations share existing access, lifecycle admission and revision checks.

Ordinary lifecycle operations use the existing release status and proof. A
successful ordinary workflow update clears the manual choice. Close keeps its
own evidence and cleanup checks. Exact repeats read the original receipt or
recover it from the committed lifecycle outcome belonging to those arguments.
