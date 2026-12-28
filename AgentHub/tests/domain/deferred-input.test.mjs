import assert from "node:assert/strict";
import test from "node:test";

import { messageInputWithAttachments } from "../../src/domain/attachment-files.mjs";
import { messageWithTaskReferences } from "../../src/domain/task-board-task.mjs";

import {
  deferredEditableText,
  deferredInputMatchesRun,
  deferredResponseAnnotations,
  replaceDeferredInputText,
} from "../../src/domain/deferred-input.mjs";

test("a dispatching Telegram input reattaches to its exact restored run", () => {
  const item = {
    dispatchingRunId: "run-telegram-1",
    clientUserMessageId: null,
  };
  assert.equal(deferredInputMatchesRun(item, {
    id: "run-telegram-1",
    clientUserMessageId: null,
  }), true);
  assert.equal(deferredInputMatchesRun(item, {
    id: "unrelated-run",
    clientUserMessageId: null,
  }), false);
});

for (const heading of ["My request", "My request for Codex"]) {
  test("editing a queued message with " + heading + " preserves response annotations and images", () => {
    const annotations = [{ text: "важный фрагмент", annotation: "проверь" }];
    const prefix = "# Response annotations:\n<response-annotations>\n"
      + JSON.stringify(annotations) + "\n</response-annotations>\n\n## " + heading + ":\n";
    const request = "старый текст\n\n## My request:\nПодзаголовок в тексте";
    const input = [
      { type: "text", text: prefix + request },
      { type: "localImage", path: "C:\\runtime\\message.png" },
    ];

    assert.deepEqual(deferredResponseAnnotations(input), { annotations, request });
    const edited = replaceDeferredInputText(input, "новый текст");
    assert.equal(deferredEditableText(edited), "новый текст");
    assert.deepEqual(edited, [
      { type: "text", text: prefix + "новый текст" },
      input[1],
    ]);
  });
}

test("editing queued annotations keeps the Task reference and text attachment together", () => {
  const annotations = [{ text: "selected text", annotation: "comment" }];
  const original = [
    "# Response annotations:",
    "<response-annotations>",
    JSON.stringify(annotations),
    "</response-annotations>",
    "",
    "## My request:",
    "Original request",
  ].join("\n");
  const withTask = messageWithTaskReferences(original, [{
    taskId: "example-task", taskNumber: "HUB-1", title: "Example", workflowStatus: "testing", intent: "context",
  }]);
  const input = messageInputWithAttachments(withTask, ["example.txt"], [{
    name: "example.txt", type: "text/plain", isImage: false,
  }]);
  input[0].text = input[0].text.replaceAll("\n", "\r\n");

  assert.deepEqual(deferredResponseAnnotations(input), { annotations, request: "Original request" });
  assert.equal(deferredEditableText(input), "Original request");
  const edited = replaceDeferredInputText(input, "Revised request");
  assert.deepEqual(edited, [
    { ...input[0], text: input[0].text.replace(/Original request$/u, "Revised request") },
    input[1],
  ]);
  assert.deepEqual(deferredResponseAnnotations(edited), { annotations, request: "Revised request" });
});

test("a fenced annotation example stays literal when reading and editing a queued message", () => {
  const text = [
    "Keep this example:",
    "",
    "```text",
    "<response-annotations>",
    JSON.stringify([{ text: "example quote", annotation: "example comment" }]),
    "</response-annotations>",
    "",
    "## My request:",
    "example request",
    "```",
  ].join("\n");
  const input = [{ type: "text", text }];

  assert.equal(deferredResponseAnnotations(input), null);
  assert.equal(deferredEditableText(input), text);
  assert.deepEqual(replaceDeferredInputText(input, "Revised request"), [
    { type: "text", text: "Revised request" },
  ]);
});

test("editing an image-only queued message can add text", () => {
  const image = { type: "localImage", path: "C:\\runtime\\message.png" };
  const edited = replaceDeferredInputText([image], "добавленный текст");
  assert.deepEqual(edited, [
    { type: "text", text: "добавленный текст" },
    image,
  ]);
});
import {
  parsePendingInputCallback,
  pendingInputKeyboard,
  restoreDeferredInput,
} from "../../src/domain/deferred-input.mjs";

test("pendingInputKeyboard preserves every deferred-message action", () => {
  const id = "019f7152-726b-7b62-a595-62a3fccef0bf";
  assert.deepEqual(pendingInputKeyboard(id), {
    inline_keyboard: [
      [{ text: "🆕 Отправить в новый поток", callback_data: `pending:new:${id}` }],
      [{ text: "⏳ Поставить в очередь", callback_data: `pending:queue:${id}` }],
    [{ text: "👀 Показать текущий ход", callback_data: `pending:show:${id}` }],
      [{ text: "❌ Отменить сообщение", callback_data: `pending:cancel:${id}` }],
    ],
  });
});

