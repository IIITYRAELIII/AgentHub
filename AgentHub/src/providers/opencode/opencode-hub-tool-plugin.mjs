import { invokeNativeHubTool, listNativeHubTools } from "./opencode-hub-tool-client.mjs";

export default async function hubTools(_native, options = {}) {
  if (!options.endpoint || !options.capability) return {};
  const catalog = await listNativeHubTools(options);
  return { tool: Object.fromEntries(catalog.map(({ name, description, input }) => [name, {
    description,
    args: input.shape,
    async execute(args, context) {
      return invokeNativeHubTool(options, {
        tool: name, arguments: args, sessionID: context.sessionID, messageID: context.messageID,
        callID: context.callID,
      }, context.abort);
    },
  }])) };
}
