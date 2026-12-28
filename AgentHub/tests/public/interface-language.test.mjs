import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { deferredPendingInputSnapshot } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { serverConfigurationEntries } from "../../src/interfaces/web/server-configuration.mjs";
import { reduceCodexLiveItemEvent } from "../../src/providers/codex/codex-live-item-reducer.mjs";
import { applyFixtureSnapshot, launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("stream tab tooltip and reopened menu follow the confirmed language", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const fixtureSnapshot = snapshot();
  fixtureSnapshot.tasks[0].model = "GPT-6.2-Sol";
  await openFixture(page, { fixtureSnapshot });
  const tab = page.locator(".stream-tab[data-stream-tab-id='stream-a']").first();
  const menu = page.locator(".stream-context-menu:not(.workspace-context-menu):not([hidden])");
  assert.match(await tab.getAttribute("title"), /Провайдер: Codex\. Модель: GPT-6\.2-Sol/u);
  await tab.dispatchEvent("contextmenu", { clientX: 100, clientY: 100 });
  assert.equal(await menu.getAttribute("aria-label"), "Управление потоком");
  await page.setViewportSize({ width: 1290, height: 900 });
  await menu.waitFor({ state: "hidden" });
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
  const tooltip = await tab.getAttribute("title");
  assert.match(tooltip, /Provider: Codex\. Model: GPT-6\.2-Sol\. Select to switch streams/u);
  assert.doesNotMatch(tooltip, /\p{Script=Cyrillic}/u);
  await tab.dispatchEvent("contextmenu", { clientX: 100, clientY: 100 });
  assert.equal(await menu.getAttribute("aria-label"), "Manage stream");
  assert.equal(await menu.getByRole("menuitem").first().evaluate(node => node === document.activeElement), true);
});

test("Results translates loading, empty and failed states and keeps result labels", { timeout: 20_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const failFirst of [false, true]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const current = snapshot();
    current.settings.interfaceLanguage = { value: "en", language: "en", revision: 1 };
    const pending = Promise.withResolvers();
    let calls = 0;
    try {
      await openFixture(page, { fixtureSnapshot: current, localWeb: true, surface: "web" });
      await page.route("**/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        if (action !== "task-history" || !params.resultSources) return route.fallback();
        calls++;
        await pending.promise;
        if (failFirst && calls === 1) {
          return route.fulfill({ json: { ok: false, error: "Results fixture failed" } });
        }
        const { provider, threadId, streamId } = params;
        const links = failFirst ? [{
          provider, threadId, turnId: "turn-result", itemId: "answer-result",
          time: "2026-09-04T08:01:00Z", markdown: '[Отчёт](https://example.com/report "hub-result")',
        }] : [];
        return route.fulfill({ json: { ok: true, result: { provider, threadId, streamId, links, nextBefore: null } } });
      });
      await page.getByRole("button", { name: "Results", exact: true }).click();
      await page.getByText("Loading results…", { exact: true }).waitFor();
      pending.resolve();
      if (failFirst) {
        await page.getByText("Could not load results.", { exact: true }).waitFor();
        await page.getByRole("button", { name: "Retry", exact: true }).click();
        const result = page.locator('[data-chat-result] a[href="https://example.com/report"]');
        await result.waitFor();
        assert.equal(await result.textContent(), "Отчёт");
        await page.locator("[data-chat-results-status]").waitFor({ state: "hidden" });
      } else {
        await page.getByText("No results yet.", { exact: true }).waitFor();
      }
    } finally {
      pending.resolve();
      await page.close();
    }
  }
});

test("Configuration restart localizes a queued acknowledgement and preserves unknown details", { timeout: 12_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const current = snapshot();
  current.settings.interfaceLanguage = { value: "en", language: "en", revision: 1 };
  await openFixture(page, { fixtureSnapshot: current, localWeb: true, surface: "web" });
  let response = { accepted: true, waiting: true, operationId: "fixture-restart",
    message: "Перезапуск запрошен. Hub дождётся завершения активных ходов.", snapshot: current };
  await page.route("**/api/control", async route => {
    if (route.request().postDataJSON().action !== "restart-server") return route.fallback();
    return route.fulfill({ json: { ok: true, result: response } });
  });
  const restart = page.locator('[data-action="hub-restart"]');
  assert.equal((await restart.textContent()).trim(), "Restart");
  await restart.evaluate(button => button.click());
  const waitForToast = message => page.waitForFunction(
    text => window.__toastHistory.at(-1) === text, message, { timeout: 5000 },
  );
  await waitForToast("Restart requested. Hub will wait for active turns to finish.");
  response = { accepted: false, message: "Сбой чтения: EIO", snapshot: current };
  await restart.evaluate(button => button.click());
  await waitForToast(response.message);
});

