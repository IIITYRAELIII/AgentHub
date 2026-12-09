# ADR-HUB-714 — Agent Hub Windows app window

The installed RuntimeHost adds an Agent Hub Window shortcut alongside the
existing browser shortcut. The shortcut asks the running Hub over the existing
authenticated Desktop IPC. The running Hub owns the Chromium context and its
process stays in the RuntimeHost Job. An unavailable or older running release
uses the original browser entry and its independent emergency panel fallback.
The existing shortcut and the panel's separately pinned runtime are unchanged.

Playwright starts the app without browser chrome over its private pipe. The
ordinary browser and the app share the pinned browser binary, with independent
persistent profiles and lifetimes. The app verifies the local listener's
existing readiness proof before establishing the existing local Web session
directly in Chromium's cookie jar. No bootstrap secret goes into the launch
arguments, page URL or browser MCP results. Local and domain Web entry points
keep their existing authentication.

RuntimeHost brands the app's native window in its owned Chromium process
with the installed Hub icon, display name and taskbar identity. The window
either stays with the user's current page or is released on native close or
runtime shutdown. Each authenticated managed Stream can select `surface: hub`
on the existing browser tools to operate on that exact page. The Stream cannot
open or close the app window using tab or disconnect tools. Omitting the
surface still uses the ordinary browser.

The new shortcut is additive. No profile or persisted schema migrates; an
existing installation gets the new shortcut when a supporting release starts.
The fallback when a selected historical release lacks the app command remains
supported as long as selecting those releases is supported.
