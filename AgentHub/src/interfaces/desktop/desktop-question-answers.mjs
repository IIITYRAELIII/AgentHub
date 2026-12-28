// Forms use only space left by the existing message projection. Their
// destination, not the original question's Thread, determines identity.
export function addAnswerIdentity(identities, target, clientUserMessageId) {
  if (!/^question-answer:[a-f0-9]{64}$/.test(clientUserMessageId)) return;
  const { provider, threadId, streamId } = target;
  const identity = { provider, threadId, ...(streamId ? { streamId } : {}), clientUserMessageId };
  identities.set(JSON.stringify(identity), identity);
}

export function includeQuestionAnswers(response, identities, spareBytes, read) {
  let remaining = spareBytes - Buffer.byteLength(',"questionAnswers":[]');
  const pending = [...identities.values()].reverse();
  const entries = [];
  for (let i = 0; i < pending.length && remaining > 0; i += 8) {
    const messages = pending.slice(i, i + 8);
    const answers = read({ messages });
    for (const [index, identity] of messages.entries()) {
      if (!answers[index]) continue;
      const entry = { ...identity, answer: answers[index] };
      const size = Buffer.byteLength(JSON.stringify(entry)) + Number(entries.length > 0);
      if (size > remaining) continue;
      entries.push(entry);
      remaining -= size;
    }
  }
  if (entries.length) response.questionAnswers = entries;
}
