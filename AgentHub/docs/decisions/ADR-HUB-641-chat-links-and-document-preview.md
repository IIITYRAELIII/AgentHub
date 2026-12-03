# ADR-HUB-641 — Chat links and document previews

## Decision

Markdown links to a Hub turn open through the Journal's addressed navigation.
An optional message suffix carries role and item ID. The client matches the
returned source and reuses the exact search projection before applying focus.
Workspace search writes the full addressed URL so a copied address can restore
the same item. Ordinary external links and browser modifier clicks keep their
usual navigation.

Document previews share the attachment viewer and its generation, deadline,
cleanup, and return focus. They read attachment bytes through the current
resource authority or the explicitly requested Workspace document route.
The Workspace endpoint uses the same authenticated session modes as image
preview and serves only supported file extensions as sandboxed attachments.
Original download and editor opening remain separate explicit actions.
The VS Code panel resolves stored attachments by ID over the existing extension
bridge and reads the returned webview resource. Its connection policy grants
that resource path only within the existing attachment directory, including
when the Web App is disabled.

Markdown uses the existing chat renderer. Plain text stays text. HTML preview
reconstructs semantic headings, paragraphs, lists, and tables as local
nodes. The source scripts, forms, styles, and remote resources stay inert. DOCX preview
decodes only bounded Word body XML and renders its textual structure, including
headings, basic emphasis and tables. Native browser PDF support consumes a
validated PDF Blob. The client revokes the Blob URL when the viewer closes or
moves to another resource. When a format or file cannot be rendered, the
viewer shows the error and keeps access to the original.
