# Reconcile commands before Ready and repair projections in the background

A restarted Hub must settle outstanding message commands using the durable
terminal revision before accepting new inputs. History repair, journal
projection and usage calculation may wait on other work in their owners.

The terminal owner migrates missing legacy terminals that own a message command
and reads only indexed current command intents before Ready. After Ready, the
existing outbox restores abandoned claims and repairs history, journal and
usage. A verified terminal timestamp takes precedence over a lagging journal
date. An exact readback still precedes each ACK.

The ready-answer queue includes committed current revisions while their outbox
entries await projection. First opening uses the selected Thread and exact turn
to read a committed answer when the journal or saved history lags. Opening alone
preserves the read cursor. A newer terminal revision can withdraw a saved answer,
including when the correction has no body. The read model checks the current revision
and the cursor writer checks it again in its own transaction. No history-wide write
is required for Ready.

Telegram recovery uses the existing delivery identity. Both background stages
record separate health outcomes and join runtime teardown.
