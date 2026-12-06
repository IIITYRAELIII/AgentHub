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
