(() => {
  "use strict";

  const ui = () => window.AgentHubInterfaceLanguage;
  const scopeKeys = { folder: "ui.folder", workspace: "context.workspace", stream: "ui.stream" };
  const scopeLabel = type => ui().text(scopeKeys[type]);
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
    const library = get("[data-context-library]");
    const sharedCard = get("[data-context-shared-card]");
    const sharedTitle = get("[data-context-shared-title]");
    const sharedHelpButton = get("[data-context-shared-help-button]");
    const sharedHelp = get("[data-context-shared-help]");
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

    function translated(tag, key, parameters) {
      return ui().bind(node(tag), key, parameters);
    }

    function scopedTitle(scope) {
      return `${scopeLabel(scope.scopeType)} · ${scope.name}`;
    }

    function setStatus(key, parameters) {
      ui().bind(status, key, parameters);
      if (!key) status.textContent = "";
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
      setStatus(null);
      if (next === "preview") void refreshPreview();
    }

    function renderTargets() {
      const query = search.value.trim().toLocaleLowerCase(ui().language());
      function branch(scope) {
        const children = (scope.children ?? []).map(branch).filter(Boolean);
        const matches = `${scope.path} ${scopeLabel(scope.scopeType)}`.toLocaleLowerCase(ui().language()).includes(query);
        if (!matches && !children.length) return null;
        const entry = node("li");
        const row = node("div");
        row.className = "context-rules-tree-row";
        const select = button(scope.name, () => void openTarget(scope), "context-rules-tree-select");
        select.append(ui().bind(node("small"), () => [scopeLabel(scope.scopeType),
          scope.archived ? ui().text("context.rules.archived") : ""].filter(Boolean).join(" · ")));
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
            ui().bind(toggle, expanded ? "context.rules.collapseScope" : "context.rules.expandScope",
              { name: scope.name }, ["aria-label"]);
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
      targets.replaceChildren(list.childElementCount ? list : translated("p", "context.rules.noTargets"));
    }

    function renderLibrary() {
      library.replaceChildren(...(catalog?.rules ?? []).map(rule => {
        const item = button(rule.name, () => void openShared(rule.id));
        if (rule.scope === "link") item.append(translated("small", "context.rules.linkOnly"));
        if (shared?.id === rule.id) item.setAttribute("aria-current", "true");
        return item;
      }));
      if (catalog && !catalog.rules.length) library.append(translated("p", "workspace.folder.noSharedRules"));
    }

    function option(value, label) {
      const element = node("option", label);
      element.value = value;
      return element;
    }

    function translatedOption(key, parameters, value = "") {
      return ui().bind(option(value), key, parameters);
    }

    function namedOption(value, name, archived) {
      return archived ? translatedOption("context.rules.archivedName", { name }, value) : option(value, name);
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
      previewWorkspace.replaceChildren(translatedOption("context.rules.chooseWorkspace"), ...Array.from(workspaces.values(), workspace =>
        namedOption(workspace.id, workspace.path, workspace.archived)));
      if (workspaces.has(previousWorkspace)) previewWorkspace.value = previousWorkspace;
      previewWorkspace.disabled = !workspaces.size;
      renderPreviewStreams(previousStream);
      return true;
    }

    function renderPreviewStreams(previous = "") {
      const workspaceId = previewWorkspace.value;
      const streams = catalog?.streams.filter(stream => stream.workspaceId === workspaceId) ?? [];
      const workspaceArchived = catalog?.workspaces.find(workspace => workspace.id === workspaceId)?.archived;
      previewStream.replaceChildren(translatedOption(workspaceId ? "context.rules.chooseStream" : "context.rules.chooseWorkspaceFirst"),
        ...streams.map(stream => namedOption(stream.id, stream.name, stream.archived || workspaceArchived)));
      if (streams.some(stream => stream.id === previous)) previewStream.value = previous;
      previewStream.disabled = previewStream.options.length === 1;
    }

    function syncButtons() {
      const own = target && ownDrafts.get(scopeKey(target));
      ownForm.querySelector('[type="submit"]').disabled = saving || !own || own.value === inputText(own.content);
      sharedForm.querySelector('[type="submit"]').disabled = saving || !shared;
      restoreRule.disabled = saving;
      for (const input of [workspaceOnly, streamOnly]) input.disabled = saving || shared?.scopeLocked === true;
      for (const input of links.querySelectorAll("input")) input.disabled = saving || input.dataset.locked === "true";
    }

    function ruleName(rule) {
      return button(rule.name, () => void openShared(rule.id), "context-rules-rule-name");
    }

    function renderTargetRules(result) {
      const policies = result.target.policies.map(rule => {
        const row = node("li");
        row.className = "context-rule-policy";
        const toggle = ruleSwitch(doc, rule.name, rule.enabled, rule.locked,
          input => void saveLink(rule.id, input, rule.enabled));
        if (rule.inherited) ui().bind(toggle, "context.rules.inherited", undefined, ["title"]);
        row.append(toggle);
        return row;
      });
      const shared = targetSharedRules(result).map(rule => {
        const row = node("li");
        const toggle = ruleSwitch(doc, rule.name, rule.enabled, Boolean(rule.source),
          rule.source ? null : input => void saveLink(rule.id, input, rule.enabled), false);
        if (rule.source) describeInheritedRule(toggle, rule.source);
        row.append(ruleName(rule), toggle);
        return row;
      });
      links.replaceChildren(...policies, ...shared);
      if (!policies.length && !shared.length) links.append(translated("li", "context.rules.noRules"));
    }

    async function openTarget(scope, { discard = false, preserveStatus = false } = {}) {
      const visit = ++targetVisit;
      const key = scopeKey(scope);
      if (discard) ownDrafts.delete(key);
      target = scope;
      targetCard.hidden = true;
      if (!preserveStatus) setStatus("context.rules.loading");
      renderTargets();
      try {
        const result = await request("read-context-rules", { scopeType: scope.scopeType, scopeId: scope.id, includeLibrary: true });
        if (visit !== targetVisit) return;
        target = result.target;
        const stored = target.own;
        const savedDraft = ownDrafts.get(key);
        const draft = savedDraft && savedDraft.value !== inputText(savedDraft.content) ? savedDraft : {
          revision: stored?.revision ?? 0, content: stored?.content ?? "", value: inputText(stored?.content),
        };
        ownDrafts.set(key, draft);
        ui().bind(get("[data-context-target-title]"), () => scopedTitle(result.target));
        previewTarget.hidden = target.scopeType !== "stream";
        ownContent.value = draft.value;
        renderTargetRules(result);
        const inherited = get("[data-context-inherited]");
        const parentTexts = result.inherited.filter(parent => parent.own?.content);
        inherited.replaceChildren();
        if (parentTexts.length) inherited.append(translated("h3", "context.rules.inheritedRules"));
        for (const parent of parentTexts) {
          const details = node("details");
          details.className = "context-rules-inherited";
          const text = node("pre", parent.own.content);
          text.className = "context-rules-output";
          details.append(ui().bind(node("summary"), () => scopedTitle(parent)), text);
          inherited.append(details);
        }
        targetCard.hidden = false;
        syncButtons();
        if (!preserveStatus) setStatus(null);
      } catch (error) {
        if (visit === targetVisit) setStatus(() => errorMessage(error));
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
      sharedHelp.hidePopover();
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
        if (visit === sharedVisit) setStatus(() => errorMessage(error));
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
      ui().bind(sharedTitle, () => draft.predefined ? draft.name
        : ui().text(draft.revision ? "context.rule" : "context.rules.newRule"));
      sharedHelp.replaceChildren();
      const help = window.AgentHubWorkspaceTaskWorkflow;
      if (draft.id === "builtin-release-workflow") help?.renderTooltip(sharedHelp);
      if (draft.id === "builtin-auto-review") help?.renderAutoReviewTooltip(sharedHelp);
      if (draft.id === "builtin-release-manager") sharedHelp.append(translated("p", "context.rules.releaseManagerHelp"));
      if (draft.id === "builtin-team-lead") sharedHelp.append(translated("p", "context.rules.teamLeadHelp"));
      sharedHelpButton.hidden = !draft.predefined || !sharedHelp.childElementCount;
      ui().bind(sharedHelpButton, "context.rules.ruleHelp", { name: draft.name }, ["aria-label"]);
      sharedCard.hidden = false;
      renderLibrary();
      syncButtons();
    }

    function confirmScopeChange(paths) {
      scopeConfirm.querySelector("[data-context-scope-conflicts]").replaceChildren(...paths.map(path =>
        ui().bind(node("li"), () => `${scopeLabel(path.at(-1).scopeType)} · ${path.map(item => item.name).join(" / ")}`)));
      scopeConfirm.returnValue = "";
      scopeConfirm.showModal();
      return new Promise(resolve => scopeConfirm.addEventListener("close", () => resolve(scopeConfirm.returnValue === "detach"), { once: true }));
    }

    async function save(params, onSaved, onCancel) {
      if (saving) return;
      saving = true;
      syncButtons();
      setStatus("context.rules.saving");
      let committed = false;
      try {
        let result = await request("save-context-rules", params);
        while (result.conflicts?.length) {
          if (!await confirmScopeChange(result.conflicts)) {
            onCancel?.();
            setStatus(null);
            return;
          }
          result = await request("save-context-rules", { ...params, confirmation: result.confirmation });
        }
        committed = true;
        await onSaved(result);
        if (section === "preview") await refreshPreview();
        else setStatus("context.rules.saved");
      } catch (error) {
        setStatus(committed ? () => `${ui().text("context.rules.saved")} ${errorMessage(error)}` : () => errorMessage(error));
      } finally {
        saving = false;
        syncButtons();
      }
      return committed;
    }

    async function saveLink(ruleId, input, previousEnabled) {
      const scope = target;
      const saved = await save({ kind: "link", scopeType: scope.scopeType, scopeId: scope.id, ruleId, enabled: input.checked }, async () => {
        if (target) await openTarget(target, { preserveStatus: true });
      });
      if (!saved) input.checked = previousEnabled;
    }

    async function refreshPreview() {
      const visit = ++previewVisit;
      const id = previewStream.value;
      previewOutput.hidden = true;
      previewNote.hidden = true;
      previewOutput.textContent = "";
      if (!id) {
        setStatus(null);
        return;
      }
      setStatus("context.rules.previewLoading");
      try {
        const result = await request("preview-context-rules", { streamId: id });
        if (visit !== previewVisit || section !== "preview") return;
        previewOutput.textContent = result.content;
        previewOutput.hidden = false;
        ui().bind(previewNote, "context.rules.previewNote", { provider: providerLabels[result.provider] ?? result.provider });
        previewNote.hidden = false;
        setStatus(null);
      } catch (error) {
        if (visit === previewVisit && section === "preview") setStatus(() => errorMessage(error));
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
          ui().bind(sharedTitle, "context.rule");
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
        setStatus("context.rules.catalogLoading");
        try {
          if (!await loadCatalog()) return;
          showSection(section);
          if (section === "preview") await refreshPreview();
          else if (target && section === "edit") await openTarget(target);
          else setStatus(null);
        } catch (error) {
          catalog = null;
          showSection(section);
          setStatus(() => errorMessage(error));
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

  function targetSharedRules({ target, inherited, rules }) {
    const direct = new Set(target.links.map(rule => rule.id));
    const library = new Map(rules.map(rule => [rule.id, { ...rule, enabled: direct.has(rule.id) }]));
    for (const parent of inherited) {
      for (const rule of parent.links) library.set(rule.id, { ...rule, enabled: true, source: parent.name });
    }
    return [...library.values()];
  }

  function describeInheritedRule(entry, source) {
    entry.title = source;
    ui().bind(entry.querySelector("input"), "context.rules.inheritedFrom", { source }, ["aria-description"]);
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
        const rules = targetSharedRules(result);
        for (const rule of rules) {
          if (rule.source) {
            const entry = ruleSwitch(doc, rule.name, true, true);
            describeInheritedRule(entry, rule.source);
            host.append(entry);
          } else {
            const draft = { initial: rule.enabled, enabled: rule.enabled };
            ruleLinks.set(rule.id, draft);
            host.append(ruleSwitch(doc, rule.name, rule.enabled, false, input => { draft.enabled = input.checked; }));
          }
        }
        host.hidden = !rules.length;
      } catch (error) {
        if (current !== visit || !dialog.open) return;
        const status = doc.createElement("p");
        status.setAttribute("role", "status");
        ui().bind(status, "context.rules.catalogFailed", { detail: errorMessage(error) });
        host.replaceChildren(status);
        host.hidden = false;
      }
    };
  }

  window.AgentHubContextRules = { create, createCardRuleList };
})();
