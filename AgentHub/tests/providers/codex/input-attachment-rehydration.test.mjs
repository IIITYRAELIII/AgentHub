import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { createAttachmentStorageName } from "../../../src/domain/attachment-files.mjs";
import { LocalTaskSyncStore } from "../../../src/infrastructure/persistence/task-sync-store.mjs";
import { TaskViewController } from "../../../src/interfaces/telegram/task-view-controller.mjs";
import { createCodexAssistantAttachmentImporter } from "../../../src/providers/codex/codex-assistant-attachments.mjs";
import { parseCodexRolloutActivity, readCodexRolloutActivity } from "../../../src/providers/codex/codex-rollout-activity.mjs";
import { readArchivedCodexInput } from "../../../src/providers/codex/codex-rollout-archive-input.mjs";
import { findCodexRolloutPath } from "../../../src/providers/codex/codex-turn-usage.mjs";

const threadId = "11111111-1111-7111-8111-111111111111";
const turnId = "22222222-2222-7222-8222-222222222222";
const otherTurnId = "33333333-3333-7333-8333-333333333333";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQ0AAAAASUVORK5CYII=", "base64");

function rollout(messages, { paired = false } = {}) {
  const rows = [{ type: "session_meta", payload: { id: threadId, originator: "codex_vscode" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } }];
  for (const message of messages) {
    if (paired) rows.push({ type: "response_item", payload: {
      type: "message", role: "user", id: `provider:${message.id}`,
      content: [{ type: "input_text", text: message.text || "" }, { type: "input_image", image_url: "data:image/png;base64,AA==" }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    } });
    rows.push({ type: "event_msg", payload: { type: "item_completed", thread_id: threadId, turn_id: turnId,
      item: { type: "UserMessage", id: `native:${message.id}`, client_id: message.id, content: [
        ...(message.text ? [{ type: "text", text: message.text }] : []),
        ...message.paths.map((value) => ({ type: "local_image", path: value })),
      ] },
    } });
  }
  rows.push({ type: "event_msg", payload: { type: "task_complete", turn_id: turnId, last_agent_message: "Synthetic final" } });
  return rows.map((row, ordinal) => JSON.stringify({ timestamp: "2026-10-22T19:30:59.342Z", ordinal, ...row })).join("\n") + "\n";
}

for (const paired of [false, true]) test(`completed native image inputs retain exact command identity (paired=${paired})`, () => {
  const messages = [
    { id: "client-image-only", text: "", paths: ["retained/one.png"] },
    { id: "client-text-images", text: "Same text", paths: ["retained/one.png", "retained/two.png", "retained/one.png"] },
    { id: "client-distinct", text: "Same text", paths: ["retained/two.png"] },
  ];
  const activity = parseCodexRolloutActivity(rollout(messages, { paired }));
  assert.equal(activity.userMessages[turnId]?.length, 3);
  for (const [index, expected] of messages.entries()) {
    const actual = activity.userMessages[turnId][index];
    assert.equal(actual.clientUserMessageId, expected.id);
    assert.equal(actual.itemId, expected.id);
    assert.deepEqual(actual.attachmentSources, [...new Set(expected.paths)].map((value) => ({ type: "path", value })));
  }
  assert.equal(activity.userMessages[otherTurnId], undefined);
});

test("completed input content does not invent attachment paths or classify assistant output as user input", () => {
  const rows = [
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    ...["AgentMessage", "UserMessage"].map((type) => ({ type: "event_msg", payload: {
      type: "item_completed", turn_id: turnId,
      item: { type, client_id: "foreign", content: [{ type: "image", image_url: "https://untrusted.invalid/image.png" }, { type: "local_image", path: "" }] },
    } })),
  ];
  const activity = parseCodexRolloutActivity(rows.map(JSON.stringify).join("\n"));
  assert.equal(activity.userMessages[turnId], undefined);
});

test("completed native image evidence enriches the same command without duplicating prior images", () => {
  const clientId = "same-command";
  const rows = [
    { type: "session_meta", payload: { id: threadId } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { type: "event_msg", payload: { type: "user_message", turn_id: turnId,
      client_id: clientId, message: "Screenshot", local_images: ["first.png"] } },
    { type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item: {
      type: "UserMessage", client_id: clientId,
      content: [{ type: "local_image", path: "first.png" }, { type: "local_image", path: "second.png" }],
    } } },
  ];
  const activity = parseCodexRolloutActivity(rows.map(JSON.stringify).join("\n"));
  const messages = activity.userMessages[turnId];
  assert.equal(messages.length, 1);
  assert.equal(messages[0].clientUserMessageId, clientId);
  assert.equal(messages[0].text, "Screenshot");
  assert.deepEqual(messages[0].attachmentSources, [
    { type: "path", value: "first.png" },
    { type: "path", value: "second.png" },
  ]);
});

test("archived input recovery rejects foreign, ambiguous, and truncated evidence", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-archived-codex-input-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessions = path.join(directory, "sessions");
  await mkdir(sessions);
  const plain = path.join(sessions, "rollout-" + threadId + ".jsonl");
  const archive = plain + ".zst";
  const clientId = "archived-client";
  const source = rollout([{ id: clientId, text: "Image", paths: ["retained/one.png"] }]);
  const options = { threadId, turnId, clientUserMessageIds: [clientId] };
  const locate = () => findCodexRolloutPath(threadId, "", {
    codexHome: directory, compressed: true, requireUnique: true,
  });
  await writeFile(archive, zstdCompressSync(Buffer.from(source)));
  assert.equal(await locate(), archive);
  assert.equal((await readArchivedCodexInput(archive, options)).length, 1);
  for (const foreign of [
    { threadId: otherTurnId }, { turnId: otherTurnId }, { clientUserMessageIds: ["wrong-command"] },
  ]) {
    assert.deepEqual(await readArchivedCodexInput(archive, { ...options, ...foreign }), []);
  }
  const ambiguous = rollout([
    { id: clientId, text: "First", paths: ["retained/one.png"] },
    { id: clientId, text: "Second", paths: ["retained/two.png"] },
  ]);
  await writeFile(archive, zstdCompressSync(Buffer.from(ambiguous)));
  assert.deepEqual(await readArchivedCodexInput(archive, options), []);
  await writeFile(archive, zstdCompressSync(Buffer.from(source)).subarray(0, -8));
  assert.deepEqual(await readArchivedCodexInput(archive, options), []);
  await writeFile(path.join(sessions, "other-" + threadId + ".jsonl.zst"), "duplicate");
  assert.equal(await locate(), "");
  await rm(path.join(sessions, "other-" + threadId + ".jsonl.zst"));
  await writeFile(plain, source);
  assert.equal(await locate(), "");
});