test("Git locks localizes status messages and keeps recovery diagnostics verbatim", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const current = snapshot();
  current.ownerAccess = true;
  current.settings.interfaceLanguage = { value: "en", language: "en", revision: 1 };
  await openFixture(page, { fixtureSnapshot: current, localWeb: true, surface: "web" });
  const lock = { guardId: "fixture-lock", operationId: "fixture-operation",
    repositoryRoot: "D:/Исходный репозиторий", selection: "fixture-selection" };
  let locks = [];
  let recovery = { guardId: "other-lock", state: "git-guard-released" };
  await page.route("**/api/control", async route => {
    const { action } = route.request().postDataJSON();
    if (action === "repository-git-guards") return route.fulfill({ json: { ok: true, result: { locks } } });
    if (action === "recover-git-guard") return route.fulfill({ json: { ok: true, result: recovery } });
    return route.fallback();
  });
  await page.locator('[data-view-button="server"]').click();
  const panel = page.locator("[data-repository-git-locks]");
  const refresh = panel.locator("[data-git-lock-refresh]");
  const status = panel.locator("[data-git-lock-status]");
  const waitForStatus = text => page.waitForFunction(
    value => document.querySelector("[data-git-lock-status]").textContent === value, text,
  );
  await panel.getByText("Git locks", { exact: true }).click();
  await status.filter({ hasText: /\S/u }).waitFor();
  assert.equal(await status.textContent(), "No Git locks");

  locks = [lock];
  await refresh.click();
  const restore = panel.getByRole("button", { name: "Restore" });
  await restore.waitFor();
  assert.equal(await panel.locator(".repository-git-lock strong").textContent(), lock.repositoryRoot);
  await restore.click();
  await waitForStatus("Could not confirm that the selected lock was released");
  recovery = { guardId: lock.guardId, state: "git-guard-recovery-refused", error: "Исходная диагностика: EIO" };
  await restore.click();
  await waitForStatus(recovery.error);
  recovery = { guardId: lock.guardId, state: "git-guard-released" };
  await restore.click();
  await waitForStatus("Lock fixture-lock released");
  assert.equal(await restore.count(), 0);

  locks = [];
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 2 }));
  await refresh.click();
  await waitForStatus("Блокировок Git нет");
});

test("the queue localizes the generated annotation caption and preserves typed text", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const current = snapshot();
  current.settings.interfaceLanguage = { value: "en", language: "en", revision: 1 };
  const text = "Аннотации к ответу: 1";
  const annotations = [{ text: "Исходная цитата", annotation: "Мой комментарий" }];
  const entry = {
    id: "annotation-only", clientUserMessageId: "annotation-command", state: "queued",
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
  };
  function project(item, request) {
    const receipt = { ...item, result: { displayText: text,
      responseAnnotations: annotations, responseAnnotationRequest: request } };
    return { ...deferredPendingInputSnapshot({ ...item, input: request }, {
      inputPreview: value => value, responseAnnotations: () => annotations,
    }, { forMessage: () => receipt }), state: "queued" };
  }
  const authoritative = project(entry, "");
  const literal = project({ ...entry, id: "typed", clientUserMessageId: "typed-command" }, text);
  await openFixture(page, { fixtureSnapshot: { ...current, deferredInputs: [authoritative, literal] } });
  const row = page.locator('[data-queue-id="annotation-only"].queue-item:visible');
  await row.waitFor();
  const caption = row.locator(".queue-text");
  assert.equal(await caption.textContent(), "Annotations: 1");

  await page.evaluate(row => window.AgentHub.setQueue("stream-a", [row]), { ...entry, annotations, text: "" });
  assert.equal(await caption.count(), 1);
  assert.equal(await caption.textContent(), "Annotations: 1");

  await applyFixtureSnapshot(page, { ...current, version: "annotation-queue", deferredInputs: [authoritative, literal] });
  const typed = page.locator('[data-queue-id="typed"].queue-item:visible .queue-text');
  await typed.waitFor();
  assert.equal(await caption.textContent(), "Annotations: 1");
  assert.equal(await typed.textContent(), text);
  assert.equal(await row.locator(".queue-annotation-quote").textContent(), annotations[0].text);
  assert.equal(await row.locator(".queue-annotation-comment").textContent(), annotations[0].annotation);

  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 2 }));
  assert.equal(await caption.textContent(), text);
});

