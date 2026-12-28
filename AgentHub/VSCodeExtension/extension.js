"use strict";

const vscode = require("vscode");
const { runtimeReloadAction } = require("./runtime-reload-policy");
const { execFile } = require("node:child_process");
const path = require("node:path");
const os = require("node:os");
const { forLocale, languages } = require("./interface-language.js");
const { fileURLToPath } = require("node:url");

const {
  AgentHubBridge,
  webviewHttpMessages,
} = require("./agent-hub-bridge.js");
const { openEditorFromActivityBar } = require("./activity-bar-launch.js");
const { loadExtensionProfile } = require("./extension-profile.js");
const { serveVisualizationFrame, sharedWebviewHtml } = require("./shared-webview.js");
const { openVoiceCapture } = require("./voice-capture.js");

const EXTENSION_PROFILE = loadExtensionProfile(__dirname);
const LANGUAGE_KEY = "interfaceLanguage:" + EXTENSION_PROFILE.runtimeRoot;
const VIEW_ID = EXTENSION_PROFILE.viewId;
const THEME_KEY = EXTENSION_PROFILE.themeKey;
const OPEN_COMMAND = `${EXTENSION_PROFILE.commandPrefix}.open`;
const REFRESH_COMMAND = `${EXTENSION_PROFILE.commandPrefix}.refresh`;
const FILE_DROP_CLIPBOARD_SCRIPT = Buffer.from([
  "Add-Type -AssemblyName System.Windows.Forms",
  "$files = New-Object System.Collections.Specialized.StringCollection",
  "[void]$files.Add($env:AGENT_HUB_CLIPBOARD_FILE)",
  "[System.Windows.Forms.Clipboard]::SetFileDropList($files)",
].join("\n"), "utf16le").toString("base64");

