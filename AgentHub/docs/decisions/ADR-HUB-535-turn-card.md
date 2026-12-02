# ADR-HUB-535-turn-card — A single card for a turn

Status: Accepted
Contracts: UI-001, TURN-001

Keep the initial user message in the conversation. Show visible progress,
reasoning, intermediate replies and user follow-ups in the main card as they
arrive. Show the current action on one line at the bottom so tool calls do
not push that exchange out of view. When the turn ends, render the full
timeline, including tool steps, under one
"Выполненные действия" disclosure above the final message in the same card.
Retained interrupted turns keep a reopenable timeline and their actual
terminal state. The body and its citations retain separate message ownership.

The provider readers retain a tool or reasoning item's observed user
predecessor when available. They retain the tool's first binding when the
status changes. Older records without that binding remain readable in their
retained group order. The existing terminal, ready and read owners remain
responsible for their respective state.

Inter-Stream input uses the same compact disclosure in the active timeline,
retained timeline and standalone chat card. Before expansion it shows the
service heading and one line of message text beside "Показать ещё". Complete
Task and local-file links use their labels and open through the same handlers
as in the full message. External URI schemes, code and partial tokens stay literal.
Expansion materializes the full message with its links, attachments and actions.
Input from the user keeps the previous height
and disclosure behavior.
