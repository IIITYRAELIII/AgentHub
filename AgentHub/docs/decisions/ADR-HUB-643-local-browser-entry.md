# ADR-HUB-643 — Local browser entry and embedded management panel

The independent loopback panel owns the browser entry at
http://127.0.0.1:47831/hub. The Windows installation exposes that entry through
its Agent Hub shortcut. The entry uses the existing runtime observation and
confirms the ready HTTP listener with a challenge tied to the local session
secret. It falls back to the full panel if the instance or its listener is
unavailable. Navigation never submits a runtime action.

The installed browser-entry module identifies the migration from legacy
standalone management. The autonomous Windows installer keeps the legacy
panel through Hub turn drain and retirement. It takes the existing panel
dispatch lock and records the existing panel's native births and parent before
replacing the stable launcher. It publishes the compatible package and panel
pin together, then joins that exact legacy Node and native wrapper before
launching the replacement Hub. Ordinary startup starts the selected independent owner.
Older packages keep the compatible pin on subsequent local launches and
rollback. A panel from an already compatible package needs no handoff.

The local Server tab starts or reuses the same panel owner and grants a
short-lived frame URL scoped to the authenticated page's exact origin. The
standalone document continues to prohibit framing. Framing preserves the
panel's own origin, command checks and durable operation owner.
