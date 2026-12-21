# ADR-HUB-730 — Plain-text preview by content

The chat's existing document viewer opens local file links from messages and
live or retained commentary. Markdown file targets can use arbitrary extensions
and extensionless filenames. Absolute and explicitly relative paths retain
their existing resolution, including VS Code links and source coordinates.
Context menus, binary attachment actions and ordinary external navigation keep
their existing owners.

The authorized Workspace document route retains its original formatted formats.
For unknown formats it classifies a bounded snapshot with the same decoder the
viewer uses and serves that snapshot with the existing attachment headers.
An unsupported local target falls back to the file menu. Attached files use
their existing authorized bytes, including the VS Code attachment bridge. An
unsupported attachment falls back to its original open or download action.

The plain-text path is bounded by the existing 2 MiB text viewer budget. The
decoder accepts valid UTF-8, BOM-marked UTF-16 and Windows-1251 with Cyrillic
and text-like whitespace or punctuation. It rejects non-text control characters.
New plain text previews render literal source in the existing viewer, including
line and range highlighting. The formatted viewers and download bytes are unchanged.

The plain-text footer's word-wrap toggle uses the shared Hub preferences owner.
A missing preference keeps horizontal scrolling. Wrapping changes display only:
soft breaks don't enter the source or clipboard, and line links still count
original line endings. The highlight uses rendered rows when wrapping is on.
