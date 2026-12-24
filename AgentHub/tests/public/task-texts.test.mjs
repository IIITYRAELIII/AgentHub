import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

for (const width of [1280, 390]) test("agreed Task texts share the ordinary editor at " + width, { timeout: 35000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "task-texts-"));
  const store = new TaskBoardStore({ databaseFile: path.join(root, "board.sqlite") });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const board = new TaskBoardService({ store, workspaceCatalog: {
    workspace: id => ({ id, settings: {} }), hierarchy: () => [],
  } });
  const task = await board.create({ source: "hub", text: "Экспорт отчёта\nДобавить выгрузку отчёта в CSV.",
    requirements: "Выгружать отфильтрованные строки.\nСохранять порядок колонок.",
    specification: "Добавить кнопку экспорта. Формировать CSV в UTF-8 по текущей выборке.", workspaceId: "workspace-1" });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const mobile = width === 390;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(5600);
  const data = snapshot();
  const refresh = () => {
    data.boardTasks = mobile ? board.snapshot({ compactPresentation: true }) : [board.card(task.id)];
    return data;
  };
  let saved;
  const errors = await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot: refresh(),
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "board-task-read") return route.fulfill({ json: { ok: true, result: { task: board.card(task.id) } } });
      if (action !== "board-task-update") return route.fallback();
      await board.update(params);
      saved = params;
      await route.fulfill({ json: { ok: true, result: refresh() } });
    }),
  });
  if (mobile) {
    assert.equal(data.boardTasks[0].requirements, undefined);
    assert.equal(data.boardTasks[0].specification, undefined);
  }
  await page.locator(mobile ? '[data-mobile-dialogs-tab="dashboard"]' : '[data-view-button="dashboard"]').click();
  await page.locator('[data-task-board] [data-board-task-id="' + task.id + '"]').click();
  const card = page.locator("[data-task-card-editor]:visible");
  const requirements = card.getByRole("region", { name: "Требования" });
  const specification = card.getByRole("region", { name: "Спецификация" });
  await specification.getByText(task.specification).waitFor();
  assert.equal(await requirements.innerText(), task.requirements);
  assert.equal(await card.getByRole("region", { name: "Запрос и заметки" }).innerText(), task.description);
  assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  assert.equal(await card.getByRole("button", { name: /Согласовать|Добавить вопрос|Свой ответ/u }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Начать работу", exact: true }).isEnabled(), true);
  await card.getByRole("button", { name: "Изменить", exact: true }).click();
  const field = name => card.getByRole("textbox", { name, exact: true });
  assert.equal(await field("Запрос и заметки").inputValue(), task.description);
  assert.equal(await field("Требования").inputValue(), task.requirements);
  assert.equal(await field("Спецификация").inputValue(), task.specification);
  await field("Требования").fill("Сохранить порядок и формат колонок");
  await board.update({ id: task.id, specification: "Уточнение из чата" });
  await card.getByRole("button", { name: "Сохранить изменения" }).click();
  await page.waitForFunction(() => !document.querySelector("[data-task-card-editor] [data-task-card-title]")?.offsetHeight);
  assert.equal(saved.specification, undefined);
  assert.equal(store.task(task.id).requirements, "Сохранить порядок и формат колонок");
  assert.equal(store.task(task.id).specification, "Уточнение из чата");
  assert.equal(store.task(task.id).description, task.description);
  assert.deepEqual(errors, []);
});