test("the confirmed installation language switches in place and preserves the composer", { timeout: 20_000 }, async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "es-ES", viewport: { width: 900, height: 850 } });
  t.after(() => browser.close());
  let current = snapshot();
  current.deferredInputs = [{
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    id: "language-queued", clientUserMessageId: "language-queued",
    state: "paused", manualPaused: true, queueOrder: 1,
    createdAt: "2026-09-04T08:01:00Z", text: "Не меняй исходное сообщение",
  }];
  current.settings.interfaceLanguage = { value: "ru", language: "ru", revision: 0 };
  current.settings.voiceInputLanguages = ["en-US", "ru-RU"];
  current.settings.voiceInputLanguage = "ru-RU";
  current.pendingApprovals = [{
    key: "language-question", kind: "async-user-input", streamId: "stream-a",
    threadId: "thread-a", turnId: "language-question-turn", itemId: "language-question-item",
    state: "pending", text: "Сообщение агента", questions: [{ id: "profile", question: "Какой профиль?" }],
  }];
  let releaseWrite;
  const waitWrite = new Promise(resolve => { releaseWrite = resolve; });
  let recordRequest;
  const incoming = new Promise(resolve => { recordRequest = resolve; });
  const diagnostics = await openFixture(page, {
    fixtureSnapshot: current,
    fixtureHistory: {
      provider: "codex", streamId: "stream-a", threadId: "thread-a",
      version: "language-history", items: [{
        id: "language-turn", completed: true, terminalRevision: 1,
        startedAt: "2026-09-04T08:01:00Z", completedAt: "2026-09-04T09:09:00Z",
        messages: [{ role: "agent", itemId: "language-final", phase: "final",
          time: "2026-09-04T09:09:00Z", text: "Содержимое завершённого хода" }],
      }], start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null,
    },
    async folderControlHandler({ action, params }) {
      if (action === "snapshot") return current;
      if (action !== "update-setting" || params.name !== "interfaceLanguage") return null;
      recordRequest(params);
      await waitWrite;
      const saved = { value: params.value, language: params.value, revision: current.settings.interfaceLanguage.revision + 1 };
      current = { ...current, version: "fixture-language-" + saved.value, settings: { ...current.settings, interfaceLanguage: saved } };
      return { ...current, setting: { name: "interfaceLanguage", interfaceLanguage: saved } };
    },
  });
  const composer = page.locator("[data-composer-input]");
  await composer.fill("Черновик не переводится");
  const queued = page.locator('[data-queue-id="language-queued"].queue-item:visible');
  await queued.getByRole("button", { name: "Продолжить" }).waitFor();
  assert.match(await queued.locator(".queue-status").textContent(), /Сообщение на паузе/u);
  const retained = page.locator('[data-turn-id="language-turn"][data-message-id]');
  const duration = retained.locator(".msg-turn-duration");
  await duration.first().waitFor();
  assert.equal(await duration.first().textContent(), "1 ч 8 мин");
  const questionCard = page.locator('.approval[data-approval-id="language-question"]');
  const answer = questionCard.locator("[data-approval-other]");
  await answer.fill("Незаконченный ответ");
  const language = page.locator("[data-interface-language]");
  const selectLanguage = value => language.evaluate((select, next) => {
    select.value = next;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await page.waitForFunction(() => !document.querySelector("[data-interface-language]").disabled);
  await selectLanguage("de");
  try {
    assert.equal((await incoming).value, "de");
    assert.equal(await language.inputValue(), "ru");
    assert.equal(await page.locator("html").getAttribute("lang"), "ru");
  } finally {
    releaseWrite();
  }
  await page.waitForFunction(() => document.documentElement.lang === "de");
  assert.equal(await language.inputValue(), "de");
  assert.equal(await composer.inputValue(), "Черновик не переводится");
  assert.equal(await page.locator('[data-i18n="settings.interfaceLanguage"]').first().textContent(), "Sprache");
  await queued.getByRole("button", { name: "Fortsetzen" }).waitFor();
  assert.match(await queued.locator(".queue-status").textContent(), /Nachricht pausiert/u);
  assert.equal(await duration.first().textContent(), "1 Std. 8 Min.");
  assert.equal(await questionCard.locator(".approval-kind").textContent(), "Frage des Agenten");
  assert.equal(await answer.getAttribute("placeholder"), "Deine Antwort");
  assert.equal(await answer.inputValue(), "Незаконченный ответ");
  assert.equal(await retained.locator(".msg-body").first().innerText(), "Содержимое завершённого хода");
  assert.equal(await queued.locator(".queue-text").innerText(), "Не меняй исходное сообщение");
  await page.locator('button[data-panel-open="settings"]').first().click();
  await page.setViewportSize({ width: 390, height: 850 });
  const appearanceSelects = ["data-interface-language", "data-theme-select", "data-theme-variant-select", "data-background-select"];
  for (const [locale, label, resume] of [
    ["es", "Idioma", "Reanudar"], ["en", "Language", "Resume"],
    ["fr", "Langue", "Reprendre"], ["zh-Hans", "语言", "继续"],
  ]) {
    await selectLanguage(locale);
    await page.waitForFunction(expected => document.documentElement.lang === expected, locale);
    assert.equal(await page.locator('[data-i18n="settings.interfaceLanguage"]').first().textContent(), label);
    if (locale === "en") {
      const voice = page.locator("[data-voice-input-language]");
      assert.deepEqual(await voice.locator("option").allTextContents(), ["English", "Russian"]);
      assert.equal(await voice.inputValue(), "ru-RU");
      assert.equal(await page.locator("[data-stream-recent-hours] + span").textContent(), "h");
      assert.equal(await page.locator('[data-quick-message-action-mode] option[value="insert"]').textContent(), "Insert in composer");
      assert.equal(await page.locator('[data-quick-message-action-mode] option[value="send"]').textContent(), "Send immediately");
      assert.equal((await page.locator('[data-context-search]').locator("..").textContent()).trim(), "Find a scope");
      assert.equal((await page.locator('[data-context-own] label').first().textContent()).trim(), "Custom rules");
    }
    const positions = await page.evaluate(attributes => attributes.map(attribute => {
      const button = document.querySelector(`[${attribute}]`).parentElement.querySelector(".themed-select-button");
      const { left, right, width } = button.getBoundingClientRect();
      return { left, right, width };
    }), appearanceSelects);
    assert.ok(positions.every(position => position.width > 0));
    assert.ok(positions.every(({ left, right }) => Math.abs(left - positions[0].left) <= 1 && Math.abs(right - positions[0].right) <= 1),
      "the language, theme, variant and background selectors align");
    assert.equal(await composer.inputValue(), "Черновик не переводится");
    const queueLabel = page.locator('[data-queue-id="language-queued"].queue-item [data-action="queue-resume"]').first();
    assert.equal(await queueLabel.getAttribute("aria-label"), resume);
  }
  await page.reload();
  await page.waitForFunction(() => {
    const select = document.querySelector("[data-interface-language]");
    return document.documentElement.lang === "zh-Hans" && select?.value === "zh-Hans" && !select.disabled;
  }, undefined, { timeout: 5000 });
  assert.equal(await language.inputValue(), "zh-Hans");
  assert.deepEqual(diagnostics, []);
});

