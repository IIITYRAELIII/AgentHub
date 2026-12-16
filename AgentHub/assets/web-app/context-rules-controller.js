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
    const policies = get("[data-context-policies]");
    const linkForm = get("[data-context-link]");
    const library = get("[data-context-library]");
    const sharedCard = get("[data-context-shared-card]");
    const sharedForm = get("[data-context-shared]");
    const restoreRule = sharedForm.querySelector("[data-context-restore]");
    const scopeConfirm = get("[data-context-scope-confirm]");
    const { workspaceOnly, streamOnly } = sharedForm.elements;
    const librarySection = get("[data-context-library-section]");
    const previewWorkspace = get("[data-context-preview-workspace]");
    const previewStream = get("[data-context-preview-stream]");
    const previewNote = get("[data-context-preview-note]");
    const previewOutput = get("[data-context-preview-output]");
    const sections = [...view.querySelectorAll("[data-context-section]")];
    const panels = [...view.querySelectorAll("[data-context-panel]")];
    const editorContents = [...view.querySelectorAll("[data-context-editor-content]")];
    const ownDrafts = new Map();
    const sharedDrafts = new Map();
    const expandedBranches = new Map();
    let catalog = null;
    let scopeRoots = [];
    let section = "edit";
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
      for (const panel of panels) panel.hidden = panel.dataset.contextPanel !== next;
      for (const content of editorContents) content.hidden = !catalog;
      for (const tab of sections) {
        const selected = tab.dataset.contextSection === next;
        tab.setAttribute("aria-pressed", String(selected));
        tab.classList.toggle("ghost", !selected);
      }
    }

    function selectSection(next) {
      showSection(next);
      status.textContent = "";
      if (next === "preview") void refreshPreview();
    }

    function renderTargets() {
      const query = search.value.trim().toLocaleLowerCase("ru");
      function branch(scope) {
        const children = (scope.children ?? []).map(branch).filter(Boolean);
        const matches = `${scope.path} ${scopeLabels[scope.scopeType]}`.toLocaleLowerCase("ru").includes(query);
        if (!matches && !children.length) return null;
        const entry = node("li");
        const row = node("div");
        row.className = "context-rules-tree-row";
        const select = button(scope.name, () => void openTarget(scope), "context-rules-tree-select");
        select.append(node("small", [scopeLabels[scope.scopeType], scope.archived ? "архив" : ""].filter(Boolean).join(" · ")));
        const key = scopeKey(scope);
        if (target && scopeKey(target) === key) select.setAttribute("aria-current", "true");
        if (children.length) {
          const nested = node("ul");
          nested.append(...children);
          const toggle = button("", () => {
            setExpanded(nested.hidden);
            expandedBranches.set(key, !nested.hidden);
          }, "context-rules-tree-toggle");
          function setExpanded(expanded) {
            nested.hidden = !expanded;
            toggle.setAttribute("aria-expanded", String(expanded));
            toggle.setAttribute("aria-label", `${expanded ? "Свернуть" : "Развернуть"} ${scope.name}`);
            toggle.textContent = expanded ? "▾" : "▸";
          }
          setExpanded(Boolean(query) || (expandedBranches.get(key) ?? scope.scopeType === "folder"));
          row.append(toggle);
          entry.append(row, nested);
        } else entry.append(row);
        row.append(select);
        return entry;
      }
      const list = node("ul");
      list.append(...scopeRoots.map(branch).filter(Boolean));
      targets.replaceChildren(list.childElementCount ? list : node("p", "Объекты не найдены."));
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
        const child = { ...workspace, scopeType: "workspace",
          path: [folder?.path, workspace.name].filter(Boolean).join(" / "), children: [] };
        workspaces.set(child.id, child);
        (folder?.children ?? unfiled).push(child);
      }
      for (const stream of data.streams) {
        const parent = workspaces.get(stream.workspaceId);
        parent.children.push({ ...stream, scopeType: "stream",
          path: `${parent.path} / ${stream.name}`, archived: stream.archived || parent.archived });
      }
      scopeRoots = [...roots.values(), ...unfiled];
      renderTargets();
      renderLibrary();
      const previousWorkspace = previewWorkspace.value;
      const previousStream = previewStream.value;
      previewWorkspace.replaceChildren(option("", "Выбери воркспейс"), ...Array.from(workspaces.values(), workspace =>
        option(workspace.id, workspace.archived ? `${workspace.path} (архив)` : workspace.path)));
      if (workspaces.has(previousWorkspace)) previewWorkspace.value = previousWorkspace;
      previewWorkspace.disabled = !workspaces.size;
      renderPreviewStreams(previousStream);
      return true;
    }

    function renderPreviewStreams(previous = "") {
      const workspaceId = previewWorkspace.value;
      const streams = catalog?.streams.filter(stream => stream.workspaceId === workspaceId) ?? [];
      const workspaceArchived = catalog?.workspaces.find(workspace => workspace.id === workspaceId)?.archived;
      previewStream.replaceChildren(option("", workspaceId ? "Выбери поток" : "Сначала выбери воркспейс"),
        ...streams.map(stream => option(stream.id, stream.archived || workspaceArchived ? `${stream.name} (архив)` : stream.name)));
      if (streams.some(stream => stream.id === previous)) previewStream.value = previous;
      previewStream.disabled = previewStream.options.length === 1;
    }

    function syncButtons() {
      const own = target && ownDrafts.get(scopeKey(target));
      ownForm.querySelector('[type="submit"]').disabled = saving || !own || own.value === inputText(own.content);
      sharedForm.querySelector('[type="submit"]').disabled = saving || !shared;
      restoreRule.disabled = saving;
      for (const input of [workspaceOnly, streamOnly]) input.disabled = saving || shared?.scopeLocked === true;
      for (const input of policies.querySelectorAll("input")) input.disabled = saving || input.dataset.locked === "true";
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
        const toggle = ruleSwitch(doc, rule.name, true, !detachable, input => {
          void saveLink(rule.id, input.checked).finally(() => { input.checked = true; });
        }, false);
        if (detachable) toggle.querySelector("input").setAttribute("data-context-detach", "");
        else toggle.title = "Унаследовано";
        item.append(toggle);
        return item;
      }));
      if (!rules.length) parent.append(node("li", "Подключённых правил нет."));
    }

    function renderPolicies(target) {
      policies.replaceChildren(...(target.policies ?? []).map(rule => {
        const label = ruleSwitch(doc, rule.name, rule.enabled, rule.locked,
          toggle => void saveLink(rule.id, toggle.checked));
        if (rule.inherited) label.title = "Унаследовано";
        return label;
      }));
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
        const ancestorLinks = new Set(result.inherited.flatMap(parent => parent.links.map(rule => rule.id)));
        renderLinkedRules(links, target.links.filter(rule => !ancestorLinks.has(rule.id)), true);
        renderPolicies(target);
        const attached = new Set(target.links.map(rule => rule.id));
        const available = catalog.rules.filter(rule => !rule.predefined && !attached.has(rule.id) && !ancestorLinks.has(rule.id)
          && (!rule.scope || rule.scope === "all" || (rule.scope === "stream") === (target.scopeType === "stream")));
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
      if (!librarySection.open) {
        librarySection.open = true;
        librarySection.scrollIntoView({ block: "nearest" });
      }
      if (discard) sharedDrafts.delete(id);
      shared = null;
      sharedCard.hidden = true;
      renderLibrary();
      try {
        const savedDraft = sharedDrafts.get(id);
        const draft = savedDraft && (savedDraft.name !== savedDraft.savedName || savedDraft.value !== inputText(savedDraft.content)
          || savedDraft.scope !== savedDraft.savedScope)
          ? savedDraft : null;
        const stored = draft ? null : await request("read-context-rules", { ruleId: id });
        if (visit !== sharedVisit) return;
        showShared(draft ?? { ...stored, savedName: stored.name, value: inputText(stored.content), savedScope: stored.scope });
      } catch (error) {
        if (visit === sharedVisit) status.textContent = errorMessage(error);
      }
    }

    function showShared(draft) {
      shared = draft;
      sharedDrafts.set(draft.id, draft);
      sharedForm.elements.name.value = draft.name;
      sharedForm.elements.content.value = draft.value;
      workspaceOnly.checked = draft.scope === "workspace";
      streamOnly.checked = draft.scope === "stream";
      sharedForm.querySelector("[data-context-discard]").hidden = draft.revision === 0;
      restoreRule.hidden = !draft.predefined;
      get("[data-context-shared-title]").textContent = draft.revision ? "Правило" : "Новое правило";
      sharedCard.hidden = false;
      renderLibrary();
      syncButtons();
    }

    function confirmScopeChange(paths) {
      scopeConfirm.querySelector("[data-context-scope-conflicts]").replaceChildren(...paths.map(path =>
        node("li", `${scopeLabels[path.at(-1).scopeType]} · ${path.map(item => item.name).join(" / ")}`)));
      scopeConfirm.returnValue = "";
      scopeConfirm.showModal();
      return new Promise(resolve => scopeConfirm.addEventListener("close", () => resolve(scopeConfirm.returnValue === "detach"), { once: true }));
    }

    async function save(params, onSaved, onCancel) {
      if (saving) return;
      saving = true;
      syncButtons();
      status.textContent = "Сохранение…";
      let committed = false;
      try {
        let result = await request("save-context-rules", params);
        while (result.conflicts?.length) {
          if (!await confirmScopeChange(result.conflicts)) {
            onCancel?.();
            status.textContent = "";
            return;
          }
          result = await request("save-context-rules", { ...params, confirmation: result.confirmation });
        }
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
      if (scopeKey(target) === scopeKey(scope)) renderPolicies(target);
      syncButtons();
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
      showShared({ id: crypto.randomUUID(), revision: 0, name: "", content: "", value: "", scope: "all", savedScope: "all" });
      sharedForm.elements.name.focus();
    });
    sharedForm.addEventListener("input", () => {
      shared.name = sharedForm.elements.name.value;
      shared.value = sharedForm.elements.content.value;
    });
    sharedForm.querySelector("[data-context-discard]").addEventListener("click", () => void openShared(shared.id, { discard: true }));
    for (const [input, other, scope] of [[workspaceOnly, streamOnly, "workspace"], [streamOnly, workspaceOnly, "stream"]]) {
      input.addEventListener("change", () => {
        if (input.checked) other.checked = false;
        shared.scope = input.checked ? scope : "all";
      });
    }
    function saveShared(restore = false) {
      const draft = shared;
      const name = draft.name.trim();
      const content = draft.value === inputText(draft.content) ? draft.content : draft.value;
      const scope = draft.scope;
      void save({ kind: "shared", ruleId: draft.id, name, content, scope, restore, expectedRevision: draft.revision }, async result => {
        if (restore) {
          sharedDrafts.delete(draft.id);
          if (shared === draft) await openShared(draft.id, { discard: true });
        }
        draft.revision = result.revision;
        draft.content = content;
        draft.savedName = name;
        draft.savedScope = scope;
        if (shared === draft) {
          if (draft.name.trim() === name) draft.name = sharedForm.elements.name.value = name;
          get("[data-context-shared-title]").textContent = "Правило";
          sharedForm.querySelector("[data-context-discard]").hidden = false;
        }
        await loadCatalog();
        if (target) await openTarget(target, { preserveStatus: true });
      }, () => {
        if (shared !== draft) return;
        draft.scope = draft.savedScope;
        workspaceOnly.checked = draft.scope === "workspace";
        streamOnly.checked = draft.scope === "stream";
      });
    }
    sharedForm.addEventListener("submit", event => {
      event.preventDefault();
      saveShared();
    });
    restoreRule.addEventListener("click", () => saveShared(true));
    previewWorkspace.addEventListener("change", () => {
      renderPreviewStreams();
      if (section === "preview") void refreshPreview();
    });
    previewStream.addEventListener("change", () => {
      if (section === "preview") void refreshPreview();
    });
    get("[data-context-reload-preview]").addEventListener("click", () => void refreshPreview());
    previewTarget.addEventListener("click", () => {
      const stream = catalog?.streams.find(item => item.id === target.id);
      if (!stream) return;
      previewWorkspace.value = stream.workspaceId;
      previewWorkspace.dispatchEvent(new Event("change", { bubbles: true }));
      renderPreviewStreams(stream.id);
      selectSection("preview");
    });

    return {
      async activate() {
        status.textContent = "Загрузка списка…";
        try {
          if (!await loadCatalog()) return;
          showSection(section);
          if (section === "preview") await refreshPreview();
          else if (target && section === "edit") await openTarget(target);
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

  function ruleSwitch(doc, name, enabled, locked, change, showName = true) {
    const label = doc.createElement("label");
    label.className = "setting-switch";
    const toggle = doc.createElement("input");
    toggle.type = "checkbox";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", name);
    toggle.checked = enabled;
    toggle.disabled = locked;
    toggle.dataset.locked = String(locked);
    if (change) toggle.addEventListener("change", () => change(toggle));
    label.append(toggle);
    if (showName) {
      const text = doc.createElement("span");
      text.textContent = name;
      text.className = "switch-text";
      label.append(text);
    }
    const track = doc.createElement("span");
    track.className = "switch-track";
    track.setAttribute("aria-hidden", "true");
    label.append(track);
    return label;
  }

  function createCardRuleList(host, request, errorMessage) {
    const doc = host.ownerDocument;
    const dialog = host.closest("dialog");
    let visit = 0;
    return async ({ scopeType, scopeId, ruleLinks }) => {
      const current = ++visit;
      host.replaceChildren();
      host.hidden = true;
      if (!scopeId) return;
      try {
        const result = await request("read-context-rules", { scopeType, scopeId, includeLibrary: true });
        if (current !== visit || !dialog.open) return;
        const inherited = new Map();
        for (const source of result.inherited) {
          for (const rule of source.links) inherited.set(rule.id, { ...rule, source: source.name });
        }
        const direct = new Set(result.target.links.map(rule => rule.id));
        const library = new Map(result.rules.map(rule => [rule.id, rule]));
        for (const [id, rule] of inherited) library.set(id, rule);
        for (const rule of library.values()) {
          if (rule.source) {
            const entry = ruleSwitch(doc, rule.name, true, true);
            entry.title = rule.source;
            entry.querySelector("input").setAttribute("aria-description", "Унаследовано: " + rule.source);
            host.append(entry);
          } else {
            const initial = direct.has(rule.id);
            const draft = { initial, enabled: initial };
            ruleLinks.set(rule.id, draft);
            host.append(ruleSwitch(doc, rule.name, initial, false, input => { draft.enabled = input.checked; }));
          }
        }
        host.hidden = !library.size;
      } catch (error) {
        if (current !== visit || !dialog.open) return;
        const status = doc.createElement("p");
        status.setAttribute("role", "status");
        status.textContent = "Не удалось загрузить общие правила. " + errorMessage(error);
        host.replaceChildren(status);
        host.hidden = false;
      }
    };
  }

  window.AgentHubContextRules = { create, createCardRuleList };
})();
