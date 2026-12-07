# ADR-HUB-676: Shared agent tools

OpenCode discovers the Hub MCP catalog in both managed protocol generations.
The adapter supplies the signed caller context from the verified native turn.
This preserves the normal MCP authorization, admission, receipt readback and
timeout semantics. Model-visible schemas omit the signed context argument.
Hub writes the catalog into the private OpenCode profile before launch, so
plugin registration does not wait on a network call. An MCP error becomes
a native tool error with the diagnostic returned by Hub.

The shared browser accepts an authenticated managed Codex, Claude or OpenCode
Stream. Its existing owner still controls the browser process, exact selected
page, tab ownership and per-Stream artifact directory.
