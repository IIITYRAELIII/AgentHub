import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("Accounts offers independent CLI checks, install and restore with a timed current result", { timeout: 40_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const calls = [];
  const states = Object.fromEntries(["codex", "claude", "opencode"]
    .map(provider => [provider, { supported: true, activeVersion: "2.9.0" }]));
  const data = snapshot();
  data.ownerAccess = true;
  data.settings.openCodeEnabled = true;
  data.server = { process: { status: "running", version: "fixture" },
    accounts: [{ provider: "codex", status: "idle",
      currentAccount: { state: "signed-in", email: "codex@example.test" } },
    { provider: "claude", status: "idle" }] };
  const errors = await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot: data,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "opencode-credentials") return route.fulfill({ json: { ok: true, result: {
        providers: [{ id: "openai", name: "OpenAI", connected: true, saved: true, available: true }],
      } } });
      if (!["provider-cli-update-status", "provider-cli-update"].includes(action)) return route.fallback();
      const { provider, operation, version } = params;
      const state = states[provider];
      if (operation) {
        calls.push({ provider, operation, version });
        if (operation === "check" && provider === "codex") {
          state.phase = "current";
          setTimeout(() => { state.phase = "idle"; }, 15_000).unref();
        } else if (operation === "check") {
          state.phase = "available";
          state.version = "2.9.1";
        } else {
          state.phase = "idle";
          [state.activeVersion, state.previousVersion] = [
            operation === "install" ? version : state.previousVersion, state.activeVersion,
          ];
        }
      }
      await route.fulfill({ json: { ok: true, result: { ...state, remainingMs: 15_000 } } });
    }),
  });
  await page.locator('[data-view-button="server"]').click();
  const accounts = page.locator("[aria-labelledby=server-accounts-title]");
  const account = provider => accounts.locator(`[data-provider-account="${provider}"]`);
  const codex = account("codex");
  const claude = account("claude");
  const openCode = account("opencode");
  const summary = card => card.locator("summary");
  const check = card => card.getByRole("button", { name: "Проверить обновления...", exact: true });
  const previous = (card, version) =>
    card.getByRole("button", { name: `Откатиться к ${version}`, exact: true });
  for (const [card, label] of [[codex, "Codex"], [claude, "Claude"], [openCode, "OpenCode"]]) {
    await summary(card).getByText(`${label} - 2.9.0`, { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await card.evaluate(node => node.open), false);
    assert.equal(await check(card).isVisible(), false);
  }
  await summary(codex).getByText("codex@example.test", { exact: true }).waitFor();
  await summary(openCode).getByText("OpenAI", { exact: true }).waitFor();
  await summary(codex).press("Enter");
  await summary(claude).click();
  await summary(openCode).click();
  await check(openCode).waitFor();
  assert.deepEqual(calls, []);
  for (const card of [codex, claude, openCode]) {
    assert.equal(await card.getByRole("button", { name: /^Откатиться/u }).count(), 0);
  }
  await check(codex).click();
  const current = codex.getByRole("button", { name: "Обновления нет" });
  await current.waitFor();
  assert.equal(await current.isDisabled(), true);
  await check(claude).click();
  await claude.getByRole("button", { name: "Установить 2.9.1", exact: true }).click();
  await summary(claude).getByText("Claude - 2.9.1", { exact: true }).waitFor();
  await previous(claude, "2.9.0").click();
  await summary(claude).getByText("Claude - 2.9.0", { exact: true }).waitFor();
  await check(openCode).click();
  await openCode.getByRole("button", { name: "Установить 2.9.1", exact: true }).waitFor();
  assert.equal(await accounts.getByText(/Доступна версия/u).count(), 0);
  await summary(codex).focus();
  await page.evaluate(() => window.AgentHub.setServerStatus({
    accounts: [{ provider: "codex", status: "pending" }, { provider: "claude", status: "succeeded" }],
  }));
  assert.equal(await summary(codex).evaluate(node => document.activeElement === node), true);
  await claude.getByRole("button", { name: "Войти", exact: true }).waitFor();
  await summary(openCode).click();
  assert.equal(await openCode.getByRole("button", { name: "Установить 2.9.1", exact: true }).isVisible(), false);
  await summary(openCode).click();
  await openCode.getByRole("button", { name: "Установить 2.9.1", exact: true }).waitFor();
  assert.equal(await current.isDisabled(), true);
  await check(codex).waitFor({ timeout: 17_000 });
  assert.deepEqual(calls, [
    { provider: "codex", operation: "check", version: undefined },
    { provider: "claude", operation: "check", version: undefined },
    { provider: "claude", operation: "install", version: "2.9.1" },
    { provider: "claude", operation: "previous", version: undefined },
    { provider: "opencode", operation: "check", version: undefined },
  ]);
  assert.deepEqual(errors, []);
});

test("a pinned Codex version is visible with its update actions unavailable", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const data = snapshot();
  data.ownerAccess = true;
  data.server = { accounts: [{ provider: "codex", status: "idle" }] };
  await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot: data,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      if (route.request().postDataJSON().action !== "provider-cli-update-status") return route.fallback();
      return route.fulfill({ json: { ok: true, result: { supported: false, activeVersion: "0.177.4" } } });
    }),
  });
  await page.locator('[data-view-button="server"]').click();
  const card = page.locator('[data-provider-account="codex"]');
  const summary = card.locator("summary");
  await summary.getByText("Codex - 0.177.4", { exact: true }).waitFor();
  await summary.press("Space");
  await card.getByRole("button", { name: "Войти", exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: "Проверить обновления...", exact: true }).isVisible(), false);
  assert.equal(await card.getByRole("button", { name: /^Откатиться/u }).isVisible(), false);
});
