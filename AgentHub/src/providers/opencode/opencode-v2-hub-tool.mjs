import { invokeNativeHubTool, listNativeHubTools } from "./opencode-hub-tool-client.mjs";

export default {
  id: "agent-hub-tools",
  async setup({ options, tool, shell }) {
    // Keep private server credentials out of ordinary tool subprocesses.
    await shell.hook("create.before", ({ env }) => {
      for (const name of Object.keys(env)) {
        if (/^(?:AGENT_HUB_KEY_.*|OPENCODE_CONFIG_CONTENT|OPENCODE_SERVER_PASSWORD)$/iu.test(name)) delete env[name];
      }
    });
    if (!options?.endpoint || !options?.capability) return;
    const catalog = await listNativeHubTools(options);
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
