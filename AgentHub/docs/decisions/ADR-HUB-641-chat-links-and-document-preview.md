# ADR-HUB-641 — Chat links and document previews

## Decision

Markdown links to a Hub turn open through the Journal's addressed navigation.
An optional message suffix carries role and item ID. The client matches the
returned source and reuses the exact search projection before applying focus.
Workspace search writes the full addressed URL so a copied address can restore
the same item. Ordinary external links and browser modifier clicks keep their
usual navigation.

When the addressed Thread is in the current snapshot, the initial browser
response carries the exact focus and one bounded local history page. The
ordered selection still commits before the response. The remaining context
and snapshot refresh follow the first frame and remain bound to that
navigation. Other callers can still request the complete open response.

Document previews share the attachment viewer and its generation, deadline,
cleanup, and return focus. They read attachment bytes through the current
resource authority or the explicitly requested Workspace document route.
The Workspace endpoint uses the same authenticated session modes as image
preview and serves only supported file extensions as sandboxed attachments.
Original download and editor opening remain separate explicit actions.
The local browser can read a stored attachment through its authenticated
attachment route directly. Remote attachment publication and the VS Code
bridge keep their separate authorities.
The VS Code panel reads stored documents by attachment ID over the existing
chunked extension bridge, including when the Web App is disabled. The host
reads only regular files in its attachment directory under the viewer's byte
limit, and the Webview keeps its existing connection policy.

Markdown uses the existing chat renderer. Plain text stays text. HTML preview
reconstructs semantic headings, paragraphs, lists, and tables as local
nodes. The source scripts, forms, styles, and remote resources stay inert. DOCX preview
decodes only bounded Word body XML and renders its textual structure, including
headings, basic emphasis and tables. Native browser PDF support consumes a
validated PDF Blob. The client revokes the Blob URL when the viewer closes or
moves to another resource. When a format or file cannot be rendered, the
viewer shows the error and keeps access to the original.

Text previews include `.js` and `.mjs`. Local links, including
`vscode://file/` links, carry a line as `:line`, an editor position as
`:line:column`, or an inclusive range as `:line-endLine`. The viewer reads
the original bytes through the same authenticated route and highlights the
source lines, including for Markdown and HTML. Links without coordinates
retain their format-specific display.
