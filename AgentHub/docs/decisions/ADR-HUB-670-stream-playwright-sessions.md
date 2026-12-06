# ADR-HUB-670. Official Playwright client per Codex Stream

## Decision

Agent Hub ships the pinned official Playwright MCP package. Browser automation
uses its unmodified CLI over private stdio. The official, separately installed
Playwright Extension owns browser approval and native tab grouping. The SDK
and package lock pin the transport and runtime dependencies. Package updates
use the ordinary npm dependency path and extension updates use the browser.

The authenticated Stream, independent of its current Thread or turn, owns one
MCP client. A Stream can reconnect through the extension and select its
existing free group. The Hub itself does not inspect browser credentials,
install the extension, approve the connection or manipulate native groups.
Only tab-scoped browser tools are forwarded. Separate installed Edge or Chrome
uses an isolated profile with no native grouping. The Hub closes its dedicated
clients when its MCP listener shuts down. User-owned browser processes remain
owned by their browser. The Stream owns both the MCP working directory and
the generated artifact directory, including explicitly named captures.

Windows auto selection reads the HTTPS UserChoice, with HTTP as a fallback if
HTTPS has no recorded choice. It prefers that browser even when closed. After
considering an open supported browser, the final auto choice is separate Edge.
Windows window detection handles either browser independently. When the runtime
omits the Program Files variables, the browser subprocess receives those roots
from Windows known folders so that official Playwright can find installed channels.
For a confirmed missing extension, Hub requests the official store tab and
returns its URL even if navigation could not be started. The user installs
it and later approves a regular Playwright connection in the same browser.

## Evidence

Verify consent, native per-Stream grouping, tab reuse across turns and
reconnect, untouched user tabs and isolated fallback. Verify the same CLI is
present in production dependencies and can be resolved from the packaged Node
runtime. The separate session is a supported route for an unavailable
extension, with no planned removal.

## Optional persistent profile approval

The user can configure one named Chrome profile in the local Windows runtime.
The profile name and token are encrypted with the same current-user DPAPI
primitive Hub uses for local account credentials. Hub passes the token in the
official MCP child's environment on the Chrome extension route only.
Hub opens the official extension's Manage clients page in a separate tab.
After the user copies the token and confirms, the same Stream can request
a local clipboard import of the exact official Copy format. Hub reuses the
official connection to verify the copied token against the named profile
before replacing the encrypted setting. Verification failure preserves the
previous saved pair. The token is never returned to the agent. Hub keeps the
encrypted setting across restarts until the user revokes or replaces it.
Revocation removes the setting and
disconnects Hub clients using it. Rotation in the extension separately
invalidates the old token for other clients.

With Playwright MCP 0.0.86 and Extension 0.6.0 a new client starts in a new tab,
and reconnecting via the ordinary dialog remains the way to reclaim a group.
A valid token does not allow access to the profile's other open tabs.
The unmodified official client sends the token in its local Chrome launch URL.
Chrome removes the query token on the extension page before attaching. Host
process-command-line auditing is controlled by the operating system.
