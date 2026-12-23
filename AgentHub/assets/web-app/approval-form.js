(() => {
  "use strict";

  function approvalContainer(trigger) {
    return trigger?.closest?.(".approval") ?? null;
  }

  // Keep the original question ids and titles for delivery and history.
  function dialogView(approval) {
    if (approval.kind !== "async-user-input" || !Array.isArray(approval.questions)) return null;
    if (approval.dialog) return { title: approval.dialog.title, body: approval.text };
    // Keep already pending questions from the earlier title-based format usable.
    const decision = approval.questions.at(-1);
    if (decision?.options?.length !== 2 || decision.options[0]?.label !== "Согласовать"
      || decision.options[1]?.label !== "Доработать") return null;
    const match = /^Согласование:[ \t]*([^\r\n]+)\r?\n([\s\S]+)$/u.exec(decision.question);
    if (!match?.[1].trim() || !match[2].trim()) return null;
    return { title: match[1].trim(), body: match[2].trim(), decision };
  }

  function dialogPassage(el) {
    const button = el("button", {
      type: "button", class: "dialog-passage", "aria-expanded": "false", "aria-pressed": "false",
    });
    let pinned = false;
    const expand = open => button.setAttribute("aria-expanded", String(open));
    button.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") expand(true);
    });
    button.addEventListener("pointerleave", () => expand(pinned));
    button.addEventListener("click", () => {
      pinned = !pinned;
      button.setAttribute("aria-pressed", String(pinned));
      expand(pinned);
    });
    return button;
  }

  function dialogBody(el, text) {
    const body = el("div", { class: "approval-text dialog-body" });
    const passages = text.split(/\r?\n(?:[ \t]*\r?\n)+/u).map(part => {
      const content = el("span", { class: "dialog-paragraph", text: part });
      body.append(content);
      return { content, button: null };
    });
    // Measure plain paragraphs at the current pane width. Reuse the same
    // controls on resize so a temporary wider layout doesn't forget pins.
    let width = 0;
    function measure() {
      if (!body.clientWidth || width === body.clientWidth) return;
      width = body.clientWidth;
      body.classList.add("measuring");
      const line = parseFloat(getComputedStyle(body).lineHeight);
      const heights = passages.map(({ content }) => content.offsetHeight);
      body.classList.remove("measuring");
      const long = heights.reduce((sum, h) => sum + h, 0) > 3 * line + 1;
      passages.forEach((passage, i) => {
        const { content } = passage;
        const fold = long && heights[i] > line + 1;
        if (fold && content.parentNode === body) {
          passage.button ??= dialogPassage(el);
          content.replaceWith(passage.button);
          passage.button.replaceChildren(content);
        } else if (!fold && content.parentNode !== body) {
          passage.button.replaceWith(content);
        }
      });
    }
    // Folding changes the height of the chat. Apply it outside the resize
    // notification cycle so the pane can measure its remaining space.
    const observer = new ResizeObserver(() => requestAnimationFrame(measure));
    observer.observe(body);
    requestAnimationFrame(measure);
    return body;
  }

  function collectAnswers(trigger) {
    const answers = {};
    const approval = approvalContainer(trigger);
    for (const field of approval?.querySelectorAll?.("[data-approval-question]") ?? []) {
      const id = String(field?.dataset?.approvalQuestion ?? "").trim();
      if (!id) continue;
      const selected = field.querySelector?.("input[type='radio']:checked")?.value ?? "";
      const other = field.querySelector?.("[data-approval-other]")?.value?.trim() ?? "";
      answers[id] = [other || selected].filter(Boolean);
    }
    return answers;
  }

  function approvalOptions(approval = {}) {
    if (approval.kind === "async-user-input") {
      return approval.state === "dispatching" ? [] : [
        { id: "decline", label: approval.dialog ? "Закрыть диалог" : "Закрыть вопрос", kind: "danger" },
      ];
    }
    if (approval.kind === "user-input") {
      return [{ id: "decline", label: "Отменить", kind: "danger" }];
    }
    const url = String(approval.url ?? "").trim();
    return [
      ...(url
        ? [{ id: "once", label: "Открыть и продолжить", kind: "primary", href: url }]
        : approval.canAccept === false
          ? []
          : [{ id: "once", label: "Разрешить", kind: "primary" }]),
      ...(approval.canAllowSession === false ? [] : [{ id: "session", label: "На сессию" }]),
      { id: "decline", label: "Отклонить", kind: "danger" },
    ];
  }

  function approvalsForTask(approvals, task, { serverSelected = false } = {}) {
    return (Array.isArray(approvals) ? approvals : []).filter((approval) => {
      if (approval.kind === "async-user-input") {
        return Boolean(task?.streamId) && approval.streamId === task.streamId;
      }
      if (approval.runId) return approval.runId === task?.run?.id;
      return serverSelected;
    }).map((approval) => ({
      id: approval.key ?? approval.id,
      kind: approval.kind ?? "Подтверждение",
      text: approval.text ?? approval.preview ?? approval.reason ?? "",
      questions: Array.isArray(approval.questions) ? approval.questions : null,
      ...(approval.dialog ? { dialog: approval.dialog } : {}),
      state: approval.state ?? null,
      answers: approval.answers ?? null,
      options: approvalOptions(approval),
    }));
  }

  const renderedCards = new WeakMap();
  function reconcileApprovals(container, approvals, render) {
    const previous = renderedCards.get(container) ?? new Map();
    const next = new Map();
    const nodes = approvals.map((approval) => {
      const signature = JSON.stringify(approval);
      const retained = previous.get(approval.id);
      const card = retained?.signature === signature ? retained.node : render(approval);
      next.set(approval.id, { signature, node: card });
      return card;
    });
    // Reuse unchanged cards so a background update of another question cannot
    // erase a typed answer, the radio selection, caret or focus.
    for (const node of [...container.children]) {
      if (!nodes.includes(node)) node.remove();
    }
    for (const [index, node] of nodes.entries()) {
      if (container.children[index] !== node) container.insertBefore(node, container.children[index] ?? null);
    }
    container.hidden = nodes.length === 0;
    renderedCards.set(container, next);
  }

  window.AgentHubApprovalForm = Object.freeze({
    dialogView, dialogBody, approvalContainer, approvalOptions, collectAnswers, approvalsForTask, reconcileApprovals,
  });
})();