test("server translations keep the configuration draft and exact build on locale change", { timeout: 15_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await openFixture(page);
  await page.locator('[data-view-button="server"]').click();
  await page.evaluate(configuration => window.AgentHub.setServerStatus({
    process: { status: "running", activeCount: 2, startedAt: "2026-09-04T08:01:00Z" },
    runtimeVersion: { version: "2.6.1", launchBranch: "fixture-branch", buildNumber: 34 },
    components: [{ id: "telegram", name: "Telegram Bot", enabled: false, note: "Бот отключён." }],
    accounts: [{ provider: "claude", status: "pending", attemptId: "7", currentAccount: { state: "signed-out" } }],
    configuration,
  }), serverConfigurationEntries({ usageSyncServerUrl: "https://old.example" }));
  const field = page.locator("[data-server-config] input[type=url]");
  await field.fill("https://draft.example", { timeout: 4000 });
  assert.equal(await page.locator("[data-server-state]").textContent(), "Работает");
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "de", language: "de", revision: 1 }));
  assert.equal(await page.locator("[data-server-state]").textContent(), "Läuft");
  assert.equal(await page.locator("[data-server-config-save]").textContent(), "Speichern");
  assert.equal(await field.inputValue(), "https://draft.example");
  assert.equal(await field.getAttribute("aria-label"), "Synchronisierungsserver");
  assert.match(await page.locator("[data-server-facts]").textContent(), /2\.6\.1 · fixture-branch · Build 34/u);
  assert.match(await page.locator("[data-server-components]").textContent(), /Der Bot ist deaktiviert/u);
  const account = page.locator('[data-provider-account="claude"]');
  assert.equal(await account.locator(".server-component-status").textContent(), "Abgemeldet");
  assert.equal(await account.locator(".server-login-status").textContent(), "Wartet auf Anmeldung im Browser");
  assert.equal(await account.locator(".server-account-code").count(), 0);
});

