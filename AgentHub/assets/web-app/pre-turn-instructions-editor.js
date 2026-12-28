"use strict";

(() => {
  const DEFAULT_MAXIMUM_BYTES = 32 * 1024;

  function utf8Bytes(value, TextEncoderImpl = TextEncoder) {
    return new TextEncoderImpl().encode(String(value ?? "")).byteLength;
  }

  function editorState({ content = "", savedContent = "", maximumBytes = DEFAULT_MAXIMUM_BYTES } = {}) {
    const bytes = utf8Bytes(content);
    const changed = content !== savedContent;
    return {
      bytes,
      changed,
      tooLarge: bytes > maximumBytes,
      saveDisabled: !changed || bytes > maximumBytes,
    };
  }

  function dispatch(type, detail = {}) {
    document.dispatchEvent(new CustomEvent(type, { detail }));
  }

  const guide = document.querySelector("[data-agent-hub-guide]");
  const guideSections = guide?.querySelector("[data-agent-hub-guide-sections]");
  const guideStatus = guide?.querySelector("[data-agent-hub-guide-status]");
  const globalEditor = document.querySelector("[data-global-pre-turn-editor]");
  const globalInput = globalEditor?.querySelector("[data-global-pre-turn-input]");
  const globalSave = globalEditor?.querySelector("[data-global-pre-turn-save]");
  const globalDiscard = globalEditor?.querySelector("[data-global-pre-turn-discard]");
  const globalStatus = globalEditor?.querySelector("[data-global-pre-turn-status]");
  let savedContent = "";
  let maximumBytes = DEFAULT_MAXIMUM_BYTES;
  let loaded = false;
  let loading = false;
  let guideEditable = false;
  let guideVisit = 0;
  let readingGuide = false;
  let savingGuideSection = false;
  let refreshGuideAfterSave = false;

  function setGuideSections(sections, { editable = guideEditable } = {}) {
    guideEditable = editable;
    if (!guideSections) return;
    const existing = new Map([...guideSections.children].map(row => [row.dataset.guideSection, row]));
    const rows = sections.map(section => {
      let row = existing.get(section.id);
      if (!row) {
        row = document.createElement("div");
        row.className = "context-guide-section";
        row.dataset.guideSection = section.id;
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = section.title;
        const content = document.createElement("pre");
        content.className = "context-rules-output";
        content.textContent = section.content;
        details.append(summary, content);
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.setAttribute("role", "switch");
        toggle.setAttribute("aria-label", section.title);
        toggle.dataset.guideSectionToggle = section.id;
        row.append(details, toggle);
      }
      const toggle = row.querySelector("input");
      toggle.defaultChecked = section.enabled;
      toggle.checked = section.enabled;
      toggle.disabled = !guideEditable;
      row.toggleAttribute("data-section-disabled", !section.enabled);
      return row;
    });
    if (rows.length !== existing.size || rows.some((row, index) => guideSections.children[index] !== row)) {
      guideSections.replaceChildren(...rows);
    }
    window.AgentHubInterfaceLanguage.bind(guideStatus, null);
    guideStatus.textContent = "";
    guideStatus.removeAttribute("data-error");
  }

  function setGuideError(message) {
    for (const toggle of guideSections?.querySelectorAll("input") ?? []) {
      toggle.checked = toggle.defaultChecked;
      toggle.disabled = !guideEditable;
    }
    if (guideStatus) {
      window.AgentHubInterfaceLanguage.bind(guideStatus, null);
      guideStatus.textContent = message;
      guideStatus.setAttribute("data-error", "");
    }
  }

  function beginGuideRead() {
    if (savingGuideSection) {
      refreshGuideAfterSave = true;
      return;
    }
    readingGuide = true;
    for (const toggle of guideSections.querySelectorAll("input")) toggle.disabled = true;
    window.AgentHubInterfaceLanguage.bind(guideStatus, "common.loading");
    guideStatus.removeAttribute("data-error");
    dispatch("agenthub:pre-turn-instructions-read", { guideVisit: ++guideVisit });
  }

  function finishGuideRead(visit, { snapshot, error }) {
    if (visit !== guideVisit) return;
    readingGuide = false;
    if (snapshot) {
      setGuideSections(snapshot.guideSections ?? [], { editable: snapshot.canEditGuide === true });
    } else {
      guideEditable = false;
      setGuideError(error);
    }
  }

  function finishGuideSave({ sections, error }) {
    savingGuideSection = false;
    if (sections) setGuideSections(sections);
    else setGuideError(error);
    const refresh = refreshGuideAfterSave;
    refreshGuideAfterSave = false;
    if (refresh && guide.open) beginGuideRead();
  }

  function renderGlobal() {
    if (!globalInput || !globalSave || !globalDiscard || !globalStatus) return;
    const state = editorState({ content: globalInput.value, savedContent, maximumBytes });
    globalSave.disabled = globalInput.disabled || state.saveDisabled;
    globalDiscard.disabled = globalInput.disabled || !state.changed;
    const language = window.AgentHubInterfaceLanguage;
    const key = state.tooLarge ? "context.instructions.overLimit"
      : state.changed ? "context.instructions.bytesChanged" : "context.instructions.bytes";
    language.bind(globalStatus, () => language.text(key, {
      bytes: language.formatNumber(state.bytes),
      limit: language.formatNumber(maximumBytes),
    }));
    globalStatus.toggleAttribute("data-error", state.tooLarge);
  }

  function setLoading(value) {
    loading = Boolean(value);
    const isLoading = loading;
    if (globalInput) globalInput.disabled = isLoading || !loaded;
    if (isLoading) {
      if (globalStatus) window.AgentHubInterfaceLanguage.bind(globalStatus, "common.loading");
    } else {
      renderGlobal();
    }
  }

  function setGlobalDocument(documentValue = {}) {
    loading = false;
    if (globalInput) {
      savedContent = String(documentValue.content ?? "");
      maximumBytes = Math.max(1, Number(documentValue.maximumBytes) || DEFAULT_MAXIMUM_BYTES);
      globalInput.value = savedContent;
      globalInput.disabled = false;
    }
    loaded = true;
    renderGlobal();
  }

  function setError(message) {
    loading = false;
    if (globalStatus) {
      window.AgentHubInterfaceLanguage.bind(globalStatus, message == null
        ? "context.instructions.loadFailed" : () => String(message));
      globalStatus.setAttribute("data-error", "");
    }
    if (globalInput) globalInput.disabled = !loaded;
  }

  function requestSnapshot() {
    if (loaded || loading) return;
    setLoading(true);
    dispatch("agenthub:pre-turn-instructions-read");
  }

  guide?.addEventListener("toggle", () => { if (guide.open) beginGuideRead(); });
  guideSections?.addEventListener("change", event => {
    const toggle = event.target;
    if (!toggle.dataset.guideSectionToggle || readingGuide || savingGuideSection || !guideEditable) return;
    savingGuideSection = true;
    for (const input of guideSections.querySelectorAll("input")) input.disabled = true;
    window.AgentHubInterfaceLanguage.bind(guideStatus, "common.saving");
    dispatch("agenthub:hub-guide-section-update", { id: toggle.dataset.guideSectionToggle, enabled: toggle.checked });
  });
  globalEditor?.addEventListener("toggle", () => { if (globalEditor.open) requestSnapshot(); });
  globalInput?.addEventListener("input", renderGlobal);
  globalDiscard?.addEventListener("click", () => {
    globalInput.value = savedContent;
    renderGlobal();
  });
  globalSave?.addEventListener("click", () => {
    const state = editorState({ content: globalInput.value, savedContent, maximumBytes });
    if (state.saveDisabled) return renderGlobal();
    setLoading(true);
    dispatch("agenthub:global-pre-turn-update", { content: globalInput.value });
  });

  window.AgentHubPreTurnInstructionsEditor = {
    DEFAULT_MAXIMUM_BYTES,
    editorState,
    finishGuideRead,
    finishGuideSave,
    setError,
    setGlobalDocument,
    utf8Bytes,
  };
})();
