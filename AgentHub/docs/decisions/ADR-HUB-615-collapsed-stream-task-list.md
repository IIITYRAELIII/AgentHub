# ADR-HUB-615 — Task placement when the Stream section is collapsed

The chat rail shows all eligible Workspace Tasks in one list while the Stream
section is collapsed. Expanding it splits the same ordered set by the selected
Stream. Each Task appears in one list.

The rail layout saves each section's preference separately by Workspace ID in
browser storage. Those preferences apply across its Streams. The earlier global
choices had no Workspace identity, so a Workspace without a saved preference
starts expanded. The rail restores both preferences when the selected Workspace
changes. The Task board observes the Stream section to refresh its projection.
It uses the same filters and order as before. Dragging within the combined list
changes the shared board order through the existing move action and preserves
Stream ownership.
