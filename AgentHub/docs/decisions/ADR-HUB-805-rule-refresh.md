# Refresh unmodified rules when the catalog opens

For SYS-002 this supersedes the missing-only provisioning decisions in
ADR-HUB-805-rule-links and ADR-HUB-805-spec-driven-development, including the
one-time role rename. In the existing catalog transaction, a missing flag
defaults to false even for previously edited installations. The first upgrade
therefore replaces legacy customizations of predefined rules. User-authored
rules, rule IDs and connections remain intact.

A changed packaged name, text or scope advances the unmodified rule by one
revision. Saving a manual change protects the whole rule. Only explicit restore
clears protection, even if a manual edit already matches the packaged value.
Changing protection also advances the revision. Reopening an unchanged catalog
and saving an unchanged form preserve revisions.
