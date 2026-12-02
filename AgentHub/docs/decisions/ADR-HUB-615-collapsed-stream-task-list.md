# ADR-HUB-615 — Task placement when the Stream section is collapsed

The chat rail shows all eligible Workspace Tasks in one list while the Stream
section is collapsed. Expanding it splits the same ordered set by the selected
Stream. Each Task appears in one list.

The rail layout already owns and persists the collapsed state. The Task board
observes that state to refresh its chat projection. It uses the same filters and
order as before. Dragging within the combined list changes the shared board
order through the existing move action and preserves Stream ownership.
