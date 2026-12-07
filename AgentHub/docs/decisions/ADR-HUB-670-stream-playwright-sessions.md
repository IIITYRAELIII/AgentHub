# ADR-HUB-670. Official Playwright client per browser profile

## Decision

Agent Hub ships the pinned official Playwright MCP package. Browser automation
uses its unmodified CLI over private stdio. The official, separately installed
Playwright Extension owns browser approval and native tab grouping. The SDK
and package lock pin the transport and runtime dependencies. Package updates
use the ordinary npm dependency path and extension updates use the browser.

Streams share one MCP client for each selected browser profile. They keep
separate active tab selections and custody of the pages they open. Hub invokes
a fixed internal Playwright program to open and close exact Page objects. The
agent only receives the tab tool allowlist. Only the extension handles
browser approval and native group membership. After transport loss the user
can reclaim the existing free group through Allow. Recovered tabs whose
custody cannot be re-established are preserved.

Separate installed Edge or Chrome uses a Stream-owned isolated profile
without native grouping. Hub closes its dedicated clients on shutdown.
Shared clients use an output subdirectory for each Stream's captures.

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

Verify consent, native per-profile grouping, tab reuse across turns and
reconnect, untouched user tabs and isolated fallback. Verify the same CLI is
present in production dependencies and can be resolved from the packaged Node
runtime. The separate session is a supported route for an unavailable
extension, with no planned removal.

## Optional persistent profile approval

The user can configure one named Chrome profile in the local Windows runtime.
The profile name and token are encrypted with the same current-user DPAPI
primitive Hub uses for local account credentials. Hub passes the token in the
official MCP child's environment on the Chrome extension route only.
Hub opens the official extension's Manage clients page in a separate tab in
the Chrome profile chosen for installation, with an explicit profile override.
After the user copies the token and confirms, the same Stream can request
a local clipboard import of the exact official Copy format. Hub reuses the
official connection to verify the copied token against the named profile
before replacing the encrypted setting. Verification failure preserves the
previous saved pair. The token is never returned to the agent. Hub keeps the
encrypted setting across restarts until the user revokes or replaces it.
Revocation removes the setting and
disconnects Hub clients using it. Rotation in the extension separately
invalidates the old token for other clients.

With Playwright MCP 0.0.86 and Extension 0.6.0 a token starts in a fresh tab.
Hub records a local group attempt before creating the connection. When any
previous attempt may have left a group behind, the next connection uses Allow.
A confirmed close of the last group tab clears the marker before another
client can connect. A transport loss leaves the marker in place.
A token import in this state verifies the token in an ungrouped connection.
A valid token does not allow access to the profile's other open tabs.
The unmodified official client sends the token in its local Chrome launch URL.
Chrome removes the query token on the extension page before attaching. Host
process-command-line auditing is controlled by the operating system.

## Existing tabs in the selected Chrome profile

The Windows opt-in uses Chrome's approval-mode Remote Debugging listener.
Hub locates the port under Chrome's standard user data directory and connects
only over loopback. Profile identity comes from a temporary tab created and
closed through the already approved Extension group. A profile tab selection
binds its native target ID, with each operation rechecking the context. The
group queue serializes marker creation and cleanup. CDP proof reads run
independently, and the marker stays outside the agent tab lists.
An in-process official Playwright MCP server receives a single selected Page
through Playwright's custom CDP transport API. Hub handles tab enumeration
and selection, and delegates page operations to the same official MCP
package. Agent tab creation and cleanup remain with the Extension group.
The profile connection has its own lifecycle and requires Chrome approval
again after it ends. An existing group remains available during that flow.
