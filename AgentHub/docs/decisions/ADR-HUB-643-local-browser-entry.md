# ADR-HUB-643 — Local browser entry and embedded management panel

The independent loopback panel owns the browser entry at
http://127.0.0.1:47831/hub. The Windows installation exposes that entry through
its Agent Hub shortcut. The entry uses the existing runtime observation and
confirms the ready HTTP listener with a challenge tied to the local session
secret. It falls back to the full panel if the instance or its listener is
unavailable. Navigation never submits a runtime action.

A panel process preserved from an older package continues serving its existing
standalone entry until that owner exits. During that interval the shortcut and
the embedded section can still reach the standalone panel.

The local Server tab starts or reuses the same panel owner and grants a
short-lived frame URL scoped to the authenticated page's exact origin. The
standalone document continues to prohibit framing. Framing preserves the
panel's own origin, command checks and durable operation owner.
