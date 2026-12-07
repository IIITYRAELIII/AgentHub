# ADR-HUB-670 — Shared embedded browser

The local Agent Hub Browser view and Codex use one headless Chromium and
one persistent BrowserContext. RuntimeHost's existing runtime Job owns the
process tree on Windows. The Hub opens and closes the context through its
browser-session lifecycle. The Playwright version locked by the official MCP
package installs its Chromium on first use in the Hub data directory. Each
Hub runtime has a separate profile there and leaves earlier browser credentials
and personal browser profiles untouched.

The shared web interface projects a tab list and JPEG frames over existing
authenticated local control. The WebView uses the same assets and existing
transport. URL navigation and input target exact tab IDs. Rendering in the
Hub document receives image bytes, with no executable page content. Background
views stop requesting frames.

The MCP bridge supplies the selected Page from the same BrowserContext to the
official Playwright programmatic API. Agent selection is private to the Stream
and a listing binds indexes to exact tabs. A closed selection fails instead of
redirecting the action to a different Page. Closing by an agent is restricted to
that Stream's working tabs. Named artifacts remain in the Stream's output
directory. The local human can select, control, and close every tab in Hub.

The earlier external Chrome/Edge architecture remains recorded in
ADR-HUB-670-stream-playwright-sessions and the Task history. The embedded
route supersedes the external attachment, token setup and native tab groups.
