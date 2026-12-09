import { invokeNativeHubTool, listNativeHubTools } from "./opencode-hub-tool-client.mjs";

export default {
  id: "agent-hub-tools",
  async setup({ options, tool, shell, permission }) {
    // Keep private server credentials out of ordinary tool subprocesses.
    await shell.hook("create.before", ({ env }) => {
      for (const name of Object.keys(env)) {
        if (/^(?:AGENT_HUB_KEY_.*|OPENCODE_CONFIG_CONTENT|OPENCODE_SERVER_PASSWORD)$/iu.test(name)) delete env[name];
      }
    });
    if (!options?.endpoint || !options?.capability) return;
    const catalog = await listNativeHubTools(options);
    if (options.scopedWorktree) {
      const endpoint = new URL("/claim-worktree", options.endpoint);
      await permission.hook("evaluate", async request => {
        if (request.action !== "external_directory") return;
        request.effect = "deny";
        try {
          const reply = await fetch(endpoint, {
            method: "POST",
            headers: { authorization: `Bearer ${options.capability}`, "content-type": "application/json" },
            body: JSON.stringify({ sessionID: request.sessionID, resources: request.resources }),
            redirect: "error",
            signal: AbortSignal.timeout(2000),
          });
          if (!reply.ok) await reply.body?.cancel();
          else if ((await reply.json()).allowed === true) request.effect = "allow";
        } catch {
          // Keep the normal external-directory refusal if Hub is unavailable.
        }
      });
    }
    await tool.transform(editor => {
      for (const definition of catalog) {
        editor.add({
          ...definition,
          options: { codemode: false },
          async execute(args, context) {
            const content = await invokeNativeHubTool(options, {
              tool: definition.name, arguments: args, sessionID: context.sessionID,
              messageID: context.messageID, callID: context.id,
            }, context.signal);
            return { content };
          },
        });
      }
    });
  },
};
