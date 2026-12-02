# ADR-HUB-604 — Trusted-device image preview on the Hub domain

## Context

Ordinary image links in retained chat already open a viewer. The browser
stopped server-file previews on the Hub domain at a local-surface check even
when the server had validated the user's trusted-device session.

## Decision

Use the existing same-origin image request for the browser viewer. The browser
sends the HttpOnly device cookie automatically. The existing HTTP authorization
and file resolver check the session and read the original image on each
request. The trusted-device grant applies to image preview only. VS Code
retains its authenticated direct transport. External web images stay on
their own origin.

Preview retains image MIME validation, attachment disposition, no-store and
the SVG sandbox on navigation. Same-origin resource policy prevents
cross-origin embedding. Ordinary downloads, transfer tickets, copy, reveal and
public sharing retain their existing owners and permissions.

## Evidence

The browser regression uses an isolated HTTPS domain, real device pairing and
a retained message with a synthetic file link. It checks rendered PNG and SVG,
sandbox headers and refusal after revocation or loss of the device cookie.
