(() => {
  "use strict";
  const disclosure = () => window.AgentHubMessageDisclosure;
  const isReply = (item) => Number(item?.source?.version) === 3;
  function scope(task) {
    const clean = value => typeof value === "string" && value.trim() && value.length <= 300
      && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() : "";
    const workspaceId = clean(task?.workspaceId);
    const streamId = clean(task?.streamId);
    return workspaceId && streamId ? Object.freeze({ workspaceId, streamId }) : null;
  }
  function eligible(message, taskScope) {
    return Boolean(taskScope && !message?.traceOnly && message?.kind !== "subagent"
      && (message?.role !== "user" || confirmedUser(message))
      && ["user", "agent"].includes(message?.role) && String(message?.text ?? "").trim()
      && disclosure().responseAnnotationSourceIdentity(message));
  }
  function confirmedUser(message) {
    return !message.intakeRejected && !message.localOnly && !message.optimistic
      && message.projectionAuthority !== "optimistic" && message.projectionState !== "optimistic"
      && message.providerAccepted !== false
      && !["preparing", "sending", "relaying", "unconfirmed", "rejected"].includes(message.deliveryState);
  }
  function prefixAt(text, length) {
    let end = Math.min(text.length, Math.max(0, length));
    if (end && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    return text.slice(0, end);
  }
  function contextValid(item) {
    return typeof item?.bodyPrefix === "string" && Number.isSafeInteger(item.bodyLength)
      && item.bodyLength >= item.bodyPrefix.length && item.bodyPrefix.length <= 4000
      && typeof item.isTruncated === "boolean" && item.isTruncated === (item.bodyPrefix.length < item.bodyLength)
      && (!item.bodyPrefix || !/[\uD800-\uDBFF]/u.test(item.bodyPrefix.at(-1)));
  }
  async function capture(message, taskScope) {
    if (!eligible(message, taskScope)) return null;
    const identity = disclosure().responseAnnotationSourceIdentity(message);
    const body = String(message.text);
    const bodyPrefix = prefixAt(body, 4000);
    const content = disclosure().responseAnnotationSourceContent({ ...identity, text: body }, { version: 3, ...identity });
    const contentHash = await disclosure().responseAnnotationSha256(content);
    const source = disclosure().normalizedResponseAnnotationSource({ version: 3, ...taskScope, ...identity,
      surfaceKind: "message-body", surfaceIndex: 0, contentHash });
    return source ? Object.freeze({ bodyPrefix, bodyLength: body.length, isTruncated: bodyPrefix.length < body.length, source: Object.freeze(source) }) : null;
  }
  function validSource(value, taskScope) {
    const source = disclosure().normalizedResponseAnnotationSource(value);
    return Boolean(source?.version === 3 && taskScope
      && source.workspaceId === taskScope.workspaceId && source.streamId === taskScope.streamId);
  }
  function valid(item, taskScope) { return isReply(item) && contextValid(item) && validSource(item.source, taskScope); }
  function ready(items, taskScope) {
    const replies = items.filter(isReply);
    return replies.length <= 1 && replies.every(item => valid(item, taskScope));
  }
  function bindingAvailable(item, taskScope, messages) {
    if (!valid(item, taskScope)) return false;
    const source = item.source;
    // Search the alias without weakening the retained exact locator. A known
    // conflicting/rejected copy is invalid, while an unloaded source can still
    // be proved by the read-only history owner before submission.
    const alias = { ...source, turnId: "", itemId: "" };
    const matches = messages.filter(message =>
      disclosure().responseAnnotationSourceIdentity(message, alias)?.messageKey === source.messageKey);
    if (!matches.length) return true;
    return matches.length === 1 && eligible(matches[0], taskScope)
      && disclosure().responseAnnotationSourceIdentity(matches[0], source)?.messageKey === source.messageKey
      && matches[0].text.length === item.bodyLength && matches[0].text.startsWith(item.bodyPrefix);
  }
  async function verifySource(source, message, taskScope) {
    if (!validSource(source, taskScope) || !eligible(message, taskScope)
      || (message.workspaceId && message.workspaceId !== taskScope.workspaceId)
      || (message.streamId && message.streamId !== taskScope.streamId)
      || disclosure().responseAnnotationSourceIdentity(message, source)?.messageKey !== source.messageKey) return false;
    const content = disclosure().responseAnnotationSourceContent(message, source);
    const digest = await disclosure().responseAnnotationSha256(content);
    return digest === source.contentHash && eligible(message, taskScope)
      && disclosure().responseAnnotationSourceContent(message, source) === content;
  }
  async function guardSend(items, taskScope, { resolve, current, available, readCurrent = () => null, commit = () => true }) {
    if (!ready(items, taskScope) || !current() || !available()) return false;
    try {
      for (const item of items.filter(isReply)) {
        const message = await resolve(item.source);
        if (!current() || !available() || !await verifySource(item.source, message, taskScope)) return false;
        const loaded = readCurrent(item.source);
        if (loaded && (!eligible(loaded, taskScope) || disclosure().responseAnnotationSourceContent(loaded, item.source)
          !== disclosure().responseAnnotationSourceContent(message, item.source))) return false;
      }
      // The effect owner is called in this same continuation, with no await
      // between the final scope/source fence and its first mutation.
      return current() && available() ? commit() : false;
    } catch { return false; }
  }
  function replace(items, reply) { return [...items.filter(item => !isReply(item)), reply]; }
  function cancel(items) { return items.filter(item => !isReply(item)); }
  function snippet(item) { return prefixAt(String(item?.bodyPrefix ?? item?.quote ?? item?.text ?? "").replace(/\s+/gu, " ").trim(), 240); }
  function hasSendContent({ text, attachments = [], taskReferences = [], annotations = [] }) {
    return Boolean(String(text ?? "").trim() || attachments.length || taskReferences.length
      || annotations.some(item => !isReply(item)));
  }
  function cancelOnEscape(event, { overlayOpen = false, slashOpen = false } = {}) {
    return event.key === "Escape" && !event.defaultPrevented && !overlayOpen && !slashOpen;
  }
  async function focusSource(source, { current, resolve, materialize, surfaceFor, reveal, retainCleanup, later }) {
    const projection = await resolve(source);
    if (!projection?.article?.isConnected || !current()) return false;
    const taskScope = { workspaceId: source.workspaceId, streamId: source.streamId };
    if (!eligible(projection.message, taskScope)
      || disclosure().responseAnnotationSourceIdentity(projection.message, source)?.messageKey !== source.messageKey) return false;
    const content = disclosure().responseAnnotationSourceContent(projection.message, source);
    const digest = await disclosure().responseAnnotationSha256(content);
    if (digest !== source.contentHash || !current() || !projection.article.isConnected || !eligible(projection.message, taskScope)
      || disclosure().responseAnnotationSourceContent(projection.message, source) !== content) return false;
    materialize(projection.article);
    const surface = surfaceFor(projection.article, source);
    if (!surface) return false;
    const previous = surface.getAttribute("tabindex");
    surface.tabIndex = -1;
    surface.dataset.responseCitationSourceFocus = "";
    surface.classList.add("is-citation-target");
    reveal(projection.article, surface);
    surface.scrollIntoView({ behavior: "smooth", block: "center" });
    surface.focus({ preventScroll: true });
    const cleanup = () => {
      if (previous == null) surface.removeAttribute("tabindex"); else surface.setAttribute("tabindex", previous);
      delete surface.dataset.responseCitationSourceFocus;
      surface.classList.remove("is-citation-target");
    };
    retainCleanup(cleanup); later(cleanup, 1800);
    return surface;
  }
  function createController({ readScope, read, write, captureOwner, currentOwner, focus, reveal, openSource, notify,
    available = () => true }) {
    let sequence = 0;
    async function start(message, taskScope) {
      const owner = captureOwner();
      if (!eligible(message, taskScope) || !owner) return false;
      const ticket = ++sequence;
      let reply;
      try { reply = await capture(message, taskScope); }
      catch { if (ticket === sequence && currentOwner(owner)) notify("Не удалось подготовить ответ. Попробуйте снова."); return false; }
      if (!reply || !eligible(message, taskScope) || ticket !== sequence || !currentOwner(owner)
        || !valid(reply, readScope()) || !available(reply)) return false;
      const items = read();
      if (items.filter(item => !isReply(item)).length >= 20) {
        notify("Сначала уберите одну цитату, чтобы добавить ответ."); return false;
      }
      write(replace(items, reply));
      reveal(); focus();
      return true;
    }
    function remove() { ++sequence; write(cancel(read())); focus(); }
    function render(document, container, input) {
      container.replaceChildren();
      const item = read().find(isReply);
      container.hidden = !item;
      const described = new Set((input.getAttribute("aria-describedby") ?? "").split(/\s+/u).filter(Boolean));
      described.delete("composer-reply-description");
      if (item) {
        const active = valid(item, readScope()) && available(item);
        const source = document.createElement("button");
        source.type = "button"; source.className = "composer-reply-source";
        source.setAttribute("aria-label", "Открыть исходное сообщение");
        const label = document.createElement("span"); label.id = "composer-reply-description";
        label.className = "composer-reply-label";
        label.textContent = active ? `Ответ на сообщение · ${item.source.role === "user" ? "Вы" : "Агент"}`
          : "Источник ответа недоступен. Отмените ответ или выберите сообщение заново.";
        const preview = document.createElement("span"); preview.className = "composer-reply-text";
        preview.textContent = snippet(item);
        source.append(label, preview); source.disabled = !active;
        source.addEventListener("click", () => { if (valid(item, readScope()) && available(item)) openSource(item); });
        const close = document.createElement("button"); close.type = "button";
        close.className = "composer-reply-remove"; close.textContent = "×";
        close.setAttribute("aria-label", "Отменить ответ"); close.title = "Отменить ответ";
        close.addEventListener("click", remove);
        container.append(source, close); described.add(label.id);
      }
      if (described.size) input.setAttribute("aria-describedby", [...described].join(" "));
      else input.removeAttribute("aria-describedby");
    }
    return Object.freeze({ start, remove, render });
  }
  window.AgentHubMessageReply = Object.freeze({ scope, eligible, capture, valid, validSource, ready, replace, cancel,
    isReply, snippet, prefixAt, contextValid, hasSendContent, cancelOnEscape, focusSource, createController,
    bindingAvailable, verifySource, guardSend });
})();
