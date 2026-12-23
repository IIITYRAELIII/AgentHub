import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

for (const width of [1280, 390]) test("Task agreement in a saved card at " + width, { timeout: 35000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agreement-browser-"));
  const store = new TaskBoardStore({ databaseFile: path.join(root, "board.sqlite") });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const board = new TaskBoardService({ store, workspaceCatalog: {
    workspace: id => ({ id, settings: {} }), hierarchy: () => [],
  } });
  const task = await board.create({ text: "Карточка\nОписание", requirements: "Цель",
    questions: [{ question: "Где?", options: ["В Hub", "В браузере"] }], workspaceId: "workspace-1" });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const mobile = width === 390;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(4600);
  const data = snapshot();
  const refresh = () => {
    data.boardTasks = mobile ? board.snapshot({ compactPresentation: true }) : [board.card(task.id)];
    return data;
  };
  const errors = await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot: refresh(),
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "board-task-read") return route.fulfill({ json: { ok: true, result: { task: board.card(task.id) } } });
      if (action !== "board-task-update") return route.fallback();
      await board.update(params);
      await route.fulfill({ json: { ok: true, result: refresh() } });
    }),
  });
  await page.locator(mobile ? '[data-mobile-dialogs-tab="dashboard"]' : '[data-view-button="dashboard"]').click();
  await page.locator('[data-task-board] [data-board-task-id="' + task.id + '"]').click();
  const panel = page.locator("[data-task-agreement]:visible");
  const button = name => panel.getByRole("button", { name, exact: true });
  const spec = panel.locator('[data-agreement-section="specification"]');
  await panel.getByText("Цель", { exact: true }).waitFor();
  assert.equal(await button("Согласовать v1").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Начать работу", exact: true }).isDisabled(), true);
  await button("В Hub").click();
  await panel.getByText("Решение — В Hub").waitFor();
  await button("Свой ответ").click();
  await panel.getByLabel("Свой ответ", { exact: true }).fill("В Hub и в браузере");
  await button("Сохранить ответ").click();
  await panel.getByText("Решение — В Hub и в браузере").waitFor();
  await button("Согласовать v1").click();
  await spec.getByRole("button", { name: "Заполнить" }).click();
  await panel.getByLabel("Постановка", { exact: true }).fill("Реализовать через Hub");
  await button("Добавить вопрос").click();
  await panel.getByLabel("Вопрос", { exact: true }).fill("Вариант?");
  await panel.getByLabel("Варианты ответа, по одному в строке").fill("Первый\nВторой");
  await button("Сохранить версию").click();
  await button("Первый").click();
  await button("Согласовать v1").click();
  await spec.getByText(/Согласовано/u).waitFor();
  assert.equal(store.task(task.id).agreement.stage, "implementation");
  assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await spec.locator("summary").click();
  await spec.getByRole("button", { name: "Изменить текст" }).click();
  await panel.getByLabel("Причина изменения").fill("Новые данные");
  await panel.getByLabel("Постановка", { exact: true }).fill("Другая реализация");
  await button("Сохранить версию").click();
  await spec.getByText("Согласованная версия v1").waitFor();
  await spec.getByText("Решение — Первый").waitFor();
  assert.equal(store.task(task.id).agreement.stage, "specification");
  await spec.getByRole("button", { name: "Изменить текст" }).click();
  const field = panel.getByLabel("Постановка", { exact: true });
  const long = "Новый текст ".repeat(600);
  await field.fill(long);
  await board.update({ id: task.id, title: "Новый заголовок", description: "Другое описание" });
  await page.evaluate(data => window.AgentHubTaskBoard.setSnapshot({
    tasks: data.boardTasks, workspaces: data.workspaces,
  }), refresh());
  await panel.getByRole("alert").waitFor();
  assert.equal(await field.inputValue(), long);
  await button("Отмена").click();
  await spec.getByText("Другая реализация").waitFor();
  assert.deepEqual(errors, []);
});
