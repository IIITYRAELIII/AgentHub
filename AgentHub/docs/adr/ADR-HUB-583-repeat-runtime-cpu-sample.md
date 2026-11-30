# ADR-HUB-583 — Sample repeated runtime overruns

The running Hub can encounter a severe event-loop overrun long after its first
CPU sample, when the startup sample supplies no code stacks for that incident.

The existing in-process sampler permits a new sample on a fresh health tick at
least two seconds late, with a sixty-second monotonic cooldown after the prior
sample settles. It discards ticks observed during cooldown or an active sample.
Freshness uses the monotonic interval tick; wall time remains for trace correlation.
The original threshold for the first sample and the sanitized output remain
in place. Shutdown stops admission and joins any active sample.

Each sample has its own span identity under the existing runtime command ID.
Correlate the sample window by instance and time with the original HTTP and
Test trace IDs. The sample begins after the triggering tick resumes. It cannot
attribute work performed during the preceding delay. Raw profiles and debug
endpoints are outside this measurement path.
