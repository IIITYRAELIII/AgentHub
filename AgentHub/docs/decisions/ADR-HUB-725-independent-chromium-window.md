# ADR-HUB-725 — Independent Agent Hub Chromium window

Supersedes the window routing and lifetime in ADR-HUB-714. Its shortcut
publication and rollback rules still apply.

The installed shortcut uses the existing per-installation native Chromium
Job and readiness event. The window worker runs outside the current Hub
runtime Job. It owns the persistent app profile and the one Page for as
long as the user keeps the window open. The ordinary agent browser keeps
its own profile, Job and lifecycle.

A separate local challenge proof binds startup to the listener instance
and lets the same Page display the existing startup shell. The worker
opens a startup-only view of the stages and keeps agent calls closed.
After DOMContentLoaded and a Ready proof from the same listener, it replaces
the startup cookie with a local session and leaves the document in place for
the existing startup screen to clear. If the entry obtains a working session
directly, the same browser load boundary applies before admitting agent calls.
The worker confirms Ready using the existing local challenge proof. A
lightweight authenticated readiness probe identifies the listener so even
a fast in-place restart renews the session and reloads the same route.
After five consecutive unsuccessful Ready probes the worker loads the
independent management panel in the same Page. Once the startup screen is
displayed and Web is enabled, its fallback also requires absence of the
runtime's existing OS instance channel. An explicit Web disable allows
fallback at the same five-observation threshold. Channel presence or an
inconclusive check retains the confirmed startup document through a stalled
event loop. A successful HTTP probe resets the count. The first open selects
the panel immediately if Hub is unavailable.
While the chat stays visible with readiness unconfirmed, the worker refuses
new MCP actions and reports a failed shortcut refresh. If the same listener
proves readiness again, its confirmed session continues in the same Page.
An open window pins the exact installed release of its owner
until that window closes. The application restart and installer can retire
and replace the Hub process independently of this Job.

The installed app shortcut focuses the existing Windows window and checks
its local session on repeated use. The window confirms a successful first
open after it loads and applies the installed branding. An open failure is
returned by the shortcut. The separate ordinary browser shortcut keeps its
existing routing. If refreshing an existing session fails, the worker
continues to probe the listener and reconciles the saved route and MCP
availability without another shortcut invocation.

The signed local window endpoint receives browser operations only from the
normal authenticated Hub MCP route. Each call retains the existing caller
Stream for client and output ownership. While changing surfaces the worker
drains admitted calls before navigating. The independent panel stays
available as its own local service without a window or a running Hub.

The first upgrade cannot transfer a private Chromium pipe. An open chat
window owned by the pre-change Hub exits with that Hub. An open legacy
management window survives in its own Job. On the first explicit shortcut
invocation after the upgrade, RuntimeHost confirms the existing legacy
window belongs to that installation, closes it through its original owner
and waits for the owner mutex before starting the new window. A closed
legacy window needs no handoff. This path applies only while a pre-change
management worker is running. Later restarts and upgrades preserve the
independent owner and window.
