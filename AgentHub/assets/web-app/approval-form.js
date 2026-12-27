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

  function questionHeader(el, dialog, first) {
    const language = window.AgentHubInterfaceLanguage;
    const title = () => dialog?.title || first?.question || first?.header
      || language?.text("chat.approval.agentQuestion") || "Вопрос агента";
    const button = el("button", {
      type: "button", class: "approval-head question-header", "aria-expanded": "true",
      "aria-label": "Свернуть: " + title(),
    }, [
      el("span", { class: "approval-kind", text: dialog ? "Диалог" : "Вопрос агента" }),
      el("strong", { text: title() }),
    ]);
    if (language) {
      language.bind(button.querySelector(".approval-kind"), dialog ? "chat.approval.dialog" : "chat.approval.agentQuestion");
      language.bind(button.querySelector("strong"), title);
    }
    function updateLabel(collapsed) {
      if (language) language.bind(button, () => language.text(collapsed ? "chat.approval.expandQuestion"
        : "chat.approval.collapseQuestion", { title: title() }), undefined, ["aria-label"]);
      else button.setAttribute("aria-label", (collapsed ? "Развернуть: " : "Свернуть: ") + title());
    }
    updateLabel(false);
    // Keep the form mounted. Only an explicit answer or dismissal resolves a question.
    button.addEventListener("click", () => {
      const collapsed = approvalContainer(button).classList.toggle("question-collapsed");
      button.setAttribute("aria-expanded", String(!collapsed));
      updateLabel(collapsed);
    });
    return button;
  }

  function questionToggle(el) {
    const button = el("button", {
      type: "button", class: "dialog-passage", "aria-expanded": "false", "aria-pressed": "false",
    });
    let pinned = false;
    const expand = open => button.setAttribute("aria-expanded", String(open));
    button.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") expand(true);
    });
    button.addEventListener("pointerleave", () => {
      const selection = document.getSelection();
      if (!selection.isCollapsed && button.contains(selection.anchorNode)) return;
      expand(pinned);
    });
    button.addEventListener("click", event => {
      if (event.target.closest("a, [data-action]") || (event.detail && !document.getSelection().isCollapsed)) return;
      pinned = !pinned;
      button.setAttribute("aria-pressed", String(pinned));
      expand(pinned);
    });
    return button;
  }

  function foldQuestionTitle(el, field) {
    // Only the legend can fold. Keep the answer controls in place, including
    // their focus, selection and any draft, across changes in pane width.
    const legend = field.querySelector("legend");
    const content = el("span", { class: "dialog-question-title", text: legend.textContent });
    legend.replaceChildren(content);
    let button = null;
    let width = 0;
    function measure() {
      // Reading layout inside a closed details forces Chromium to lay out
      // the hidden form. ResizeObserver will report the field on disclosure.
      if (field.closest(".turn-input:not([open])")) return;
      const currentWidth = field.clientWidth;
      if (!currentWidth || width === currentWidth) return;
      width = currentWidth;
      legend.classList.add("measuring");
      const line = parseFloat(getComputedStyle(content).lineHeight);
      const fold = content.offsetHeight > 2 * line + 1;
      legend.classList.remove("measuring");
      if (fold && content.parentNode === legend) {
        button ??= questionToggle(el);
        content.replaceWith(button);
        button.append(content);
      } else if (!fold && content.parentNode !== legend) {
        button.replaceWith(content);
      }
    }
    // Folding changes the height of the chat. Apply it outside the resize
    // notification cycle so the pane can measure its remaining space.
    const observer = new ResizeObserver(() => requestAnimationFrame(measure));
    observer.observe(field);
    requestAnimationFrame(measure);
  }

  // Keep the source DOM intact. Controls live outside the measured text.
  const dialogs = new WeakMap();
  let activeSelection;
  let listening = false;

  function paintComments() {
    if (!window.CSS?.highlights) return;
    const marks = new Highlight();
    for (const card of document.querySelectorAll(".approval-dialog")) {
      for (const entry of dialogs.get(card)?.entries ?? []) {
        const range = entry.range;
        if (range) marks.add(range);
      }
    }
    CSS.highlights.set("dialog-comments", marks);
  }

  function selectionChanged() {
    const selection = document.getSelection();
    if (activeSelection?.button.matches(":focus")) return;
    activeSelection?.button.remove();
    activeSelection = null;
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const card = range.startContainer.parentElement?.closest(".approval-dialog");
    const dialog = dialogs.get(card);
    if (!dialog) return;
    const surface = dialog.surfaces.find(node => node.contains(range.startContainer) && node.contains(range.endContainer));
    if (!surface) return;
    const { domRangeOffsets, domRangeFromOffsets } = window.AgentHubMessageDisclosure;
    const offsets = domRangeOffsets(surface, range);
    if (!offsets) return;
    const exact = domRangeFromOffsets(surface, offsets.start, offsets.end);
    if (!exact || exact.toString() !== range.toString().trim()) return;
    const quote = selection.toString().trim();
    if (!quote) return;
    const button = dialog.offer(surface, offsets, exact, quote);
    activeSelection = { button };
  }

  function renderDialogText(card, approval, renderMarkdown) {
    const body = card.querySelector(".approval-text");
    const titles = [...card.querySelectorAll(".dialog-question-title")];
    const sources = new Map(approval.questions.map(field => [field.id, field.question]));
    if (approval.text) sources.set("body", approval.text);
    const surfaces = approval.text ? [body, ...titles] : titles;
    for (const surface of surfaces) {
      const part = surface.closest("fieldset")?.dataset.approvalQuestion ?? "body";
      surface.dataset.dialogPart = part;
      surface.classList.add("msg-body");
      renderMarkdown(surface, sources.get(part));
      if (part !== "body" && surface.childNodes.length === 1 && surface.firstChild.matches?.("p")) {
        surface.classList.remove("msg-body");
        const paragraph = surface.firstChild;
        for (const br of paragraph.querySelectorAll("br")) br.replaceWith("\n");
        surface.replaceChildren(...paragraph.childNodes);
      }
    }
    return surfaces;
  }

  function selectedOptionIndex(question, answers) {
    const index = answers.optionIndexes?.[question.id];
    if (index !== undefined) return index ?? -1;
    // Only legacy answers lack origin. Their stored text cannot tell a
    // typed answer apart from a button with the same label.
    const value = answers[question.id]?.[0];
    return (question.options ?? []).findIndex(choice => choice.label.trim() === value);
  }

  // Reuse the text and folding of the live form without attaching an editor.
  function answeredCard(el, answer, renderMarkdown) {
    const language = window.AgentHubInterfaceLanguage;
    const { dialog, text, questions, answers } = answer;
    const card = el("section", { class: "approval-dialog answered-card" });
    function appendComments(part) {
      for (const note of answers.comments ?? []) {
        if (note.part !== part) continue;
        card.append(el("div", { class: "answered-comment" }, [
          el("blockquote", { text: note.quote }), el("div", { text: note.comment }),
        ]));
      }
    }
    if (dialog) card.append(el("strong", { text: dialog.title }));
    if (text) card.append(el("div", { class: "approval-text" }));
    appendComments("body");
    for (const question of questions) {
      const field = el("fieldset", { class: "approval-question", "data-approval-question": question.id }, [
        el("legend", { text: question.question }),
      ]);
      foldQuestionTitle(el, field);
      const value = answers[question.id]?.[0];
      const selectedIndex = selectedOptionIndex(question, answers);
      for (const [index, choice] of question.options.entries()) {
        const selected = index === selectedIndex;
        const check = selected ? el("strong", { text: "✓", "aria-label": "Выбрано" }) : null;
        if (check) language?.bind(check, "chat.approval.selected", undefined, ["aria-label"]);
        field.append(el("span", { class: "approval-choice" + (selected ? " answered-selected" : "") }, [
          check,
          el("span", { text: choice.label }),
        ]));
      }
      if (selectedIndex === -1) {
        const reply = el("span", {
          class: value ? "approval-choice answered-selected" : "answered-skip",
          text: value ? "Ответ: " + value : "Без ответа",
        });
        language?.bind(reply, value ? "chat.approval.recordedAnswer" : "chat.approval.noAnswer", { answer: value });
        field.append(reply);
      }
      card.append(field);
      appendComments(question.id);
    }
    renderDialogText(card, answer, renderMarkdown);
    return card;
  }

  function attachDialog(el, card, approval, renderMarkdown) {
    const language = window.AgentHubInterfaceLanguage;
    const surfaces = renderDialogText(card, approval, renderMarkdown);
    const actions = card.querySelector(".approval-actions");
    const list = el("div", { class: "dialog-comments" });
    actions.before(list);
    if (approval.state === "dispatching") {
      for (const { quote, comment } of approval.answers?.comments ?? []) {
        list.append(el("blockquote", { text: quote }), el("div", { text: comment }));
      }
      return;
    }
    const entries = [];
    const panel = el("div", { class: "dialog-note", hidden: true });
    actions.before(panel);
    let editing;
    function place(node, range) {
      if (!range) return;
      const rect = Array.from(range.getClientRects()).filter(rect => rect.height).at(-1);
      if (!rect || !card.isConnected) return;
      const bounds = card.getBoundingClientRect();
      node.style.top = (rect.bottom - bounds.top + 4) + "px";
      node.style.left = Math.max(4, Math.min(rect.left - bounds.left, card.clientWidth - node.offsetWidth - 6)) + "px";
    }
    function finish() {
      if (!editing) return;
      if (!editing.input.value.trim()) {
        entries.splice(entries.indexOf(editing), 1);
        editing.row.remove();
      }
      editing = null;
      panel.hidden = true;
      panel.replaceChildren();
      paintComments();
    }
    function edit(entry) {
      if (editing !== entry) finish();
      editing = entry;
      const done = el("button", { type: "button", class: "chip-button primary", text: "Готово" });
      language?.bind(done, "common.done");
      done.addEventListener("click", finish);
      panel.replaceChildren(entry.input, done);
      panel.hidden = false;
      const toggle = entry.surface.closest(".dialog-passage");
      if (toggle && toggle.getAttribute("aria-pressed") !== "true") toggle.click();
      place(panel, entry.range);
      entry.input.focus({ preventScroll: true });
      const pane = card.parentElement;
      const bottom = panel.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom;
      if (bottom > 0) pane.scrollTop += bottom + 8;
      if (panel.getBoundingClientRect().top < pane.getBoundingClientRect().top) {
        pane.scrollTop += panel.getBoundingClientRect().top - pane.getBoundingClientRect().top - 40;
      }
    }
    function offer(surface, offsets, range, quote) {
      const button = el("button", { class: "dialog-comment-action chip-button primary", type: "button", text: "Комментировать" });
      language?.bind(button, "chat.approval.comment");
      actions.before(button);
      place(button, range);
      button.addEventListener("pointerdown", event => event.preventDefault());
      button.addEventListener("click", () => {
        button.remove();
        document.getSelection().removeAllRanges();
        const input = el("textarea", { rows: 2, placeholder: "Твоя правка", "aria-label": "Комментарий к цитате" });
        language?.bind(input, "chat.approval.commentDraft", undefined, ["placeholder"]);
        language?.bind(input, "chat.approval.commentAria", undefined, ["aria-label"]);
        const preview = el("button", { type: "button", class: "dialog-note-preview" });
        const remove = el("button", { type: "button", class: "chip-button", text: "Удалить" });
        language?.bind(remove, "common.delete");
        const row = el("div", { class: "dialog-note-row" }, [preview, remove]);
        // Detaching a Stream moves live browser Range endpoints out of its DOM.
        // Recover only inside the same retained surface with unchanged content.
        const entry = { surface, ...offsets, quote, input, row, original: surface.textContent,
          get range() {
            if (surface.textContent !== this.original) return null;
            return window.AgentHubMessageDisclosure.domRangeFromOffsets(surface, this.start, this.end);
          },
        };
        const refresh = () => { preview.textContent = quote + " — " + input.value; };
        input.addEventListener("input", refresh);
        refresh();
        preview.addEventListener("click", () => edit(entry));
        remove.addEventListener("click", () => {
          if (editing === entry) { input.value = ""; finish(); }
          else { entries.splice(entries.indexOf(entry), 1); row.remove(); paintComments(); }
        });
        entries.push(entry);
        list.append(row);
        edit(entry);
        paintComments();
      });
      return button;
    }
    panel.addEventListener("keydown", event => {
      if (event.key === "Escape" || (event.key === "Enter" && (event.ctrlKey || event.metaKey))) {
        event.preventDefault();
        event.stopPropagation();
        finish();
      }
    });
    card.addEventListener("pointerdown", event => {
      if (!panel.contains(event.target) && !event.target.closest(".dialog-note-row")) finish();
    });
    const observer = new ResizeObserver(() => {
      if (editing) place(panel, editing.range);
    });
    observer.observe(card);
    dialogs.set(card, { entries, surfaces, offer });
    if (!listening) {
      listening = true;
      document.addEventListener("selectionchange", selectionChanged);
    }
  }

  function submission(trigger) {
    const card = approvalContainer(trigger);
    if (card.frozenAnswers) {
      const frozen = card.frozenAnswers;
      return frozen.comments ? { ...frozen, dialogId: card.dataset.approvalId } : frozen;
    }
    const answers = collectAnswers(trigger);
    const entries = dialogs.get(card)?.entries.filter(entry => entry.input.value.trim()) ?? [];
    if (!entries.length) return answers;
    answers.dialogId = card.dataset.approvalId;
    answers.commentSurfaces = {};
    answers.comments = entries.map(({ surface, start, end, quote, original, range, input }) => {
      const part = surface.dataset.dialogPart;
      if (!range || range.toString() !== original.slice(start, end)) {
        throw new Error(window.AgentHubInterfaceLanguage?.text("chat.approval.commentSelectionChanged")
          ?? "Выделенный фрагмент изменился. Выдели его заново.");
      }
      answers.commentSurfaces[part] = original;
      return { part, start, end, quote, comment: input.value.trim() };
    });
    return answers;
  }

  function collectAnswers(trigger) {
    const answers = {};
    const approval = approvalContainer(trigger);
    for (const field of approval?.querySelectorAll?.("[data-approval-question]") ?? []) {
      const id = String(field?.dataset?.approvalQuestion ?? "").trim();
      if (!id) continue;
      const selected = field.querySelector?.("input[type='radio']:checked");
      const other = field.querySelector?.("[data-approval-other]")?.value?.trim() ?? "";
      const useChoice = selected && (!other || field.closest?.(".approval-dialog"));
      answers[id] = [useChoice ? selected.value : other].filter(Boolean);
      if (approval.dataset?.asyncQuestion && answers[id].length) {
        answers.optionIndexes ??= {};
        answers.optionIndexes[id] = useChoice ? Number(selected.dataset.choiceIndex) : null;
      }
    }
    return answers;
  }

  function approvalOptions(approval = {}) {
    if (approval.kind === "async-user-input") {
      return approval.state === "dispatching" ? [] : [
        { id: "decline", labelKey: approval.dialog ? "chat.approval.closeDialog" : "chat.approval.closeQuestion", kind: "danger" },
      ];
    }
    if (approval.kind === "user-input") {
      return [{ id: "decline", labelKey: "common.cancelAction", kind: "danger" }];
    }
    const url = String(approval.url ?? "").trim();
    return [
      ...(url
        ? [{ id: "once", labelKey: "chat.approval.openContinue", kind: "primary", href: url }]
        : approval.canAccept === false
          ? []
          : [{ id: "once", labelKey: "chat.approval.allow", kind: "primary" }]),
      ...(approval.canAllowSession === false ? [] : [{ id: "session", labelKey: "chat.approval.session" }]),
      { id: "decline", labelKey: "chat.approval.decline", kind: "danger" },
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
      kind: approval.kind ?? null,
      text: approval.text ?? approval.preview ?? approval.reason ?? "",
      questions: Array.isArray(approval.questions) ? approval.questions : null,
      ...(approval.dialog ? { dialog: approval.dialog } : {}),
      state: approval.state ?? null,
      answers: approval.answers ?? null,
      options: approvalOptions(approval),
    }));
  }

  // A Stream owns its pending questions even while another Stream is visible.
  // Removed or replaced questions no longer retain a form.
  const questionCards = new WeakMap();
  function reconcileApprovals(container, approvals, render) {
    const nodes = approvals.map(approval => {
      if (!questionCards.has(approval)) questionCards.set(approval, render(approval));
      return questionCards.get(approval);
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
    if (listening) {
      if (activeSelection && !activeSelection.button.isConnected) {
        activeSelection.button.remove();
        activeSelection = null;
      }
      paintComments();
    }
  }

  window.AgentHubApprovalForm = Object.freeze({
    dialogView, questionHeader, foldQuestionTitle, approvalContainer, approvalOptions, collectAnswers, approvalsForTask, reconcileApprovals,
    attachDialog, answeredCard, selectedOptionIndex, submission,
  });
})();
