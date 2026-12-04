# ADR-HUB-643 — Two groups on the local control panel

The standalone page and the Server tab embed show the same Hub management
and branch launch groups. Each group presents its operation progress, errors
and the status check for an unsettled original. The groups stack at narrow
widths.

Progress and reconciliation follow the operation's original action. Command
failures reported after HTTP acceptance carry their own request ID and action,
including the original action for reconciliation. When a newer operation is
current, the addressed receipt supplies the action for the refusal. Reading
it does not authorize reconciliation of the older original.

This supersedes the browser lock inventory in ADR-HUB-599. The existing
authenticated lock API, exact owner checks and receipt readback remain
available to local maintenance clients. The browser page no longer loads
the lock inventory or renders its controls.
The two columns stretch to the height of the taller group. A signed embedded
panel reports its body height to the authorized parent when its content
resizes. The parent accepts a height only from its panel iframe and exact
loopback origin. Standalone and narrow layouts keep native page scrolling.