test("Codex live activity labels use the confirmed interface language", { timeout: 20_000 }, async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 900, height: 850 } });
  t.after(() => browser.close());
  const current = snapshot();
  current.settings.interfaceLanguage = { value: "ru", language: "ru", revision: 1 };
  const diagnostics = await openFixture(page, { fixtureSnapshot: current });
  const detail = page.locator("[data-chat-live] [data-live-stage-detail]");
  const body = page.locator("[data-chat-live] [data-live-body]");
  const publish = stage => page.evaluate(stage => window.AgentHub.setLive("stream-a", {
    provider: "codex", threadId: "thread-a", turnId: "language-live-turn",
    operationKind: "user-turn", projectionState: "active",
    stage: "Ход выполняется · " + stage, text: "Ответ агента дословно",
  }), stage);
  await publish("Анализирую поток…");
  await detail.waitFor();
  assert.equal(await detail.textContent(), "Анализирую поток…");
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 2 }));
  assert.equal(await detail.textContent(), "Analyzing the stream…");
  await publish("✓ Команда выполнена");
  assert.equal(await detail.textContent(), "✓ Command completed");
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 3 }));
  assert.equal(await detail.textContent(), "✓ Команда выполнена");
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 4 }));
  for (const [source, expected] of [
    ["⚙ Выполняется команда: echo 'Исходный текст'", "⚙ Running command: echo 'Исходный текст'"],
    ["✓ Инструмент MCP/имя завершён", "✓ Tool MCP/имя completed"],
    ["Этап анализа завершён; ход продолжается.", "Analysis complete. The turn is still running."],
    ["Codex прислал обновление.", "Codex sent an update."],
    ["Подробность от провайдера", "Подробность от провайдера"],
  ]) {
    await publish(source);
    assert.equal(await detail.textContent(), expected);
  }
  const command = "echo 'Исходный текст'";
  const waiting = reduceCodexLiveItemEvent({ liveItems: [{
    id: "waiting", type: "commandExecution", command, status: "running",
  }] }, "item/commandExecution/terminalInteraction", { itemId: "waiting", stdin: "answer" });
  await page.evaluate(activity => window.AgentHub.setLive("stream-a", {
    provider: "codex", threadId: "thread-a", turnId: "language-live-turn",
    operationKind: "user-turn", projectionState: "active",
    stage: "Ход выполняется", activities: [activity], text: "Ответ агента дословно",
  }), waiting);
  assert.equal(await detail.textContent(), "Command is waiting for terminal input · " + command);
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 5 }));
  assert.equal(await detail.textContent(), "Команда ожидает терминальный ввод · " + command);
  assert.equal(await body.innerText(), "Ответ агента дословно");
  assert.deepEqual(diagnostics, []);
});

