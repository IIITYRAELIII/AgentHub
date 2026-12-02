# ADR-HUB-616 — Stream settings and GitHub feedback

Stream preferences move to the common Settings panel. Their existing storage
keys, selection merges and right-panel layout owner remain in use. The fixed
tab geometry continues to apply to wide desktop layouts. The wider and narrower
Settings surfaces share the same controls.

Feedback creates a GitHub Issue in IIITYRAELIII/AgentHub by a single authenticated
REST request through the existing GitHub account service. The form shows the
account, requires an explicit publish action and sends only the title and
description to GitHub. The handler validates the selected account again at
submission. It never uses ambient Git or gh credentials. The existing durable
control receipt binds repeat delivery to a timestamped report ID, authenticated
Hub owner, GitHub account and confirmed content. The local browser and local
VS Code webview share the local owner. Remote authentication domains and
identities stay separate. Transport request IDs and response limits are outside
the report identity.

Feedback reserves up to 256 receipts in the same journal, outside the ordinary
command budget. Transport acknowledgements leave feedback receipts available
for an exact repeat within 24 hours of report creation. Terminal feedback
receipts retire on subsequent publication admission after the window, including
clock skew, and stale report IDs cannot start another publication. An expired
interrupted publication releases its slot only when its saved process owner
has exited. A live or unverified owner keeps its receipt. GitHub has no idempotency key on
this endpoint. An interrupted or unconfirmed publication directs the user to
Issues before submitting again. Existing private reports and their Dashboard
capture remain readable and keep their existing owner.

The create-issue REST API accepts Markdown text. The feedback link opens the
created issue for optional GitHub-native screenshot attachment. The Hub's
existing gh version has no attachment flag. GitHub's newer CLI attachment
path also needs push access, while public issue reporting only needs repository
read access. Old attachment submissions receive an explicit message instead of
publishing only part of the confirmed content.

[Create an issue](https://docs.github.com/en/rest/issues/issues#create-an-issue)
and [GitHub attachments](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files)
document the two surfaces.
