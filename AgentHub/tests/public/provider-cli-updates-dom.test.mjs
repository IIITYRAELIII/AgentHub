import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("Accounts offers independent CLI checks, install and restore with a timed current result", { timeout: 40_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const calls = [];
  const states = Object.fromEntries(["codex", "claude", "opencode"].map(provider => [provider, { supported: true }]));
  const data = snapshot();
  data.openCodeCredentialsAvailable = true;
  data.server = { process: { status: "running", version: "fixture" },
    accounts: [{ provider: "codex", status: "idle" }, { provider: "claude", status: "idle" }] };
  const errors = await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot: data,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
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
          state.previousVersion = "2.9.0";
        }
      }
      await route.fulfill({ json: { ok: true, result: { ...state, remainingMs: 15_000 } } });
    }),
  });
  await page.evaluate(() => window.AgentHub.setOpenCodeAvailable(true, true));
  await page.locator('[data-view-button="server"]').click();
  const accounts = page.locator("[aria-labelledby=server-accounts-title]");
  const account = name => accounts.locator(".server-component").filter({ has: page.getByText(name, { exact: true }) });
  const codex = account("Codex");
  const claude = account("Claude");
  const openCode = account("OpenCode");
  const check = card => card.getByRole("button", { name: "Проверить обновления...", exact: true });
  const previous = card => card.getByRole("button", { name: "Установить предыдущую", exact: true });
  await check(openCode).waitFor();
  assert.deepEqual(calls, []);
  assert.equal(await previous(claude).isDisabled(), true);
  await check(codex).click();
  const current = codex.getByRole("button", { name: "Обновления нет" });
  await current.waitFor();
  assert.equal(await current.isDisabled(), true);
  await check(claude).click();
  await claude.getByRole("button", { name: "Установить", exact: true }).click();
  await previous(claude).click();
  await check(openCode).click();
  await openCode.getByRole("button", { name: "Установить", exact: true }).waitFor();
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
