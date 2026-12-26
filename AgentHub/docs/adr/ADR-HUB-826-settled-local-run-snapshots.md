# ADR-HUB-826 — Omit settled previous-process runs from runtime snapshots

The runtime snapshot preserves previous-process records for exact recovery and
late provider messages. A general state save serializes those records again even
when durable evidence already establishes their completed outcome and delivery.

At restoration, the terminal reader uses bounded read-only Worker pages to
confirm the original lifecycle disposition, completed command, current completed
terminal and delivered outbox revision. The command can supply a missing old
turn ID only when its original run, provider, Thread and Stream agree and the
current terminal repeats that run ID. On a projection acknowledgement the run
lifecycle owner uses the same proof and checks the registered run again before
removing it. Live and unresolved records stay in the registry.

The existing runtime save persists the smaller projection. The original
lifecycle disposition, command, terminal, delivery and history retain their
owners. A read failure leaves the affected records eligible for normal recovery.
