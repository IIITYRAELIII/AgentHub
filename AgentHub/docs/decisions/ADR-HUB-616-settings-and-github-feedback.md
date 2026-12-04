# ADR-HUB-616 — Stream settings and GitHub feedback

Stream preferences move to the common Settings panel. Their existing storage
keys, selection merges and right-panel layout owner remain in use. The fixed
tab geometry continues to apply to wide desktop layouts. The wider and narrower
Settings surfaces share the same controls.

Direct publication from Hub creates a GitHub Issue in IIITYRAELIII/AgentHub by
a single authenticated REST request through the existing GitHub account
service. The form shows the account, requires an explicit publish action and
sends the title, description and temporary links for the selected files. The
handler validates the selected account again at submission and after file
staging before sending the GitHub request. It never uses ambient Git or gh credentials. The existing durable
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

The existing attachment uploader stages files chosen or pasted into the Hub
form. The Hub stages files in its existing attachment owner, then checks
`viewerCanCreateIssues` in GitHub with the selected credential before sending
the files to the anonymous storage.to API. It verifies seven-day expiry on
confirmation and sends only the share links to GitHub. storage.to owns
download access and deletion on its storage schedule after expiry. This
needs no Agent Hub Worker deployment or storage subscription. Owner tokens
stay in the in-flight attempt for best-effort deletion after a known failure.
The Hub rechecks GitHub issue access and the selected connection before
creating the issue. An unconfirmed result keeps the links and original receipt
and directs the reporter to Issues. A later staging failure keeps that receipt
and warning. The status stays visible in Settings after refusal or success.

[Create an issue](https://docs.github.com/en/rest/issues/issues#create-an-issue)
documents the GitHub REST surface.
[storage.to REST API](https://storage.to/docs/api) describes anonymous uploads
and expiry.
