# ADR-HUB-768 — GitHub sign-in in the agent Chromium profile

The Server GitHub card uses the existing Hub-authenticated OAuth operation. Its
authorization URL opens in the agent Chromium owner's headed mode. The owner
completes GitHub sign-in and any requested consent in that profile. The GitHub
callback and grant exchange retain their existing owners. GitHub establishes the
website session in the persistent profile used by later agent connections.

The same card checks GitHub's authenticated settings page in the profile to
compare the signed-in login with the selected Git account. When absent or
different, the owner can open the official website in Chromium to sign in or
switch accounts independently of the Git grant. A failed or unrecognized response
means the check is unavailable. The card can refresh after logout, revocation
or account changes.

Sign-in pages and their popups are private to the owner and count as active tabs.
The existing browser owner handles mode contention, shutdown and profile
retirement. The agent tab list and the separate Hub application window retain
their existing access model. Existing OAuth links allow Git connection from a
different browser when the owner cannot reach the Hub machine's visible window.
