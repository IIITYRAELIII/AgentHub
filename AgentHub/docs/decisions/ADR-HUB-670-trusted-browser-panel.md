# ADR-HUB-670 — Browser panel on the Hub domain

A Browser tab opened on the Hub domain sends browser-panel commands through
the same control route as a local tab. The desktop router admits this action
for a trusted-device identity verified by the existing HTTP session owner.
Every request uses that verified identity. A Host header, Telegram session or
request parameter cannot authorize the panel.

The domain and local panels share the existing Chromium session and the same
tab, frame and input commands. Desktop IPC and the local web app and VS Code
keep their existing access. Other desktop-only actions keep their source gate.

The chat rail shows only tabs associated with the selected Stream ID. Expanding
Browser hides Tasks and leaves Streams available. The chat rail retains width
and Stream disclosure preferences independently for the Tasks and Browser
layouts. Browser height remains saved when its panel is collapsed or empty.
The full Browser tab groups the same tab IDs by Workspace and Stream.
Association lets a human-opened tab appear in the selected Stream without
granting an agent ownership or permission to close it. A popup inherits the
association of its opener.