test("terminal attachment enrichment is exact, bounded, payload-preserving and rejects ambiguous or foreign commands", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-input-attachments-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(directory, "task-sync.json") });
  const task = { provider: "codex", threadId, projectRoot: directory };
  const file = (id) => ({ id, name: id, type: "image/png" });
  const original = { id: turnId, completed: true, status: "failed", userMessageAuthority: "terminal-ledger",
    prompt: "Owned prompt", answer: "Owned terminal", messages: [{ role: "user", clientUserMessageId: "owned", itemId: "owned-item", text: "Owned text", attachments: [file("original.png")] }] };
  try {
    await store.load();
    await store.recordHistory(task, [original]);
    for (const observed of [
      [{ role: "user", clientUserMessageId: "foreign", text: "Owned text", attachments: [file("wrong.png")] }],
      [{ role: "user", itemId: "owned-item", text: "Owned text", attachments: [file("wrong.png")] }],
      [1, 2].map(() => ({ role: "user", clientUserMessageId: "owned", text: "Modified", attachments: [file("ambiguous.png")] })),
    ]) {
      await store.recordHistory(task, [{ ...original, messages: observed }]);
      assert.deepEqual(store.history(task)[0].messages[0].attachments, [file("original.png")]);
    }
    await store.recordHistory(task, [{ ...original, prompt: "Changed", messages: [{ role: "user", clientUserMessageId: "owned", itemId: "replacement-item", text: "Changed", attachments: Array.from({ length: 8 }, (_, n) => file(`new-${n}.png`)) }] }]);
    const terminal = store.history(task)[0];
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.userMessageAuthority, "terminal-ledger");
    assert.equal(terminal.prompt, original.prompt);
    assert.equal(terminal.messages.length, 1);
    assert.equal(terminal.messages[0].text, "Owned text");
    assert.equal(terminal.messages[0].itemId, "owned-item");
    assert.equal(terminal.messages[0].attachments.length, 8);
    assert.equal(terminal.messages[0].attachments[0].id, "original.png");
    const other = { ...task, threadId: "unrelated-thread" };
    await store.recordHistory(other, [{ ...original, messages: [{ role: "user", clientUserMessageId: "owned", text: "Other", attachments: [file("other.png")] }] }]);
    assert.equal(store.history(task)[0].messages[0].attachments.some((value) => value.id === "other.png"), false);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const terminalOwned of [false, true]) test(`normal history refresh reconstructs input metadata across reopen/rotation (terminalOwned=${terminalOwned})`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-input-attachment-rehydrate-"));
  const attachmentRoot = path.join(directory, "attachments");
  const storeOptions = { filePath: path.join(directory, "task-sync.json") };
  const task = { provider: "codex", threadId, projectRoot: directory, taskTitle: "Synthetic", chatId: 1 };
  let store;
  try {
    await mkdir(attachmentRoot);
    const ids = ["one.png", "two.png"].map((name, index) => createAttachmentStorageName(name, `00000000-0000-4000-8000-00000000000${index}`));
    const paths = ids.map((id) => path.join(attachmentRoot, id));
    await Promise.all(paths.map((file) => writeFile(file, png)));
    const messages = [{ id: "original-text-images", text: "Inspect synthetic images", paths },
      { id: "original-image-only", text: "", paths: [paths[0]] }];
    const file = path.join(directory, "rollout.jsonl");
    await writeFile(file, rollout(messages, { paired: true }));
    store = new LocalTaskSyncStore(storeOptions);
    await store.load();
    // Pre-fix rows retain intake IDs/time. The existing canonical reducer enriches
    // itemId from the provider; command ownership remains clientUserMessageId.
    await store.recordHistory(task, [{ id: turnId, completed: true, status: "completed", prompt: messages[0].text, answer: "Synthetic final",
      ...(terminalOwned ? { userMessageAuthority: "terminal-ledger" } : {}),
      messages: messages.map((message) => ({ role: "user", itemId: `user-command:${message.id}`,
        clientUserMessageId: message.id, text: message.text || "Изображение", time: "2026-10-22T19:30:54.113Z", attachments: [] })),
    }]);
    assert.equal(store.history(task)[0].messages.filter((message) => message.role === "user").length, 2);
    const importer = createCodexAssistantAttachmentImporter({ attachmentRoot, temporaryRoot: directory, generatedImageRoot: path.join(directory, "generated") });
    const view = new TaskViewController({ taskSyncStore: store, findCodexRolloutPath: async () => file,
      readCodexRolloutActivity, attachmentImporter: importer,
      ensureCodex: () => assert.fail("reconstruction must not launch/contact provider or resend"),
    });
    const refresh = () => view.readHistory(task, { completedOnly: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await refresh();
      const durable = store.history(task).find((turn) => turn.id === turnId);
      const users = durable.messages.filter((message) => message.role === "user");
      assert.equal(users.length, 2);
      assert.deepEqual(users.map((message) => message.clientUserMessageId), messages.map((message) => message.id));
      assert.deepEqual(users.map((message) => message.itemId), messages.map((message) => terminalOwned ? `user-command:${message.id}` : message.id));
      assert.deepEqual(users.map((message) => message.attachments.map((attachment) => attachment.id)), [ids, [ids[0]]]);
      assert.ok(users.every((message) => message.time === "2026-10-22T19:30:54.113Z"));
      assert.ok(result.history.flatMap((turn) => turn.messages).filter((message) => message.role === "agent").every((message) => !message.attachments?.length));
    }
    await store.close();
    store = new LocalTaskSyncStore(storeOptions);
    await store.load();
    await store.recordHistory({ ...task, threadId: "rotated-thread" }, [{ id: otherTurnId, prompt: "Next", answer: "Next final", completed: true }]);
    const page = store.historyPage([task, { ...task, threadId: "rotated-thread" }], { limit: 20 });
    const restored = page.items.find((item) => item.provider === task.provider && item.threadId === threadId && item.turn.id === turnId)?.turn;
    assert.ok(restored, "original thread remains accessible after rotation");
    assert.deepEqual(restored.messages.filter((message) => message.role === "user").map((message) => message.attachments.map((attachment) => attachment.id)), [ids, [ids[0]]]);
    for (const filePath of paths) assert.deepEqual(await readFile(filePath), png);
  } finally {
    await store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
