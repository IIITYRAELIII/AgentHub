# Manual restart and selected-package authority

The Desktop active-turn policy below is superseded by ADR-HUB-684. The
launch and settlement authority in this decision still applies.

The explicit Desktop action enters the existing restart controller without
waiting for provider turns to finish. Telegram and package requests retain
their configured waiting policy. The Desktop action still checks pending
intake and maintenance before it closes admission, joins durable writes, and
hands off to the existing native owner.

The suspended Windows child uses the requesting Host's primary token and the
verified desktop shell as its process parent. Parent and Job proof and the
full effective token comparison precede execution. The native launcher may
report a refusal before Resume only after proving that it created no child or
joined the suspended child. The caller requires the original operation and
joins the launcher before treating that refusal as definitive. An absent
receipt, unknown cleanup or lost reply retains the original UNKNOWN.

Normal boot and restart completion are independent. An explicit native launch
supplies the exact operation and release. A cold start may preserve an
interrupted record and reach Ready without settling it. A matching launch still
settles its durable original before Ready and deferred dispatch.

The selected package's exact archive, source, release ID and manifest provide
installation identity. Compare no public version or build number to decide
whether an explicitly selected package can replace another. Keep hash,
stopped-writer, runtime custody and immutable release ID checks before the
corresponding effects. The installer verifies the selection before retirement.
For Desktop package handoff, the verified recipient supplies ZIP extraction.
The installed continuation calls its own stopped installation owner and joins
it before launching. The original binding pins both manifests, and installation
checks the exact old installation again under the existing write boundaries.

The server snapshot displays the running package version and build separately.
It reads the branch only from the build's manifest-declared
`assets/local-window/launch-source.json`, with SHA-256, byte count and source
commit verification. Earlier packages without this evidence report a null
branch. Display does not alter version numbers.
