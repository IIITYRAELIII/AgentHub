# ADR-HUB-696 — Windows text across process boundaries

Status: accepted.

## Context

Windows Python in isolated mode can encode a redirected stream using the
system ANSI code page. A Node consumer expecting UTF-8 persisted a different
Pillow executable path. The HTTP preview route subsequently reported a missing
attachment for a failed interpreter launch.

## Decision

- Both variant probes, Pillow and venv, write escaped JSON as explicit ASCII
  bytes, a subset of UTF-8. The runtime dependency owner checks the executable
  before publication. Python image and voice workers use explicit UTF-8 for
  redirected text. Paths stay in structured argv, and image and audio bytes stay
  in files.
- The dependency owner uses the existing versioned receipt and lease to repair
  an unusable historical receipt on the first uncached preview. It reuses a
  compatible managed environment before provisioning a new one. The installed
  release still verifies required dependencies before publishing its pointer.
  Healthy receipts and historical packages without a receipt retain their old
  paths. The repair remains applicable while updates from affected releases
  are supported.
- The preview route reports a failed generator as a retryable failure if the
  original still exists. It checks the original on the failure path and keeps
  its download and open action available. A missing original still returns 404.
- Windows PowerShell process probes declare UTF-8 at the writer. Pipe frames
  with Unicode paths are decoded across byte boundaries. File Bridge scripts
  carry a UTF-8 BOM so Windows PowerShell 5.1 recognizes their source text.
  The installer travels in the packaged assets and uses the existing
  authenticated download endpoint.
  Process-local configuration leaves the user's code page unchanged.
