import { z } from "zod";

export default async function hubTools(_native, { endpoint, capability } = {}) {
  if (!endpoint || !capability) return {};
  const read = (tool, description, args) => ({
    description,
    args,
    async execute(input, context) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" },
        signal: AbortSignal.any([context.abort, AbortSignal.timeout(10_000)]),
        body: JSON.stringify({ tool, arguments: input, sessionID: context.sessionID, messageID: context.messageID }),
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return "Hub не подтвердил привязку этого вызова к активному ходу или не смог прочитать данные.";
      }
      return response.text();
    },
  });
  return { tool: {
    hub_context_get: read("hub_context_get", "Read the current Agent Hub Workspace, Stream and Thread context.", {}),
    hub_task_get: read("hub_task_get", "Read a Dashboard task by ID, including an attached Task.", {
      task_id: z.uuid().describe("Dashboard task ID"),
    }),
  } };
}