test("parsePendingInputCallback accepts only known actions and ids", () => {
  assert.deepEqual(
    parsePendingInputCallback("pending:queue:019f7152-726b-7b62-a595-62a3fccef0bf"),
    { action: "queue", id: "019f7152-726b-7b62-a595-62a3fccef0bf" },
  );
  assert.equal(parsePendingInputCallback("pending:drop:nope"), null);
});

test("pendingInputKeyboard can explicitly allow a risky same-task launch", () => {
  const id = "019f7152-726b-7b62-a595-62a3fccef0bf";
  const keyboard = pendingInputKeyboard(id, { allowForce: true });
  assert.equal(keyboard.inline_keyboard[2][0].callback_data, `pending:force:${id}`);
  assert.deepEqual(parsePendingInputCallback(`pending:force:${id}`), { action: "force", id });
});

test("legacy repository conflicts resume automatically as queued inputs", () => {
  const item = {
    id: "019f7152-726b-7b62-a595-62a3fccef0bf",
    provider: "codex",
    threadId: "thread-1",
    conflictKind: "repository",
    allowForce: true,
  };
  assert.deepEqual(restoreDeferredInput(item), {
    destination: "queued",
    item: {
      ...item,
      conflictKind: null,
      allowForce: false,
    },
  });
  assert.equal(restoreDeferredInput({ id: "broken" }), null);
});

test("repository conflicts remain pending when the optional guard is enabled", () => {
  const item = {
    id: "019f7152-726b-7b62-a595-62a3fccef0bf",
    provider: "codex",
    threadId: "thread-1",
    conflictKind: "repository",
    allowForce: true,
  };
  assert.deepEqual(
    restoreDeferredInput(item, { guardConcurrentRepositoryWrites: true }),
    { destination: "pending", item },
  );
});

test("restart turns an interrupted manual steer back into an actionable pending message", () => {
  const item = {
    id: "019f7152-726b-7b62-a595-62a3fccef0bf",
    provider: "codex",
    threadId: "thread-1",
    input: "Не потерять сообщение",
    manualAction: "steer",
  };
  assert.deepEqual(restoreDeferredInput(item), {
    destination: "pending",
    item: {
      id: item.id,
      provider: item.provider,
      threadId: item.threadId,
      input: item.input,
    },
  });
});

test("restart resumes exact reconciliation without repeating an uncertain provider start", () => {
  const item = {
    id: "019f7152-726b-7b62-a595-62a3fccef0bf",
    provider: "codex",
    threadId: "thread-1",
    clientUserMessageId: "message-1",
    dispatchingAt: "2026-08-27T09:00:00.000Z",
    waitReason: "provider-start-unconfirmed",
  };
  assert.deepEqual(restoreDeferredInput(item), { destination: "queued", item });
});

test("restart preserves a provisional Stream-scoped queued command", () => {
  const item = {
    id: "019f7152-726b-7b62-a595-62a3fccef0bf",
    streamId: "stream-1",
    provider: "claude",
    threadId: null,
    clientUserMessageId: "message-provisional",
  };
  assert.deepEqual(restoreDeferredInput(item), { destination: "pending", item });
});

test("restart releases an interrupted composer reservation without losing its prior pause state", () => {
  const runnable = {
    id: "queued-runnable", provider: "codex", threadId: "thread-1", paused: true,
    composerTransfer: { token: "transfer-1", paused: false },
  };
  assert.deepEqual(restoreDeferredInput(runnable), {
    destination: "pending",
    item: { id: "queued-runnable", provider: "codex", threadId: "thread-1" },
  });

  const paused = {
    id: "queued-paused", provider: "codex", threadId: "thread-1", paused: true,
    composerTransfer: { token: "transfer-2", paused: true },
  };
  assert.deepEqual(restoreDeferredInput(paused), {
    destination: "pending",
    item: { id: "queued-paused", provider: "codex", threadId: "thread-1", paused: true },
  });
});

test("legacy Desktop attachments become persistent while other temporary files stay temporary", () => {
  const desktopItem = {
    id: "019f7152-726b-7b62-a595-62a3fccef0bf",
    provider: "codex",
    threadId: "thread-1",
    clientUserMessageId: "desktop-message-1",
    temporaryFiles: ["desktop/attachments/image.png"],
  };
  assert.deepEqual(
    restoreDeferredInput(desktopItem, {
      persistentFile: (file) => String(file).startsWith("desktop/attachments/"),
    }),
    {
      destination: "pending",
      item: { ...desktopItem, persistentFiles: true },
    },
  );

  const telegramItem = {
    ...desktopItem,
    clientUserMessageId: null,
    temporaryFiles: ["telegram/temp/image.png"],
  };
  assert.deepEqual(
    restoreDeferredInput(telegramItem, {
      persistentFile: (file) => String(file).startsWith("desktop/attachments/"),
    }),
    { destination: "pending", item: telegramItem },
  );
});
