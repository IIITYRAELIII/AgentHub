(function queueComposerReturnBootstrap(global) {
  "use strict";

  function create(dependencies) {
    const d = dependencies;
    const inflight = new Map();

    async function execute({ id, taskId, guard, clientTraceId, clientUserMessageId }) {
      const request = { id, taskId, clientTraceId, clientUserMessageId };
      let prepared = null;
      let applied = null;
      const commit = async () => {
        const result = await d.commit(id, prepared.token, clientTraceId, clientUserMessageId);
        if (result?.accepted !== true || result.committed !== true || result.id !== id
          || (clientUserMessageId && result.clientUserMessageId != null
            && result.clientUserMessageId !== clientUserMessageId)) {
          throw new Error("Снятие сообщения из очереди не подтверждено");
        }
        return result;
      };
      try {
        prepared = await d.prepare(id, clientTraceId, clientUserMessageId);
        if (!prepared?.token || d.bindingTaskId(prepared.binding) !== taskId) {
          throw new Error("Сообщение очереди относится к другому композеру");
        }
        const draft = {
          ...prepared.draft,
          attachments: await Promise.all(
            (prepared.draft?.attachments ?? []).map((attachment) => d.materializeAttachment(attachment, clientTraceId)),
          ),
        };
        applied = d.applyDraft(guard, draft, { id, token: prepared.token });
        if (!applied) {
          throw new Error("Основной композер изменился; сообщение осталось в очереди");
        }
        d.draftApplied?.(request);
        let result;
        try {
          result = await commit();
        } catch (error) {
          const authoritative = await d.readSnapshot(clientTraceId).catch(() => null);
          const outcome = authoritative ? d.readOutcome(authoritative, id, clientUserMessageId) : null;
          if (outcome === "cancelled") {
            d.applySnapshot(authoritative);
            const confirmed = await commit().catch(() => null);
            if (confirmed) {
              d.committed?.(request);
              d.notify(confirmed.message ?? "Сообщение возвращено в композер");
              return { ...confirmed, reconciled: true };
            }
          }
          if (outcome === "queued") {
            const released = await d.release(id, prepared.token, clientTraceId, clientUserMessageId).catch(() => null);
            if (released?.accepted !== true || released.released !== true || released.id !== id) {
              throw new Error("Не удалось подтвердить отмену переноса; черновик сохранён");
            }
            d.rollbackDraft(applied);
            applied = null;
            prepared = null;
            d.applySnapshot(await d.readSnapshot(clientTraceId));
            throw error;
          }
          if (authoritative && outcome !== "cancelled") d.applySnapshot(authoritative);
          throw new Error(outcome === "sent"
            ? "Сообщение уже принято провайдером; черновик сохранён"
            : "Не удалось подтвердить перенос; черновик сохранён, очередь требует проверки");
        }
        d.committed?.(request);
        d.notify(result.message ?? "Сообщение возвращено в композер");
        // The exact ACK owns this removal. Other snapshot updates can arrive later.
        void d.readSnapshot(clientTraceId).then(d.applySnapshot).catch(() => {});
        return result;
      } catch (error) {
        if (prepared && !applied) {
          await d.release(id, prepared.token, clientTraceId, clientUserMessageId).catch(() => {});
        }
        throw error;
      }
    }

    function run(request) {
      const id = String(request?.id ?? "").trim();
      if (!id) return Promise.reject(new Error("Не указано сообщение очереди"));
      if (inflight.has(id)) return inflight.get(id);
      const operation = execute(request);
      inflight.set(id, operation);
      void operation.then(
        () => { if (inflight.get(id) === operation) inflight.delete(id); },
        () => { if (inflight.get(id) === operation) inflight.delete(id); },
      );
      return operation;
    }

    return Object.freeze({ run });
  }

  global.AgentHubQueueComposerReturn = Object.freeze({ create });
})(window);
