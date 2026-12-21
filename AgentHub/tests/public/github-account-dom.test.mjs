import assert from "node:assert/strict";
import test from "node:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { launchBrowser, snapshot } from "./composer-production.fixture.mjs";
import { openClientEventFixture } from "./client-event.fixture.mjs";

for (const localWeb of [true, false]) test(
  `authenticated ${localWeb ? "loopback" : "remote"} client uses the Hub-owned GitHub window`, { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const url = "https://github.com/login/oauth/authorize?state=local-fixture";
    let popups = 0;
    page.on("popup", () => { ++popups; });
    const fixtureSnapshot = snapshot();
    const githubAccount = { status: "disconnected", account: null };
    fixtureSnapshot.server.githubAccount = githubAccount;
    const errors = await openClientEventFixture(page, {
      fixtureSnapshot, surface: "web", localWeb, localSessionAuthorized: false,
    });
    await page.evaluate(authorizationUrl => {
      let prepared = false;
      const bridge = window.__fixtureBridge;
      const send = bridge.postMessage.bind(bridge);
      bridge.postMessage = message => {
        let result;
        if (message.action === "connect-github-account") {
          result = { githubAccount: window.__agentHubFixture.snapshot.server.githubAccount,
            login: { attemptId: "local-attempt", status: "preparing", waitMs: 350 } };
        } else if (message.action === "poll-github-account-login") {
          if (!prepared) {
            prepared = true;
            result = { login: { attemptId: "local-attempt", status: "pending", authorizationUrl, waitMs: 100, managed: true } };
          } else {
            const githubAccount = { status: "connected", account: { id: 22, login: "local-user", name: "Local User", email: "local@example.invalid" } };
            window.__agentHubFixture.snapshot.server.githubAccount = githubAccount;
            result = { githubAccount, login: { status: "connected" }, browserSession: { status: "matched" } };
          }
        } else return send(message);
        window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: message.id, ok: true, result,
        } }));
      };
    }, url);
    await page.locator('[data-view-button="server"]').click();
    const panel = page.locator("[data-github-account]");
    await panel.getByRole("button", { name: "Войти", exact: true }).click();
    await panel.getByText("Готовим Chromium на компьютере с Hub…").waitFor();
    assert.equal(await panel.getByRole("button", { name: "Отменить вход" }).isVisible(), true);
    await panel.getByText("local-user · Local User <local@example.invalid>", { exact: true }).waitFor();
    await panel.getByText("Сессия Chromium подтверждена для local-user").waitFor();
    assert.equal(popups, 0);
    assert.equal(await panel.getByLabel("Код входа GitHub").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const width of [1366, 390]) test(`GitHub connection controls preserve secret-free page state at ${width}px`, { timeout: 45_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 600 });
    const initialSnapshot = snapshot();
    initialSnapshot.server.githubAccount = { status: "disconnected", account: null };
    const errors = await openClientEventFixture(page, { fixtureSnapshot: initialSnapshot });
    await page.evaluate(() => {
      const bridge = window.__fixtureBridge;
      const send = bridge.postMessage.bind(bridge);
      window.__githubActions = [];
      bridge.postMessage = message => {
        if (message.action === "open-link") {
          window.__githubOpened = message.params.href;
          window.dispatchEvent(new MessageEvent("message", { data: { type: "agenthub:control-result", id: message.id, ok: true, result: {} } }));
          return;
        }
        if (!["connect-github-account", "disconnect-github-account", "poll-github-account-login", "cancel-github-account-login"].includes(message.action)) return send(message);
        window.__githubActions.push({ action: message.action, tokenPresent: Boolean(message.params.token) });
        let githubAccount = window.__agentHubFixture.snapshot.server.githubAccount;
        let login;
        if (message.action === "connect-github-account") {
          login = { attemptId: "browser-fixture", authorizationUrl: "https://github.com/login/oauth/authorize?state=fixture", expiresAt: Date.now() + 300000, waitMs: 25 };
        } else if (message.action === "poll-github-account-login") {
          login = window.__githubAllow ? { status: "connected" } : { status: "pending", waitMs: 25 };
          if (window.__githubAllow) githubAccount = { status: "connected", account: { id: 22, login: "hub-user", name: "Hub User", email: "hub-user@example.invalid" } };
        } else if (message.action === "disconnect-github-account") githubAccount = { status: "disconnected", account: null };
        window.__agentHubFixture.snapshot.server.githubAccount = githubAccount;
        window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: message.id, ok: true, result: { githubAccount, login },
        } }));
      };
    });
    const navigation = width < 600 ? '[data-mobile-button="server"]' : '[data-view-button="server"]';
    await page.locator(navigation).click();
    const panel = page.locator("[data-github-account]");
    await panel.getByText("Не подключён", { exact: true }).waitFor();
    assert.equal(await panel.locator('input').count(), 0);
    const help = panel.getByLabel("О подключении GitHub", { exact: true });
    const tooltip = panel.getByRole("tooltip");
    assert.equal(await tooltip.isVisible(), false);
    await help.hover();
    await tooltip.waitFor({ state: "visible" });
    assert.match(await tooltip.textContent(), /Веб-сессия агентов хранится в Chromium/u);
    await page.mouse.move(1, 1);
    await help.focus();
    await help.press("Enter");
    assert.equal(await panel.locator("details").evaluate(node => node.open), true);
    await help.press("Escape");
    await panel.locator("details").evaluate(node => { node.open = false; });
    await page.mouse.move(1, 1);
    if (width < 600) {
      await help.tap();
      await tooltip.waitFor({ state: "visible" });
      await help.tap();
    }
    await panel.getByRole("button", { name: "Войти", exact: true }).click();
    const link = panel.getByRole("link", { name: "Открыть GitHub" });
    await link.waitFor({ state: "visible" });
    const authorizationUrl = "https://github.com/login/oauth/authorize?state=fixture";
    assert.equal(await link.getAttribute("href"), authorizationUrl);
    await page.waitForFunction(expected => window.__githubOpened === expected, authorizationUrl);
    assert.equal(await panel.getByLabel("Код входа GitHub").count(), 0);
    await page.evaluate(() => window.AgentHub.setServerStatus(window.__agentHubFixture.snapshot.server));
    assert.equal(await link.getAttribute("href"), authorizationUrl);
    if (process.env.AGENT_HUB_TEST_SCREENSHOTS) {
      await mkdir(process.env.AGENT_HUB_TEST_SCREENSHOTS, { recursive: true });
      await panel.screenshot({ path: path.join(process.env.AGENT_HUB_TEST_SCREENSHOTS, `github-browser-${width}.png`) });
    }
    await page.evaluate(() => { window.__githubAllow = true; });
    await panel.getByText("Подключён", { exact: true }).waitFor();
    assert.equal(await link.isVisible(), false);
    assert.equal((await panel.textContent()).includes("Hub User <hub-user@example.invalid>"), true);
    await page.evaluate(() => {
      const state = { status: "recovering", account: window.__agentHubFixture.snapshot.server.githubAccount.account };
      window.AgentHub.setGitHubAccount(state);
    });
    await panel.getByText("Доступ временно потерян — восстанавливаем вход", { exact: true }).waitFor();
    assert.equal(await panel.getByText("Подключён", { exact: true }).count(), 0);
    await page.evaluate(() => {
      window.__githubAllow = false;
      const state = { status: "expired", account: window.__agentHubFixture.snapshot.server.githubAccount.account };
      window.AgentHub.setGitHubAccount(state);
    });
    await panel.getByText("Авторизация истекла — войди через GitHub снова", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "Войти", exact: true }).click();
    await panel.getByRole("button", { name: "Отменить вход" }).click();
    await panel.getByRole("button", { name: "Войти", exact: true }).waitFor();
    await panel.getByRole("button", { name: "Войти", exact: true }).click();
    await page.evaluate(() => { window.__githubAllow = true; });
    await panel.getByText("Подключён", { exact: true }).waitFor();
    if (process.env.AGENT_HUB_TEST_SCREENSHOTS) {
      await mkdir(process.env.AGENT_HUB_TEST_SCREENSHOTS, { recursive: true });
      await panel.screenshot({ path: path.join(process.env.AGENT_HUB_TEST_SCREENSHOTS, `github-${width}.png`) });
    }
    await panel.getByRole("button", { name: "Отключить", exact: true }).click();
    await panel.getByText("Не подключён", { exact: true }).waitFor();
    const state = await page.evaluate(() => ({ text: document.body.innerText,
      storage: JSON.stringify({ ...localStorage, ...sessionStorage }), actions: window.__githubActions,
      overflow: document.documentElement.scrollWidth > innerWidth }));
    assert.equal(state.text.includes("Personal access token"), false);
    assert.equal(state.storage.includes("state=fixture"), false);
    assert.deepEqual(state.actions.filter(value => value.action !== "poll-github-account-login").map(value => value.action), ["connect-github-account", "connect-github-account", "cancel-github-account-login", "connect-github-account", "disconnect-github-account"]);
    assert.equal(state.actions.some(value => value.tokenPresent), false);
    assert.equal(state.overflow, false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("the connected account card checks and repairs the Chromium session without OAuth", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const fixtureSnapshot = snapshot();
    fixtureSnapshot.server.githubAccount = { status: "connected",
      connectionId: "before",
      account: { id: 22, login: "hub-user", name: "Hub User", email: "hub-user@example.invalid" } };
    const errors = await openClientEventFixture(page, { fixtureSnapshot });
    await page.evaluate(() => {
      const bridge = window.__fixtureBridge;
      const send = bridge.postMessage.bind(bridge);
      window.__browserSession = { status: "signed-out" };
      window.__browserRequests = [];
      bridge.postMessage = message => {
        if (message.action === "connect-github-account") window.__browserRequests.push("OAuth");
        if (message.action !== "github-browser-session") return send(message);
        window.__browserRequests.push(message.params.open ? "open" : "check");
        const browserSession = { ...window.__browserSession, open: message.params.open };
        const githubAccount = window.__agentHubFixture.snapshot.server.githubAccount;
        const reply = () => window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: message.id, ok: true, result: { browserSession, githubAccount },
        } }));
        if (window.__holdBrowserResult) window.__releaseBrowserResult = reply;
        else reply();
      };
    });
    await page.locator('[data-view-button="server"]').click();
    const panel = page.locator("[data-github-account]");
    await panel.getByText("В Chromium требуется вход в GitHub").waitFor();
    const check = panel.getByRole("button", { name: "Проверить сессию Chromium" });
    await panel.getByRole("button", { name: "Войти в Chromium" }).click();
    await panel.getByText("В окне Chromium на компьютере с Hub выбери hub-user. Затем проверь сессию.").waitFor();
    await page.evaluate(() => { window.__browserSession = { status: "mismatch", login: "other-user" }; });
    await check.click();
    await panel.getByText("В Chromium открыт аккаунт other-user. Выбери hub-user.").waitFor();
    await panel.getByRole("button", { name: "Сменить аккаунт в Chromium" }).click();
    await page.evaluate(() => { window.__browserSession = { status: "matched" }; });
    await check.click();
    await panel.getByText("Сессия Chromium подтверждена для hub-user").waitFor();
    assert.equal(await panel.getByRole("button", { name: "Войти в Chromium" }).count(), 0);
    await page.evaluate(() => { window.__holdBrowserResult = true; });
    await check.click();
    await page.waitForFunction(() => Boolean(window.__releaseBrowserResult));
    await page.evaluate(() => {
      const githubAccount = { status: "connected",
        connectionId: "after",
        account: { id: 22, login: "hub-user", name: "Hub User", email: "hub-user@example.invalid" } };
      window.AgentHub.setGitHubAccount(githubAccount);
      window.__releaseBrowserResult();
    });
    await panel.getByText("Сессия Chromium ещё не проверена").waitFor();
    assert.deepEqual(await page.evaluate(() => window.__browserRequests), ["check", "open", "check", "open", "check", "check"]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("late response from a cancelled OAuth attempt cannot replace the next connected account", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    const initialSnapshot = snapshot();
    initialSnapshot.server.githubAccount = { status: "disconnected", account: null };
    const errors = await openClientEventFixture(page, { fixtureSnapshot: initialSnapshot });
    await page.evaluate(() => {
      const bridge = window.__fixtureBridge, send = bridge.postMessage.bind(bridge);
      let attempt = 0;
      const reply = (message, result) => window.dispatchEvent(new MessageEvent("message", { data: {
        type: "agenthub:control-result", id: message.id, ok: true, result,
      } }));
      const account = login => ({ status: "connected", account: { id: login === "new-user" ? 22 : 11, login, name: login, email: `${login}@example.invalid` } });
      bridge.postMessage = message => {
        if (!/github-account/u.test(message.action)) return send(message);
        if (message.action === "connect-github-account") return reply(message, {
          githubAccount: { status: "disconnected", account: null },
          login: { attemptId: `attempt-${++attempt}`, authorizationUrl: "https://github.com/login/oauth/authorize?state=fixture", waitMs: 10 },
        });
        if (message.action === "cancel-github-account-login") return reply(message, { githubAccount: { status: "disconnected", account: null } });
        if (message.action === "poll-github-account-login") {
          if (message.params.attemptId === "attempt-1") {
            window.__releaseOldGithubPoll = () => reply(message, { githubAccount: account("old-user"), login: { status: "connected" } });
          } else {
            window.__agentHubFixture.snapshot.server.githubAccount = account("new-user");
            reply(message, { githubAccount: account("new-user"), login: { status: "connected" } });
          }
        }
      };
    });
    await page.locator('[data-mobile-button="server"]').click();
    const panel = page.locator("[data-github-account]");
    await panel.getByRole("button", { name: "Войти", exact: true }).click();
    await page.waitForFunction(() => Boolean(window.__releaseOldGithubPoll));
    await panel.getByRole("button", { name: "Отменить вход" }).click();
    await panel.getByRole("button", { name: "Войти", exact: true }).click();
    await panel.getByText("new-user · new-user <new-user@example.invalid>", { exact: true }).waitFor();
    await page.evaluate(async () => { window.__releaseOldGithubPoll(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(await panel.getByText("new-user · new-user <new-user@example.invalid>", { exact: true }).isVisible(), true);
    assert.equal((await panel.innerText()).includes("old-user"), false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
