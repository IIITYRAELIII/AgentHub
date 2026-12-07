import { z } from "zod";

export default {
  id: "agent-hub-tools",
  async setup({ options, tool, shell }) {
    // Keep private server credentials out of ordinary tool subprocesses.
    await shell.hook("create.before", ({ env }) => {
      for (const name of Object.keys(env)) {
        if (/^(?:AGENT_HUB_KEY_.*|OPENCODE_CONFIG_CONTENT|OPENCODE_SERVER_PASSWORD)$/iu.test(name)) delete env[name];
      }
    });
    const { endpoint, capability } = options ?? {};
    if (!endpoint || !capability) return;
    const read = (name, description, input) => ({
      name, description, input,
      options: { codemode: false },
      async execute(args, context) {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" },
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]),
          body: JSON.stringify({ tool: name, arguments: args, sessionID: context.sessionID, messageID: context.messageID, callID: context.id }),
          redirect: "error",
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { content: "Hub не подтвердил привязку вызова к активному ходу или не смог прочитать данные." };
        }
        return { content: await response.text() };
      },
    });
    await tool.transform(editor => {
      editor.add(read("hub_context_get", "Read the current Agent Hub Workspace, Stream and Thread context.", z.strictObject({})));
      editor.add(read("hub_task_get", "Read an Agent Hub Dashboard task by ID.", z.strictObject({ task_id: z.uuid() })));
    });
  },
};
