# Reuse the active rule changes card

This refines ADR-HUB-805 for SYS-002 and MCP-001. The authenticated owner
action retains the Desktop operation receipt. Each click compares saved
predefined rules with packaged defaults. Ordinary rule saves remain local.

The Task board owns one optional SQLite binding by Task ID. Existing cards
are never inferred from their titles. The board transaction resolves the
binding and either creates a normal New card in Agent HUB or refreshes
the current description. Other fields and text outside the block survive.
Missing or ambiguous boundaries cause an append with an unused marker pair.
An empty delta updates a bound card but cannot create a card.

Close and Done release the binding in the status transaction. Deletion
cascades to the binding. The next click with changes starts a new card.
