export function openCodeV2Route(sessionID) {
  if (!/^ses_[\w-]+$/u.test(sessionID)) throw new Error("Invalid OpenCode session identity");
  return `/api/session/${encodeURIComponent(sessionID)}`;
}

export function openCodeV2Input(id, parts, options) {
  return {
    id,
    text: parts.filter(part => part.type === "text").map(part => part.text).join("\n"),
    files: parts.filter(part => part.type === "file").map(part => ({ uri: part.url, name: part.filename })),
    ...options,
  };
}

export async function readOpenCodeV2Message(request, route, directory, id, signal) {
  try {
    const { data } = await request(`${route}/message/${encodeURIComponent(id)}`, { directory, signal });
    return data?.id === id && data.type === "user" ? data : null;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function readOpenCodeV2Compaction(request, threadId, directory, id, signal) {
  try {
    const route = openCodeV2Route(threadId);
    const { data } = await request(`${route}/message/${encodeURIComponent(id)}`, { directory, signal });
    if (data?.id !== id || data.type !== "compaction" || data.reason !== "manual") return null;
    if (data.sessionID !== undefined && data.sessionID !== threadId) return null;
    if (data.status !== "completed" && data.status !== "failed") return null;
    return {
      status: data.status, completedAt: data.time?.completed,
      providerID: data.model?.providerID, cost: data.cost, tokens: data.tokens,
    };
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function readOpenCodeV2Turn(request, route, directory, original, signal) {
  const options = { directory, signal };
  const messages = [];
  const cursors = new Set();
  let cursor, originalMessage;
  for (;;) {
    const page = await request(`${route}/message${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, options);
    if (!Array.isArray(page?.data)) throw new Error("Invalid OpenCode V2 history");
    const first = page.data.findIndex(message => message.id === original && message.type === "user");
    messages.push(...(first === -1 ? page.data : page.data.slice(0, first)));
    if (first !== -1) {
      originalMessage = page.data[first];
      break;
    }
    const next = page.cursor?.next;
    if (!next || cursors.has(next) || !page.data.length) return null;
    if (!cursor && !await readOpenCodeV2Message(request, route, directory, original, signal)) return null;
    cursors.add(next);
    cursor = next;
  }
  const steps = [];
  const steers = new Set();
  let terminal;
  for (const message of messages.reverse()) {
    if (message.type === "user") {
      if (message.metadata?.agentHubTurnId !== original) break;
      steers.add(message.id);
    }
    if (message.type === "assistant") steps.push(message);
    if (message.type === "idle") {
      terminal = message;
      break;
    }
  }
  return { original: originalMessage, terminal, steps, steers };
}

export function openCodeV2Final(result) {
  if (!result?.terminal) return null;
  const status = { succeeded: "completed", failed: "failed", interrupted: "aborted" }[result.terminal.outcome];
  if (!status) return null;
  const last = result.steps.at(-1);
  return {
    status,
    answer: result.steps.flatMap(step => (step.content ?? []).filter(item => item.type === "text").map(item => item.text)).join("\n"),
    responseItemId: last?.id,
  };
}
