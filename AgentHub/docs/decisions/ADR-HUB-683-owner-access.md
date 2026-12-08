# ADR HUB-683. Owner access from local and direct HTTPS clients

Protected Desktop IPC, local Web and local VS Code continue to identify the
Hub owner through their existing transport proofs. Direct HTTPS uses the
verified trusted-device session for the installation's primary pairing subject.
An installation without Telegram uses its existing Android-only local pairing
subject. Browser parameters, origin and hostname do not establish this role.
Telegram authentication, agents and devices paired to a different subject keep
their existing permissions. Paired snapshots report the server's own access
decision so clients can present the same controls.

The router authorizes OpenCode credentials, provider sign-in, model refresh,
server settings, package restart and resume, and command traces before calling
their existing service owners. OpenCode reads return account state and usage.
An entered key goes directly to the server vault via authenticated HTTPS.
Shared snapshots and durable browser command receipts carry no stored key or
provider login secret. If a gateway loses a provider sign-in reply, the browser
surfaces the failure after a single send. A replacement sign-in, cancellation
or code submission requires an explicit action. The asynchronous Cloudflare Mini App command queue
remains a separate transport with a bounded public command set. For complete
administration use the Hub's direct HTTPS gateway, which passes authentication
to the origin server without putting request bodies in that queue.

Host directory selection in a paired browser lists immediate directories from
the canonical absolute host path, in pages. The local browser and local VS Code
keep the OS picker. The signed Desktop bridge and native installer lifecycle
requests retain their existing transport contracts. Direct HTTPS uploads use
the existing authenticated attachment route. Workspace file downloads continue
to use scoped single-use transfer tickets. The trusted remote client copies
through its own file bridge. The local browser can ask the Hub machine's
clipboard adapter to copy and gets a distinct availability error when that
adapter is missing.

The exact Test source of HUB-676 supplies OpenCode and is a source parent.
Integrate uses the normal Task lifecycle. Release selection must include the
dependency before this change.
