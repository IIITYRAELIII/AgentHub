# ADR-HUB-643 — Two groups on the local control panel

The standalone page and the Server tab embed show the same Hub management
and branch launch groups. Each group presents its operation progress, errors
and the status check for an unsettled original. The groups stack at narrow
widths.

This supersedes the browser lock inventory in ADR-HUB-599. The existing
authenticated lock API, exact owner checks and receipt readback remain
available to local maintenance clients. The browser page no longer loads
the lock inventory or renders its controls.