test("instruction editors and visualization statuses use the selected language", async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  t.after(() => browser.close());
  const current = snapshot();
  current.settings.interfaceLanguage = { value: "en", language: "en", revision: 1 };
  await openFixture(page, { fixtureSnapshot: current });
  const retained = "Исходный текст";
  await page.evaluate(content => {
    window.AgentHubRootAgentsEditor.setDocument({ content, maximumBytes: 64 });
    window.AgentHubPreTurnInstructionsEditor.setGlobalDocument({ content, maximumBytes: 64 });
    document.body.append(window.AgentHubVisualization.card("\uE200visualize\uE202invalid\uE201"));
  }, retained);
  const rootStatus = page.locator("[data-root-agents-status]");
  const globalStatus = page.locator("[data-global-pre-turn-status]");
  const visualization = page.locator("hub-message-visualization [role=status]");
  assert.equal(await rootStatus.textContent(), "27 / 64 bytes");
  assert.equal(await globalStatus.textContent(), "27 / 64 bytes");
  assert.equal(await visualization.textContent(), "Visualization unavailable");
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 2 }));
  assert.equal(await rootStatus.textContent(), "27 / 64 байт");
  assert.equal(await globalStatus.textContent(), "27 / 64 байт");
  assert.equal(await visualization.textContent(), "Визуализация недоступна");
  assert.equal(await page.locator("[data-root-agents-input]").inputValue(), retained);
  assert.equal(await page.locator("[data-global-pre-turn-input]").inputValue(), retained);
});

test("Local Window translates known errors and preserves reported details", async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  t.after(() => browser.close());
  const files = new Map([
    ["/", ["local-window/panel.html", "text/html"]],
    ["/panel.js", ["local-window/panel.js", "text/javascript"]],
    ["/interface-language.js", ["web-app/interface-language.js", "text/javascript"]],
  ]);
  const source = "Подробность из журнала запуска";
  await page.route("http://hub-panel.test/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/status") return route.fulfill({ json: {
      state: "stopped", language: "en", error: source,
      operation: { id: "local-operation", action: "launch-branch", phase: "failed",
        error: "Выбранная сборка завершилась до Ready" },
    } });
    if (path === "/api/branches") return route.fulfill({ json: { branches: [],
      warning: "Ветка изменилась. Обнови список и проверь коммит." } });
    const file = files.get(path);
    if (!file) return route.fulfill({ status: 404 });
    const body = await readFile(new URL(`../../assets/${file[0]}`, import.meta.url), "utf8");
    return route.fulfill({ contentType: file[1], body: body.replace("__PANEL_LANGUAGE__", "en") });
  });
  await page.goto("http://hub-panel.test/");
  await page.getByText("The selected build exited before it was ready", { exact: true }).waitFor();
  await page.getByText("The branch changed. Refresh the list and check the commit.", { exact: true }).waitFor();
  assert.equal(await page.locator("#runtime-error").textContent(), source);
});

test("the live Codex card translates preparation before provider acceptance", async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  t.after(() => browser.close());
  page.setDefaultTimeout(4_000);
  const current = snapshot();
  current.settings.interfaceLanguage = { value: "en", language: "en", revision: 1 };
  const diagnostics = await openFixture(page, { fixtureSnapshot: current });
  await page.evaluate(() => window.AgentHub.showSelectedTask());
  current.version = "codex-preparing";
  const task = current.tasks[0];
  task.running = true;
  task.run = { id: "preparing-codex", status: "running", operationKind: "user-turn",
    projectionState: "active", provider: "codex", threadId: task.threadId, stage: "running",
    clientUserMessageId: "preparing-codex-command" };
  await applyFixtureSnapshot(page, current);
  const stage = page.locator("[data-chat-live] [data-live-stage]");
  await stage.waitFor();
  assert.equal(await stage.textContent(), "Preparing the turn…");

  const changeLanguage = (language, revision) => page.evaluate(({ language, revision }) =>
    window.AgentHubInterfaceLanguage.accept({ value: language, language, revision }), { language, revision });
  await changeLanguage("ru", 2);
  assert.equal(await stage.textContent(), "Подготовка хода…");
  await changeLanguage("en", 3);
  assert.equal(await stage.textContent(), "Preparing the turn…");

  current.version = "codex-accepted";
  current.settings.interfaceLanguage.revision = 3;
  task.run.turnId = "accepted-turn";
  task.run.providerAccepted = true;
  task.run.providerStart = { state: "accepted-awaiting-first-event", turnId: task.run.turnId };
  task.run.stage = "Codex принял ход. Ожидаем обновления…";
  await applyFixtureSnapshot(page, current);
  await page.locator("[data-chat-live] [data-live-stage-detail]")
    .getByText("Codex accepted the turn. Waiting for an update…", { exact: true }).waitFor();
  assert.equal(await stage.textContent(), "Waiting for Codex");
  assert.deepEqual(diagnostics, []);
});
