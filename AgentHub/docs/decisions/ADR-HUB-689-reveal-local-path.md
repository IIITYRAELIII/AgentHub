# ADR-HUB-689 Open or select an existing local path

The local Reveal action opens a directory in Explorer or selects an existing
file. It formerly reused the Web transfer resolver, which rejected directories,
empty files and files over the transfer limit. VS Code also rejected directories
at link lookup before it could request an operating-system action.

The Web route retains its original authorization and canonical path resolution.
The Windows adapter checks the path type and hands the exact target to Explorer.
VS Code resolves local directories for Reveal and opens them through its
external opener. File Reveal still uses the existing VS Code command.
Resolved paths cross the webview bridge as literal localPath values. Older
webviews put the same literal path in href. A file URI in href is converted
to a path once, so a literal percent escape in a filename keeps its identity.

Copy, download and transfer tickets retain their owners, authority and bounds.
The Reveal response confirms dispatch to the operating system.
