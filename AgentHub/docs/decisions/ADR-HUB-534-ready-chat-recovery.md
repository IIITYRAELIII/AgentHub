# Prepare chat and command admission before Ready

A restarted Hub needs a settled command ledger, a correct first chat view and
the unread answer queue as soon as it advertises readiness. Journal repair and
usage calculation can take seconds even with those data already available.

The terminal owner restores abandoned projection claims once and locates missing
legacy terminal identities. It walks pending command or projection rows by their
composite key, reconciles command intents and writes exact chat history. The
existing ready-answer index uses the same terminal revision. A current or
verified preceding completion timestamp takes precedence over a lagging journal
date during history repair. Older history rows keep their journal fallback.

After Ready, the existing projection owner verifies journal, usage and index
before ACK. Telegram recovery uses the existing exact delivery intent. Both
operations join runtime teardown and record their own health outcomes. Failed
command reconciliation or chat persistence keeps startup incomplete.
