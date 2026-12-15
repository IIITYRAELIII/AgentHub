import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  GLOBAL_PRE_TURN_MAXIMUM_BYTES,
  PreTurnInstructionStore,
} from "../../../src/infrastructure/persistence/pre-turn-instruction-store.mjs";

test("pre-turn instruction store keeps the release Guide read-only and Global durable", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-pre-turn-"));
  const guideFile = path.join(directory, "AGENT_HUB_GUIDE.md");
  const globalFile = path.join(directory, "data", "global-pre-turn-instructions.md");
  await writeFile(guideFile, "Release guide\n", "utf8");
  const store = new PreTurnInstructionStore({ guideFile, globalFile });
  await store.loadGuide();

  assert.deepEqual(await store.snapshot(), {
    guide: {
      content: "Release guide\n",
      bytes: 14,
      maximumBytes: 65_536,
      exists: true,
    },
    guideSections: [{ id: "intro", title: "Об Agent Hub", content: "Release guide", enabled: true }],
    global: {
      content: "",
      bytes: 0,
      maximumBytes: GLOBAL_PRE_TURN_MAXIMUM_BYTES,
      exists: false,
    },
  });

  const updated = await store.updateGlobal("Общие правила\n");
  assert.equal(updated.content, "Общие правила\n");
  assert.equal(await readFile(globalFile, "utf8"), "Общие правила\n");
  assert.equal((await store.snapshot()).global.exists, true);
  await writeFile(guideFile, "Changed after startup\n", "utf8");
  assert.equal(store.guide().content, "Release guide\n");
  assert.equal((await store.snapshot()).guide.content, "Release guide\n");
});

test("Guide switches persist independently and preserve the packaged text", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-guide-switches-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const guideFile = path.join(directory, "AGENT_HUB_GUIDE.md");
  const globalFile = path.join(directory, "global.md");
  const source = "# Hub Guide\r\n\r\nAbout Hub\r\n\r\n## Tools\r\n\r\nTool instructions\r\n\r\n## Links";
  await writeFile(guideFile, source, "utf8");
  const store = new PreTurnInstructionStore({ guideFile, globalFile });
  await store.loadGuide();
  assert.equal(store.guide().content, source);
  assert.deepEqual(store.guideSections().map(({ id, content, enabled }) => [id, content, enabled]), [
    ["intro", "About Hub", true], ["tools", "Tool instructions", true], ["links", "", true],
  ]);
  await store.updateGlobal("Global instructions");
  await store.setGuideSection({ id: "tools", enabled: false });
  await assert.rejects(store.setGuideSection({ id: "unknown", enabled: false }), /не найден/u);
  assert.equal(store.guide().content, "# Hub Guide\r\n\r\nAbout Hub\r\n\r\n## Links");

  const reopened = new PreTurnInstructionStore({ guideFile, globalFile });
  await reopened.loadGuide();
  assert.deepEqual(await reopened.snapshot(), await store.snapshot());
  await reopened.setGuideSection({ id: "intro", enabled: false });
  await reopened.setGuideSection({ id: "links", enabled: false });
  assert.equal(reopened.guide().content, "");
  assert.equal(reopened.guide().disabled, true);
  assert.equal((await reopened.global()).content, "Global instructions");
  assert.equal(await readFile(guideFile, "utf8"), source);
  await reopened.setGuideSection({ id: "tools", enabled: true });
  assert.match(reopened.guide().content, /## Tools\r\n\r\nTool instructions/u);
});

test("pre-turn instruction store requires Guide and bounds Global by UTF-8 bytes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-pre-turn-"));
  const guideFile = path.join(directory, "AGENT_HUB_GUIDE.md");
  const store = new PreTurnInstructionStore({
    guideFile,
    globalFile: path.join(directory, "global.md"),
  });
  assert.throws(() => store.guide(), /not loaded/u);
  await assert.rejects(() => store.loadGuide(), /ENOENT/u);
  await writeFile(guideFile, "Guide", "utf8");
  await store.loadGuide();
  await assert.rejects(
    () => store.updateGlobal("я".repeat((GLOBAL_PRE_TURN_MAXIMUM_BYTES / 2) + 1)),
    /size limit/u,
  );
});
