# Compact addresses for new Codex citations

The Codex transport receives ready-to-copy reference markers for each item in a
desktop annotation envelope. A UUID command is represented in the marker as
unpadded base64url prefixed with `~`. Decoding yields the complete original UUID
before the existing exact command and Thread checks. There is no alias table or
lookup by similarity, message order, or the local index alone. Legacy plain
batch addresses remain readable.

The formatted provider input is derived from the accepted command identity and
structured annotation count. The desktop receipt fingerprint still uses the
original client payload, so retrying the same intake does not change receipt
identity. The ledger, history projection, and browser still carry the original
command ID. This is a forward-only transport change. Previously saved answers
and their exact targets stay as recorded.

Contracts: MSG-001, UI-001.
