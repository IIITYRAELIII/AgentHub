# ADR-HUB-670 — Agent-only Chromium

An authenticated Codex Stream connects through the Hub MCP tool. Agent Hub
owns one Chromium and one profile in its data directory. Connect defaults to
headless on a new start and joins the current mode when unspecified. An explicit
headed connection keeps a visible tab for the requesting Stream. It requires the
Windows RuntimeHost to be on the active interactive desktop. A request to change
mode while tabs or commands are active returns busy. A later connection waits
until the previous Chromium process releases the profile. Closing a visible
window returns the shared browser to idle. Profile data persists across mode
changes. Existing
Stream tab ownership, stable selections and per-Stream artifact directories
remain in effect. Tabs inherit ownership from a verifiable opener. If
Chromium reports a popup after its opener closed, a page without a verified
owner is discarded. An explicit open assigns ownership to the exact Page
returned by Playwright. Confirmed ownership and the Stream's close operations
are independent of pending opens and orphan disposal. The lifecycle counts
admitted commands and confirmed working tabs.
After 15 seconds with neither, it closes the context and disposes its official
MCP clients. The interval gives a caller time to await readiness and open a tab.
A request can start again after close finishes. Shutdown cancels startup and
closes the context even while tabs remain.

The Browser view and Desktop command are retired for all user surfaces. The
previous implementation is recorded in ADR-HUB-670-embedded-browser and
ADR-HUB-670-trusted-browser-panel. The previous panel script and CSS are in
`docs/prototypes/hub-browser-panel`. Its markup, wiring and original tests remain
in Git history. Earlier persisted navigation falls back to the existing Tasks
view. The active Tasks and Streams layout continues using its own settings.
