# ADR-HUB-725 — Independent Agent Hub Chromium window

Supersedes the window routing and lifetime in ADR-HUB-714. Its shortcut
publication and rollback rules still apply.

The installed shortcut uses the existing per-installation native Chromium
Job and readiness event. The window worker runs outside the current Hub
runtime Job. It owns the persistent app profile and the one Page for as
long as the user keeps the window open. The ordinary agent browser keeps
its own profile, Job and lifecycle.

The worker confirms Ready using the existing local challenge proof. A
lightweight authenticated readiness probe identifies the listener so even
a fast in-place restart renews the session and reloads the same route.
During loss of Ready the worker loads the independent management panel in
the same Page. An open window pins the exact installed release of its owner
until that window closes. The application restart and installer can retire
and replace the Hub process independently of this Job.

The installed app shortcut focuses the existing Windows window and checks
its local session on repeated use. The window confirms a successful first
open after it loads and applies the installed branding. An open failure is
returned by the shortcut. The separate ordinary browser shortcut keeps its
existing routing.

The signed local window endpoint receives browser operations only from the
normal authenticated Hub MCP route. Each call retains the existing caller
Stream for client and output ownership. While changing surfaces the worker
drains admitted calls before navigating. The independent panel stays
available as its own local service without a window or a running Hub.

An already-running app window from the pre-change release belongs to that
old Hub process. The first upgrade cannot transfer its private Chromium
pipe. The shortcut opens the independent owner after that upgrade. Later
restarts and upgrades preserve that owner and window.
