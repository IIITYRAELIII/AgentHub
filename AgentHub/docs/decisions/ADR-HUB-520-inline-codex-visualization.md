# ADR-HUB-520 — Inline Codex visualizations

Status: Accepted
Contract: UI-001

The chat renders a standalone Codex visualize reference as an addressed
visualization at its position in the final answer. Ordinary Markdown, fenced
code and ordinary HTML attachments keep their existing render and download
semantics. The retained answer remains the original text.

The existing task-history control always resolves the source Thread from the
Stream catalog, then reads the exact terminal item and matching marker digest
from the Codex rollout in a dedicated lane of the rollout worker. General
history and accounting reads use their own lane. The addressed reader verifies
the session header and may seek backwards to locate a candidate turn start.
The first lookup checks the full preceding range for records of the requested
turn. An earlier occurrence goes through the ordered reader. A completed
lookup remembers the verified start and terminal offsets for the same unchanged
rollout. Reopen checks just that range and the session header. A changed rollout
during lookup cannot authorize an artifact. Saved final aliases are resolved
against the first authoritative terminal of the turn. The browser supplies no
file path. The rollout and available artifact remain the sources on reopen.

New files may live in the Hub-owned attachments directory under
`visualizations/<Codex Thread ID>/<title>.html`. A direct child of the old
attachments directory is readable only with native successful creation in the
same turn and a modification time inside that turn. Canonical containment,
file identity, single-link and size checks apply to both. The legacy path is
read-only compatibility for older turns and only useful while those direct
files are present.
The normal Codex launch prepares that exact directory and announces it in its
current application context. Workspace-write grants the project and that one
output directory. The shared parent and other Thread directories are outside
the added grant.

The chat loads a fixed sandboxed frame from its packaged assets. That shell
admits only the parent-provided data document in a separate opaque-origin frame.
VS Code uses the existing loopback server for the frame document and permits
only its configured frame URL. The packaged VS Code resource transport still
serves the main panel's scripts and styles. Only direct loopback requests to
the frame allow the native VS Code ancestor schemes.
With an IPv6-only Hub, the extension serves just the packaged frame shell
from an ephemeral IPv4 loopback address for the panel lifetime. Protected
control uses the existing native bridge in that configuration. Its forwarded
events use the exact native WebView origin. The opaque artifact origin is
excluded from the bridge.
The fragment's policy restricts network, frame, form, and object access, and
permits the skill's static resources and interactive script. The optional mode
and title are presentation hints only.
Artifacts that reference Lucide receive the skill's pinned ISC-licensed build
from its allowed static CDN, with Subresource Integrity checked in the sandbox.
The Hub accepts only a bounded resize from the exact frame and discards bridge
messages originating in descendant frames. No persistence or follow-up API is
exposed to artifact code. An absent, out-of-budget or invalid source has the same
unavailable card. These reads never run as part of snapshot assembly.
