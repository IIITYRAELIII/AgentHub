(() => {
  "use strict";

  const scopeLabels = { folder: "Папка", workspace: "Воркспейс", stream: "Поток" };
  const providerLabels = { codex: "Codex", claude: "Claude", opencode: "OpenCode" };
  const scopeKey = scope => `${scope.scopeType}:${scope.id}`;
  const inputText = value => String(value ?? "").replace(/\r\n?/gu, "\n");

  function create(view, request, errorMessage = error => error.message) {
    const get = selector => view.querySelector(selector);
    const doc = view.ownerDocument;
    const status = get("[data-context-status]");
    const search = get("[data-context-search]");
    const targets = get("[data-context-targets]");
    const targetCard = get("[data-context-target-card]");
    const previewTarget = get("[data-context-preview-target]");
    const ownForm = get("[data-context-own]");
    const ownContent = ownForm.elements.content;
    const links = get("[data-context-links]");
    const linkForm = get("[data-context-link]");
    const library = get("[data-context-library]");
    const sharedCard = get("[data-context-shared-card]");
    const sharedForm = get("[data-context-shared]");
    const previewStream = get("[data-context-preview-stream]");
    const previewNote = get("[data-context-preview-note]");
    const previewOutput = get("[data-context-preview-output]");
    const sections = [...view.querySelectorAll("[data-context-section]")];
    const panels = [...view.querySelectorAll("[data-context-panel]")];
    const ownDrafts = new Map();
    const sharedDrafts = new Map();
    let catalog = null;
    let scopes = [];
    let section = "scopes";
    let target = null;
    let shared = null;
    let saving = false;
    let targetVisit = 0;
    let sharedVisit = 0;
    let previewVisit = 0;
    let catalogVisit = 0;

    function node(tag, text = "") {
      const element = doc.createElement(tag);
      element.textContent = text;
      return element;
    }

    function button(text, open, className = "") {
      const element = node("button", text);
      element.type = "button";
      element.className = className;
      element.addEventListener("click", open);
      return element;
    }

    function showSection(next) {
      section = next;
      for (const panel of panels) panel.hidden = !catalog || panel.dataset.contextPanel !== next;
      for (const tab of sections) {
        const selected = tab.dataset.contextSection === next;
        tab.setAttribute("aria-pressed", String(selected));
        tab.classList.toggle("ghost", !selected);
        tab.disabled = !catalog;
      }
    }

    function selectSection(next) {
      showSection(next);
      status.textContent = "";
      if (next === "preview") void refreshPreview();
    }

    function renderTargets() {
      const query = search.value.trim().toLocaleLowerCase("ru");
      const list = scopes.filter(scope => `${scope.path} ${scopeLabels[scope.scopeType]}`
        .toLocaleLowerCase("ru").includes(query));
      targets.replaceChildren(...list.map(scope => {
        const item = button(scope.name, () => void openTarget(scope));
        item.append(node("small", [scopeLabels[scope.scopeType], scope.parentPath, scope.archived ? "архив" : ""]
          .filter(Boolean).join(" · ")));
        if (target?.scopeType === scope.scopeType && target.id === scope.id) item.setAttribute("aria-current", "true");
        return item;
      }));
      if (catalog && !list.length) targets.append(node("p", "Объекты не найдены."));
    }

    function renderLibrary() {
      library.replaceChildren(...(catalog?.rules ?? []).map(rule => {
        const item = button(rule.name, () => void openShared(rule.id));
        if (shared?.id === rule.id) item.setAttribute("aria-current", "true");
        return item;
      }));
      if (catalog && !catalog.rules.length) library.append(node("p", "Общих правил пока нет."));
    }

    function option(value, label) {
      const element = node("option", label);
      element.value = value;
      return element;
    }

    async function loadCatalog() {
      const visit = ++catalogVisit;
      const data = await request("read-context-rules");
      if (visit !== catalogVisit) return false;
      catalog = data;
      const roots = new Map();
      const workspaces = new Map();
      for (const folder of data.folders) {
        roots.set(folder.id, { ...folder, scopeType: "folder", path: folder.name, children: [] });
      }
      const unfiled = [];
      for (const workspace of data.workspaces) {
        const folder = roots.get(workspace.folderId);
        const child = { ...workspace, scopeType: "workspace", parentPath: folder?.path,
          path: [folder?.path, workspace.name].filter(Boolean).join(" / "), children: [] };
        workspaces.set(child.id, child);
        (folder?.children ?? unfiled).push(child);
      }
      for (const stream of data.streams) {
        const parent = workspaces.get(stream.workspaceId);
        parent.children.push({ ...stream, scopeType: "stream", parentPath: parent.path,
          path: `${parent.path} / ${stream.name}`, archived: stream.archived || parent.archived });
      }
      const withStreams = entries => entries.flatMap(entry => [entry, ...entry.children]);
      scopes = [...Array.from(roots.values()).flatMap(folder => [folder, ...withStreams(folder.children)]), ...withStreams(unfiled)];
      renderTargets();
      renderLibrary();
      const previous = previewStream.value;
      previewStream.replaceChildren(option("", "Выбери поток"), ...scopes
        .filter(scope => scope.scopeType === "stream")
        .map(scope => option(scope.id, scope.archived ? `${scope.path} (архив)` : scope.path)));
      if (scopes.some(scope => scope.scopeType === "stream" && scope.id === previous)) previewStream.value = previous;
      previewStream.disabled = previewStream.options.length === 1;
      return true;
    }

    function syncButtons() {
      const own = target && ownDrafts.get(scopeKey(target));
      ownForm.querySelector('[type="submit"]').disabled = saving || !own || own.value === inputText(own.content);
      sharedForm.querySelector('[type="submit"]').disabled = saving || !shared;
      linkForm.querySelector('[type="submit"]').disabled = saving || !linkForm.elements.ruleId.value;
      for (const remove of links.querySelectorAll("[data-context-detach]")) remove.disabled = saving;
    }

    function ruleName(rule) {
      return button(rule.name, () => void openShared(rule.id), "context-rules-rule-name");
    }

    function renderLinkedRules(parent, rules, detachable) {
      parent.replaceChildren(...rules.map(rule => {
        const item = node("li");
        item.append(ruleName(rule));
        if (detachable) {
          const remove = button("Отключить", () => void saveLink(rule.id, false), "chip-button ghost");
          remove.setAttribute("aria-label", `Отключить правило ${rule.name}`);
          remove.setAttribute("data-context-detach", "");
          item.append(remove);
        }
        return item;
      }));
      if (!rules.length) parent.append(node("li", "Подключённых правил нет."));
    }

    async function openTarget(scope, { discard = false, preserveStatus = false } = {}) {
      const visit = ++targetVisit;
      const key = scopeKey(scope);
      if (discard) ownDrafts.delete(key);
      target = scope;
      targetCard.hidden = true;
      if (!preserveStatus) status.textContent = "Загрузка правил…";
      renderTargets();
      try {
        const result = await request("read-context-rules", { scopeType: scope.scopeType, scopeId: scope.id });
        if (visit !== targetVisit) return;
        target = result.target;
        const stored = target.own;
        const savedDraft = ownDrafts.get(key);
        const draft = savedDraft && savedDraft.value !== inputText(savedDraft.content) ? savedDraft : {
          revision: stored?.revision ?? 0, content: stored?.content ?? "", value: inputText(stored?.content),
        };
        ownDrafts.set(key, draft);
        get("[data-context-target-title]").textContent = `${scopeLabels[target.scopeType]} · ${target.name}`;
        previewTarget.hidden = target.scopeType !== "stream";
        ownContent.value = draft.value;
        renderLinkedRules(links, target.links, true);
        const attached = new Set(target.links.map(rule => rule.id));
        const available = catalog.rules.filter(rule => !attached.has(rule.id));
        linkForm.elements.ruleId.replaceChildren(option("", "Выбери правило"), ...available.map(rule => option(rule.id, rule.name)));
        linkForm.hidden = !available.length;
        const inherited = get("[data-context-inherited]");
        inherited.replaceChildren();
        if (result.inherited.length) inherited.append(node("h3", "Унаследованные правила"));
        for (const parent of result.inherited) {
          const details = node("details");
          details.className = "context-rules-inherited";
          details.append(node("summary", `${scopeLabels[parent.scopeType]} · ${parent.name}`));
          if (parent.own?.content) {
            const text = node("pre", parent.own.content);
            text.className = "context-rules-output";
            details.append(text);
          }
          const parentLinks = node("ul");
          parentLinks.className = "context-rules-list";
          renderLinkedRules(parentLinks, parent.links, false);
          details.append(parentLinks);
          inherited.append(details);
        }
        targetCard.hidden = false;
        syncButtons();
        if (!preserveStatus) status.textContent = "";
      } catch (error) {
        if (visit === targetVisit) status.textContent = errorMessage(error);
      }
    }

    async function openShared(id, { discard = false } = {}) {
      const visit = ++sharedVisit;
      selectSection("library");
      if (discard) sharedDrafts.delete(id);
      shared = null;
      sharedCard.hidden = true;
      renderLibrary();
      try {
        const savedDraft = sharedDrafts.get(id);
        const draft = savedDraft && (savedDraft.name !== savedDraft.savedName || savedDraft.value !== inputText(savedDraft.content))
          ? savedDraft : null;
        const stored = draft ? null : await request("read-context-rules", { ruleId: id });
        if (visit !== sharedVisit) return;
        showShared(draft ?? { ...stored, savedName: stored.name, value: inputText(stored.content) });
      } catch (error) {
        if (visit === sharedVisit) status.textContent = errorMessage(error);
      }
    }

    function showShared(draft) {
      shared = draft;
      sharedDrafts.set(draft.id, draft);
      sharedForm.elements.name.value = draft.name;
      sharedForm.elements.content.value = draft.value;
      sharedForm.querySelector("[data-context-discard]").hidden = draft.revision === 0;
      get("[data-context-shared-title]").textContent = draft.revision ? "Правило" : "Новое правило";
      sharedCard.hidden = false;
      renderLibrary();
      syncButtons();
    }

    async function save(params, onSaved) {
      if (saving) return;
      saving = true;
      syncButtons();
      status.textContent = "Сохранение…";
      let committed = false;
      try {
        const result = await request("save-context-rules", params);
        committed = true;
        await onSaved(result);
        if (section === "preview") await refreshPreview();
        else status.textContent = "Сохранено.";
      } catch (error) {
        status.textContent = committed ? `Сохранено. ${errorMessage(error)}` : errorMessage(error);
      } finally {
        saving = false;
        syncButtons();
      }
    }

    async function saveLink(ruleId, enabled) {
      const scope = target;
      await save({ kind: "link", scopeType: scope.scopeType, scopeId: scope.id, ruleId, enabled }, async () => {
        if (scopeKey(target) === scopeKey(scope)) await openTarget(scope, { preserveStatus: true });
      });
    }

    async function refreshPreview() {
      const visit = ++previewVisit;
      const id = previewStream.value;
      previewOutput.hidden = true;
      previewNote.hidden = true;
      previewOutput.textContent = "";
      if (!id) {
        status.textContent = "";
        return;
      }
      status.textContent = "Сборка контекста…";
      try {
        const result = await request("preview-context-rules", { streamId: id });
        if (visit !== previewVisit || section !== "preview") return;
        previewOutput.textContent = result.content;
        previewOutput.hidden = false;
        previewNote.textContent = `${providerLabels[result.provider] ?? result.provider} · Текст правил Hub. Служебные данные хода добавляются при отправке. AGENTS.md хранится отдельно как файл рабочего каталога.`;
        previewNote.hidden = false;
        status.textContent = "";
      } catch (error) {
        if (visit === previewVisit && section === "preview") status.textContent = errorMessage(error);
      }
    }

    for (const tab of sections) {
      tab.addEventListener("click", () => selectSection(tab.dataset.contextSection));
    }
    search.addEventListener("input", renderTargets);
    ownContent.addEventListener("input", () => {
      ownDrafts.get(scopeKey(target)).value = ownContent.value;
      syncButtons();
    });
    ownForm.querySelector("[data-context-discard]").addEventListener("click", () => void openTarget(target, { discard: true }));
    ownForm.addEventListener("submit", event => {
      event.preventDefault();
      const scope = target;
      const key = scopeKey(scope);
      const draft = ownDrafts.get(key);
      const content = ownContent.value;
      void save({ kind: "own", scopeType: scope.scopeType, scopeId: scope.id, content, expectedRevision: draft.revision },
        result => {
          draft.revision = result.revision;
          draft.content = content;
        });
    });
    linkForm.elements.ruleId.addEventListener("change", syncButtons);
    linkForm.addEventListener("submit", event => {
      event.preventDefault();
      if (linkForm.elements.ruleId.value) void saveLink(linkForm.elements.ruleId.value, true);
    });
    get("[data-context-new-rule]").addEventListener("click", () => {
      sharedVisit++;
      showShared({ id: crypto.randomUUID(), revision: 0, name: "", content: "", value: "" });
      sharedForm.elements.name.focus();
    });
    sharedForm.addEventListener("input", () => {
      shared.name = sharedForm.elements.name.value;
      shared.value = sharedForm.elements.content.value;
    });
    sharedForm.querySelector("[data-context-discard]").addEventListener("click", () => void openShared(shared.id, { discard: true }));
    sharedForm.addEventListener("submit", event => {
      event.preventDefault();
      const draft = shared;
      const name = draft.name.trim();
      const content = draft.value === inputText(draft.content) ? draft.content : draft.value;
      void save({ kind: "shared", ruleId: draft.id, name, content, expectedRevision: draft.revision }, async result => {
        draft.revision = result.revision;
        draft.content = content;
        draft.savedName = name;
        if (shared === draft) {
          if (draft.name.trim() === name) draft.name = sharedForm.elements.name.value = name;
          get("[data-context-shared-title]").textContent = "Правило";
          sharedForm.querySelector("[data-context-discard]").hidden = false;
        }
        await loadCatalog();
        if (target) await openTarget(target, { preserveStatus: true });
      });
    });
    previewStream.addEventListener("change", () => {
      if (section === "preview") void refreshPreview();
    });
    get("[data-context-reload-preview]").addEventListener("click", () => void refreshPreview());
    previewTarget.addEventListener("click", () => {
      previewStream.value = target.id;
      previewStream.dispatchEvent(new Event("change", { bubbles: true }));
      selectSection("preview");
    });

    return {
      async activate() {
        status.textContent = "Загрузка списка…";
        try {
          if (!await loadCatalog()) return;
          showSection(section);
          if (section === "preview") await refreshPreview();
          else if (target && section === "scopes") await openTarget(target);
          else status.textContent = "";
        } catch (error) {
          catalog = null;
          showSection(section);
          status.textContent = errorMessage(error);
        }
      },
      refreshPreview() {
        if (section === "preview") void refreshPreview();
      },
    };
  }

  window.AgentHubContextRules = { create };
})();
