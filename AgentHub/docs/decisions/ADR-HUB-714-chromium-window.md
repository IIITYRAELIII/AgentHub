# ADR-HUB-714 — Agent Hub Windows app window

The installed RuntimeHost adds an Agent Hub Window shortcut alongside the
existing browser shortcut and once on the current Windows Desktop. The entry
targets the installed local Hub; there is no URL setting or trusted-device
pairing. The shortcut asks the running Hub over the existing
authenticated Desktop IPC. The running Hub owns the Chromium context and its
process stays in the RuntimeHost Job. If the local Hub is unavailable, the same
shortcut opens the independent emergency panel in a branded Chromium app
window. The launcher owns that window separately, reuses the installed
Chromium without publishing a debug endpoint, and does not stop the panel
server when the window closes. On a later explicit shortcut click after Hub
becomes Ready, it opens the managed window and retires the fallback window.
The panel worker has a separate manifest entry from the original app client.
A compatible worker confirms the loaded and branded window to the exact
shortcut invocation. If the entry is absent or the worker exits before
confirmation, the launcher can still use the original browser entry.
The ordinary browser shortcut and independent panel process are unchanged.

Playwright starts the app without browser chrome over its private pipe. The
ordinary browser and the app share the pinned browser binary, with independent
persistent profiles and lifetimes. The app verifies the local listener's
existing readiness proof before establishing the existing local Web session
directly in Chromium's cookie jar. No bootstrap secret goes into the launch
arguments, page URL or browser MCP results. Local and domain Web entry points
keep their existing authentication.
Reopening a valid session focuses its local Hub page without reloading it.
If the window has navigated to another origin, the shortcut returns it to the
fixed local Hub entry.
Reopening a rejected session repeats the authenticated local bootstrap before
reloading the existing Hub page, preserving its route.

RuntimeHost brands the app's native window in its owned Chromium process
with the installed Hub icon, display name and taskbar identity. The window
icon uses the existing Hub artwork at all Windows sizes; small layers trim
transparent space around the mark.
The window either stays with the user's current page or is released on native close or
runtime shutdown. Each authenticated managed Stream can select `surface: hub`
on the existing browser tools to operate on that exact page. The Stream cannot
open or close the app window using tab or disconnect tools. Omitting the
surface still uses the ordinary browser.

Setup adds the shortcuts on installation or on startup of a supporting
release. The Desktop proof names the exact staged shortcut while publication
is in progress. RuntimeHost resumes that move after an interruption or seals
its already published result. A missing staged file is never regenerated from
the proof. Creating the Desktop shortcut records a one-time automatic open in
that same proof. On Ready, the
Hub claims the unchanged Desktop shortcut via RuntimeHost and opens the window.
An installation in an already Ready instance can signal the same claim over
Desktop IPC. Startup and installation do not wait for Chromium to start, and
the persisted claim prevents reopening on restart. The stable-file
transaction uses that ownership proof to remove only unchanged app shortcuts
when restoring a pre-app Host. Failed restore returns the displaced shortcut
only to a free slot and otherwise keeps it alongside the user's replacement.
The stable-file transaction verifies the displaced content and preserves a
replacement found at move time. It can retire the exact unpublished staging
file described by the Desktop proof, before retiring the proof itself.
An unavailable Windows Desktop does not block the old Host restoration. A historical
release selected while a supporting Host is still installed uses the existing
local browser entry. No profile or persisted schema migrates.
