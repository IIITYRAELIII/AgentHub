import { readFile } from "node:fs/promises";
import { z } from "zod";

export async function listNativeHubTools({ catalogPath }) {
  // The provider records raw model arguments before parsing. Resolve defaults
  // in Hub so the arguments checked against that record stay identical.
  const catalog = JSON.parse(await readFile(catalogPath, "utf8"), function (key, value) {
    return key === "default" && typeof this.type === "string" ? undefined : value;
  });
  return catalog.map(({ name, description, inputSchema }) => ({
    name, description, input: z.fromJSONSchema(inputSchema),
  }));
}

export async function invokeNativeHubTool({ endpoint, capability }, payload, signal) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(75_000)]),
    body: JSON.stringify(payload),
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(response.status === 403
      ? "Agent Hub could not confirm this tool call in the active turn."
      : "Agent Hub rejected the tool request.");
  }
  const result = await response.json();
  if (result.isError) {
    throw new Error(result.content.filter(part => part.type === "text").map(part => part.text).join("\n")
      || "Agent Hub reported a tool error.");
  }
  return result.content.map(part => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "image") return { type: "file", mime: part.mimeType, uri: `data:${part.mimeType};base64,${part.data}` };
    return { type: "text", text: `Agent Hub returned unsupported content of type ${part.type}.` };
  });
}