function copyWindowsFileObject(file, {
  t = forLocale("ru").text,
  platform = process.platform,
  execFileImpl = execFile,
} = {}) {
  if (platform !== "win32") throw new Error(t("vscode.clipboardWindows"));
  const target = path.resolve(String(file ?? ""));
  return new Promise((resolve, reject) => {
    execFileImpl("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-EncodedCommand",
      FILE_DROP_CLIPBOARD_SCRIPT,
    ], {
      env: { ...process.env, AGENT_HUB_CLIPBOARD_FILE: target },
      timeout: 10_000,
      windowsHide: true,
    }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function relativeSegments(value) {
  return String(value ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part && part !== ".");
}

function editorFileTarget(value) {
  return filePathPosition(decodeURIComponent(String(value ?? "").trim()));
}

function filePathPosition(localPath) {
  const positioned = /^(?<file>.+?):(?<line>[1-9]\d*)(?::(?<column>[1-9]\d*)|-[1-9]\d*)?$/u.exec(localPath);
  return {
    file: String(positioned?.groups?.file ?? localPath),
    line: Number(positioned?.groups?.line) || 0,
    column: Number(positioned?.groups?.column) || 0,
  };
}

async function firstExistingEntry(candidates, allowLocalDirectory = false) {
  for (const candidate of candidates) {
    try {
      const stat = await vscode.workspace.fs.stat(candidate);
      if (stat.type & vscode.FileType.File) return { uri: candidate, directory: false };
      if (allowLocalDirectory && candidate.scheme === "file" && (stat.type & vscode.FileType.Directory)) {
        return { uri: candidate, directory: true };
      }
    } catch {
      // The next workspace folder may contain the configured file.
    }
  }
  return null;
}

async function firstExisting(candidates) {
  return (await firstExistingEntry(candidates))?.uri ?? null;
}

function literalGlob(value) {
  return String(value ?? "").replace(/[?*\[\]{}]/gu, (character) => `[${character}]`);
}

async function resolveAbsoluteWorkspaceFile(file, workspaceFolders) {
  const contained = workspaceFolders.flatMap((folder) => {
    const root = path.resolve(folder.uri.fsPath);
    const candidate = path.resolve(file);
    const relative = path.relative(root, candidate);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
      ? [{ folder, root, candidate, relative }]
      : [];
  });
  const exact = await firstExisting(contained.map(({ candidate }) => vscode.Uri.file(candidate)));
  if (exact) return exact;
  const discovered = [];
  for (const { folder, root, relative } of contained) {
    const suffix = relativeSegments(relative).join("/").toLowerCase();
    const basename = relativeSegments(relative).at(-1);
    if (!suffix || !basename) continue;
    const matches = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, `**/${literalGlob(basename)}`),
      undefined,
      50,
    );
    for (const match of matches) {
      const matchedRelative = path.relative(root, path.resolve(match.fsPath));
      if (!matchedRelative || matchedRelative.startsWith("..") || path.isAbsolute(matchedRelative)) continue;
      const normalized = relativeSegments(matchedRelative).join("/").toLowerCase();
      if (normalized === suffix || normalized.endsWith(`/${suffix}`)) discovered.push(match);
    }
  }
  const unique = [...new Map(discovered.map((uri) => [path.resolve(uri.fsPath).toLowerCase(), uri])).values()];
  return unique.length === 1 ? unique[0] : null;
}

function fileLinkCandidates(file, workspaceFolders) {
  if (/^[A-Za-z]:[\\/]/u.test(file)) {
    return [vscode.Uri.file(path.resolve(file))];
  }
  return workspaceFolders.map((folder) => vscode.Uri.joinPath(
    folder.uri,
    ...relativeSegments(file),
  ));
}

async function resolveFileLink(rawHref, workspaceFolders) {
  return firstExisting(fileLinkCandidates(editorFileTarget(rawHref).file, workspaceFolders));
}

class WorkLogViewProvider {
  constructor(context) {
    this.context = context;
    const savedLanguage = context.globalState.get(LANGUAGE_KEY);
    this.interfaceLanguage = languages.includes(savedLanguage) ? savedLanguage : "ru";
    this.panel = null;
    this.timer = null;
    this.bridge = null;
    this.unsubscribeJournal = null;
    this.unsubscribeRuntime = null;
    this.sharedPanel = false;
    this.panelRuntimeRoot = null;
    this.panelRuntimePreparationRoot = null;
    this.panelVisualizationFrame = null;
    this.panelRender = null;
    this.disposed = false;
    this.themes = new Set(["orbit"]);
    this.theme = String(context.globalState.get(THEME_KEY) ?? "orbit");
  }

  text(key, parameters) {
    return forLocale(this.interfaceLanguage).text(key, parameters);
  }

  /* Тема принадлежит расширению, поэтому редактор и вкладка журнала
     всегда показывают одно оформление — как Mini App в Telegram. */
  async setTheme(value, from) {
    if (!this.themes.has(value) || value === this.theme) return;
    this.theme = value;
    await this.context.globalState.update(THEME_KEY, value);
    if (from !== "panel") await this.panel?.webview.postMessage({ type: "theme", theme: value });
  }

  resolveWebviewView(view) {
    view.webview.options = { enableScripts: false };
    view.webview.html = "<!doctype html><html><body></body></html>";
    const openEditor = () => {
      if (!view.visible) return;
      void openEditorFromActivityBar({
        openEditor: () => this.openPanel(),
        executeCommand: (command) => vscode.commands.executeCommand(command),
      }).catch((error) => {
        void vscode.window.showErrorMessage(`Agent Hub: ${error.message}`);
      });
    };
    view.onDidChangeVisibility(() => {
      openEditor();
    }, null, this.context.subscriptions);
    openEditor();
  }

  async openPanel() {
    if (this.disposed) return;
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active, false);
      await this.refreshPanelShellIfReleaseChanged();
      this.scheduleRefresh(0, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      EXTENSION_PROFILE.panelType,
      EXTENSION_PROFILE.title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [
          this.context.extensionUri,
        ],
        retainContextWhenHidden: true,
      },
    );
    this.panel = panel;
    panel.title = EXTENSION_PROFILE.title;
    panel.onDidDispose(() => {
      if (this.panel !== panel) return;
      this.panelRender?.abort();
      this.panelVisualizationFrame?.close();
      this.panelVisualizationFrame = null;
      this.panel = null;
      this.sharedPanel = false;
      this.panelRuntimeRoot = null;
      this.panelRuntimePreparationRoot = null;
    }, null, this.context.subscriptions);
    panel.onDidChangeViewState(({ webviewPanel }) => {
      if (this.panel === panel && webviewPanel.visible) this.scheduleRefresh(0, true);
    }, null, this.context.subscriptions);
    panel.webview.onDidReceiveMessage((message) => {
      if (message?.type === "agenthub:interface-language" && this.panel === panel
          && languages.includes(message.language) && this.interfaceLanguage !== message.language) {
        this.interfaceLanguage = message.language;
        void this.context.globalState.update(LANGUAGE_KEY, message.language);
      }
      if (message?.type === "agenthub:answer-ready" && this.panel === panel && typeof message.stream === "string") {
        const key = message.failed === true ? "notice.failed"
          : message.kind === "question" ? "notice.question"
          : message.kind === "interstream" ? "notice.interstream" : "notice.ready";
        const title = this.text(key);
        void vscode.window.showInformationMessage(`${title} · ${message.stream}`);
      }
      if (message?.type === "agenthub:session") void this.handleSessionMessage(message, panel);
      if (message?.type === "agenthub:control") void this.handleControlMessage(message, panel);
      if (message?.type === "agenthub:http") void this.handleHttpMessage(message, panel);
      if (message?.type === "agenthub:runtime-changed") {
        void this.refreshPanelShellIfReleaseChanged({ clientReady: true }).catch(() => {});
      }
      if (message?.type === "open-link") void this.openLink(message.href);
      if (message?.type === "theme") void this.setTheme(message.theme, "panel");
    }, null, this.context.subscriptions);
    try {
      await this.renderPanelShell(panel);
      if (this.panel !== panel) return;
      this.sharedPanel = true;
    } catch (error) {
      if (this.panel !== panel) return;
      panel.webview.html = `<!doctype html><html lang="${forLocale(this.interfaceLanguage).language}"><head>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
        <style>body{padding:24px;color:#ddd;background:#10161b;font:14px system-ui}</style>
        </head><body>${this.text("vscode.resourcesDamaged")}</body></html>`;
      this.sharedPanel = "unavailable";
      void vscode.window.showErrorMessage(`${EXTENSION_PROFILE.title}: ${error.message}`);
    }
    if (this.panel === panel) this.scheduleRefresh(0, true);
  }

  async currentBridge() {
    if (!this.bridge) {
      this.bridge = new AgentHubBridge({
        runtimeRoot: EXTENSION_PROFILE.runtimeRoot,
        getInterfaceLanguage: () => this.interfaceLanguage,
      });
      this.unsubscribeJournal = await this.bridge.subscribeJournal(
        () => this.scheduleRefresh(0),
      );
      this.unsubscribeRuntime = this.bridge.subscribeRuntime(
        () => this.refreshPanelShellIfReleaseChanged({
        }),
      );
    }
    return this.bridge;
  }

  async renderPanelShell(panel = this.panel, runtimeRoot = null) {
    if (this.disposed || !panel || this.panel !== panel) return;
    this.panelRender?.abort();
    const render = new AbortController();
    this.panelRender = render;
    const { signal } = render;
    let frame = null;
    const closePendingFrame = () => {
      frame?.close();
      frame = null;
    };
    signal.addEventListener("abort", closePendingFrame, { once: true });
    try {
      const bridge = await this.currentBridge();
      if (signal.aborted) return;
      const activeRuntimeRoot = runtimeRoot ?? await bridge.runtimeReleaseRoot();
      if (signal.aborted) return;
      const runtimeUri = vscode.Uri.file(activeRuntimeRoot);
      const runtimeAddress = await bridge.localWebAddress().catch(() => null);
      if (signal.aborted) return;
      const ipv6 = runtimeAddress && new URL(runtimeAddress).hostname === "[::1]";
      // Chromium CSP cannot match an IPv6 literal. Keep the native bridge on ::1
      // and expose just the immutable frame shell on a separate local address.
      if (ipv6) frame = await serveVisualizationFrame(runtimeUri, signal).catch(() => null);
      if (signal.aborted) return;
      const shell = await sharedWebviewHtml(panel.webview, {
        interfaceLanguage: this.interfaceLanguage,
        runtimeUri,
        extensionUri: this.context.extensionUri,
        localWebAddress: ipv6 ? frame?.address : runtimeAddress,
      });
      if (signal.aborted) return;
      /* В webview разрешены только неизменяемый активный release и bootstrap
         самого расширения. Workspace сюда намеренно не попадает. */
      panel.webview.options = {
        enableScripts: true,
        localResourceRoots: [this.context.extensionUri, runtimeUri, vscode.Uri.file(bridge.attachmentDirectory())],
      };
      this.themes = new Set(shell.themeIds);
      if (!this.themes.has(this.theme)) this.theme = "orbit";
      panel.webview.html = shell.html;
      this.panelVisualizationFrame?.close();
      this.panelVisualizationFrame = frame;
      frame = null;
      this.panelRuntimeRoot = activeRuntimeRoot;
      this.panelRuntimePreparationRoot = null;
    } finally {
      signal.removeEventListener("abort", closePendingFrame);
      closePendingFrame();
      if (this.panelRender === render) this.panelRender = null;
    }
  }

  async refreshPanelShellIfReleaseChanged({ clientReady = false, force = false } = {}) {
    if (!this.panel || this.sharedPanel === "unavailable") return false;
    const bridge = await this.currentBridge();
    const runtimeRoot = await bridge.runtimeReleaseRoot();
    const action = runtimeReloadAction({
      currentRoot: this.panelRuntimeRoot,
      targetRoot: runtimeRoot,
      clientReady,
      force,
    });
    if (action === "none") return false;
    if (action === "prepare") {
      if (this.panelRuntimePreparationRoot === runtimeRoot) return false;
      this.panelRuntimePreparationRoot = runtimeRoot;
      await this.panel.webview.postMessage({ type: "agenthub:runtime-published" });
      return false;
    }
    await this.renderPanelShell(this.panel, runtimeRoot);
    return true;
  }

  async handleControlMessage(message, panel = this.panel) {
    const id = String(message?.id ?? "");
    try {
      const bridge = await this.currentBridge();
      const action = String(message.action ?? "");
      if (action === "voice-dictation-window") {
        const signal = AbortSignal.any([this.panelRender.signal, AbortSignal.timeout(175_000)]);
        const result = await openVoiceCapture({
          bridge, runtimeRoot: await bridge.runtimeReleaseRoot(),
          recordingId: message.params?.recordingId,
          interfaceLanguage: this.interfaceLanguage,
          language: message.params?.language,
          ticket: message.params?.ticket,
          streaming: message.params?.streaming === true,
          openExternal: href => vscode.env.openExternal(vscode.Uri.parse(href)),
          signal,
        });
        if (this.panel === panel) await panel.webview.postMessage({ type: "agenthub:control-result", id, ok: true, result });
        return;
      }
      if (action === "resolve-attachment") {
        const target = await bridge.attachmentPath(message.params?.id);
        await this.panel?.webview.postMessage({
          type: "agenthub:control-result",
          id,
          ok: true,
          result: {
            id: message.params?.id,
            url: this.panel.webview.asWebviewUri(vscode.Uri.file(target)).toString(),
          },
        });
        return;
      }
      if (["open-attachment", "copy-attachment", "save-attachment"].includes(action)) {
        const target = await bridge.attachmentPath(message.params?.id);
        if (action === "open-attachment") {
          await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(target));
        } else if (action === "copy-attachment") {
          await vscode.env.clipboard.writeText(target);
        } else {
          const destination = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(path.join(
              os.homedir(),
              path.basename(String(message.params?.name || target)),
            )),
            saveLabel: this.text("native.saveAttachment"),
          });
          if (destination) {
            await vscode.workspace.fs.copy(vscode.Uri.file(target), destination, { overwrite: true });
          }
        }
        await this.panel?.webview.postMessage({
          type: "agenthub:control-result",
          id,
          ok: true,
          result: { completed: true },
        });
        return;
      }
      if (["open-link", "reveal-link", "copy-link", "copy-link-object", "save-link", "copy-text"].includes(action)) {
        const href = String(message.params?.localPath || message.params?.href || "").trim();
        if (action === "open-link") await this.openLink(href);
        else if (action === "reveal-link") {
          if (!href) throw new Error(this.text("vscode.pathMissing"));
          // Older webviews put their already resolved path in href.
          const fileUri = !message.params?.localPath && /^file:/iu.test(href);
          const { file } = filePathPosition(fileUri ? fileURLToPath(href) : href);
          const candidates = fileUri ? [vscode.Uri.file(file)] : fileLinkCandidates(file, this.workspaceFolders());
          const target = await firstExistingEntry(candidates, true);
          if (!target) throw new Error(this.text("vscode.pathNotFound"));
          if (target.directory) {
            if (!await vscode.env.openExternal(target.uri)) throw new Error(this.text("vscode.folderOpenFailed"));
          } else {
            await vscode.commands.executeCommand("revealFileInOS", target.uri);
          }
        }
        else if (action === "copy-link") await vscode.env.clipboard.writeText(href);
        else if (action === "copy-text") await vscode.env.clipboard.writeText(String(message.params?.text ?? ""));
        else if (action === "copy-link-object") {
          const target = await resolveFileLink(href, this.workspaceFolders());
          if (!target) throw new Error(this.text("vscode.fileNotFound"));
          await copyWindowsFileObject(target.fsPath, { t: key => this.text(key) });
        }
        else await this.saveLink(href, message.params?.name);
        await this.panel?.webview.postMessage({
          type: "agenthub:control-result",
          id,
          ok: true,
          result: { completed: true },
        });
        return;
      }
      const result = await bridge.control(action, message.params ?? {}, {
        commandId: message.commandId,
      });
      if (action === "runtime-health" && result?.ready) this.runtimeStartNotice = null;
      await this.decorateAttachmentUrls(result, bridge);
      await this.panel?.webview.postMessage({
        type: "agenthub:control-result",
        id,
        ok: true,
        result,
      });
    } catch (error) {
      this.reportRuntimeStartRefusal(error);
      await (this.panel === panel ? panel : null)?.webview.postMessage({
        type: "agenthub:control-result",
        id,
        ok: false,
        error: String(error?.message ?? error),
      });
    }
  }

  reportRuntimeStartRefusal(error) {
    if (this.disposed || error?.code !== "AGENT_HUB_RUNTIME_START_REFUSED"
      || this.runtimeStartNotice === error.message) return;
    this.runtimeStartNotice = error.message;
    void vscode.window.showErrorMessage(`Agent Hub: ${error.message}`);
  }

  async decorateAttachmentUrls(value, bridge) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) await this.decorateAttachmentUrls(item, bridge);
      return;
    }
    if (Array.isArray(value.attachments)) {
      value.attachments = await Promise.all(value.attachments.map(async (attachment) => {
        const item = { ...attachment };
        try {
          const target = await bridge.attachmentPath(item.id);
          item.url = this.panel?.webview.asWebviewUri(vscode.Uri.file(target)).toString() ?? "";
        } catch {
          item.missing = true;
        }
        return item;
      }));
    }
    for (const [key, nested] of Object.entries(value)) {
      if (key !== "attachments") await this.decorateAttachmentUrls(nested, bridge);
    }
  }

  async handleHttpMessage(message, panel = this.panel) {
    const id = String(message?.id ?? "");
    try {
      const bridge = await this.currentBridge();
      const result = await bridge.http(message);
      if (this.panel !== panel) return;
      for (const part of webviewHttpMessages(id, result)) {
        await panel.webview.postMessage(part);
      }
    } catch (error) {
      if (this.panel !== panel) return;
      await panel.webview.postMessage({
        type: "agenthub:http-result",
        id,
        status: 503,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: `${JSON.stringify({ error: String(error?.message ?? error) })}\n`,
      });
    }
  }

  workspaceFolders() {
    return vscode.workspace.workspaceFolders ?? [];
  }

  scheduleRefresh(delay = 100, force = false) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh(force);
    }, delay);
  }

  async refresh(force = false) {
    const panel = this.panel;
    if (!panel) return;
    if (this.sharedPanel === "unavailable") return;
    try {
      await this.currentBridge();
      await this.refreshPanelShellIfReleaseChanged();
    } catch {
      // Обычное обновление журнала не превращаем в ошибку панели.
    }
    if (this.panel !== panel) return;
    await panel.webview.postMessage({ type: "agenthub:journal-changed", force });
  }

  async handleSessionMessage(message, panel = this.panel) {
    const id = String(message?.id ?? "");
    try {
      const result = await (await this.currentBridge()).webviewSession();
      if (this.panel !== panel) return;
      // Keep requests on the existing native bridge when Chromium cannot use
      // this endpoint under the WebView's connect-src.
      await panel.webview.postMessage({
        type: "agenthub:session-result", id, ok: true,
        result: new URL(result.baseUrl).hostname === "[::1]" ? null : result,
      });
    } catch (error) {
      if (this.panel !== panel) return;
      await panel.webview.postMessage({
        type: "agenthub:session-result",
        id,
        ok: false,
        error: String(error?.message ?? error),
      });
    }
  }

  async openLink(rawHref) {
    const href = String(rawHref ?? "").trim();
    if (!href || href.startsWith("#")) return;
    if (/^(?:https?|vscode):/iu.test(href)) {
      await vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }
    const fileTarget = editorFileTarget(href);
    const target = await resolveFileLink(href, this.workspaceFolders());
    if (target) {
      const options = fileTarget.line ? {
        selection: new vscode.Range(
          Math.max(0, fileTarget.line - 1),
          Math.max(0, fileTarget.column - 1),
          Math.max(0, fileTarget.line - 1),
          Math.max(0, fileTarget.column - 1),
        ),
      } : undefined;
      await vscode.commands.executeCommand("vscode.open", target, options);
    }
  }

  async resolveWorkspaceLink(rawHref) {
    return resolveFileLink(rawHref, this.workspaceFolders());
  }

  async saveLink(rawHref, label) {
    const href = String(rawHref ?? "").trim();
    let bytes;
    let suggestedName = "";
    if (/^https?:/iu.test(href)) {
      const response = await fetch(href, { redirect: "follow" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      bytes = new Uint8Array(await response.arrayBuffer());
      suggestedName = decodeURIComponent(new URL(response.url).pathname.split("/").filter(Boolean).at(-1) || "")
        || String(label ?? "").trim()
        || "download";
    } else {
      const source = await this.resolveWorkspaceLink(href);
      if (!source) throw new Error(this.text("vscode.fileNotInWorkspace"));
      bytes = await vscode.workspace.fs.readFile(source);
      suggestedName = path.basename(source.fsPath);
    }
    const safeName = path.basename(suggestedName || "download");
    const destination = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), safeName)),
      saveLabel: this.text("native.saveAs"),
    });
    if (destination) await vscode.workspace.fs.writeFile(destination, bytes);
  }

  dispose() {
    this.disposed = true;
    this.panel = null;
    this.panelRender?.abort();
    if (this.timer) clearTimeout(this.timer);
    this.unsubscribeJournal?.();
    this.unsubscribeRuntime?.();
    this.panelVisualizationFrame?.close();
    this.panelVisualizationFrame = null;
    this.bridge?.close();
  }
}

function activate(context) {
  const provider = new WorkLogViewProvider(context);
  context.subscriptions.push(
    provider,
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand(OPEN_COMMAND, () => provider.openPanel()),
    vscode.commands.registerCommand(REFRESH_COMMAND, () => provider.scheduleRefresh(0, true)),
  );
  void provider.currentBridge()
    .then((bridge) => bridge.ensureRuntimeStarted())
    .catch((error) => provider.reportRuntimeStartRefusal(error));
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  copyWindowsFileObject,
  editorFileTarget,
  firstExisting,
  resolveAbsoluteWorkspaceFile,
  resolveFileLink,
  WorkLogViewProvider,
};
