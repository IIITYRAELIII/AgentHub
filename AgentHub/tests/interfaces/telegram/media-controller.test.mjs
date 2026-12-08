import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MediaController,
  runBoundedProcess,
  telegramImageDescriptor,
} from "../../../src/interfaces/telegram/media-controller.mjs";

function controller(dataDir, overrides = {}, dependencies = {}) {
  return new MediaController({
    config: {
      dataDir,
      ttsEnabled: true,
      ttsButtonMinChars: 4,
      ...overrides,
    },
    token: "test",
    agentHubRoot: dataDir,
    telegram: async () => ({}),
    sendMessage: async () => {},
    startTurn: async () => {},
    activeProjectRoot: () => dataDir,
    stopProcessTree: async () => {},
    ...dependencies,
  });
}

test("Whisper script resolves from the packaged Agent Hub root", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "media-controller-whisper-"));
  assert.equal(controller(dataDir).transcribeScript, path.join(dataDir, "transcribe.py"));
});

test("Telegram transcription returns UTF-8 through a legacy environment without writing bytecode", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "Катя аудио-"));
  t.after(() => rm(directory, { recursive: true }));
  const python = JSON.parse((await promisify(execFile)("python",
    ["-I", "-S", "-B", "-c", "import json, sys; print(json.dumps(sys.executable))"])).stdout);
+  await writeFile(path.join(directory, "whisper_runtime.py"), "VALUE = 'Проверка речи'\n");
  await writeFile(path.join(directory, "transcribe.py"),
    "import sys\nfrom pathlib import Path\nfrom whisper_runtime import VALUE\nprint(VALUE, Path(sys.argv[1]).name)\n");
  const previous = process.env.PYTHONIOENCODING;
  process.env.PYTHONIOENCODING = "cp1251";
  t.after(() => {
    if (previous === undefined) delete process.env.PYTHONIOENCODING;
    else process.env.PYTHONIOENCODING = previous;
  });
  const result = await controller(directory, { pythonExe: python }).runTranscription(path.join(directory, "Голос 1.ogg"));
  assert.equal(result.trim(), "Проверка речи Голос 1.ogg");
  await assert.rejects(lstat(path.join(directory, "__pycache__")), { code: "ENOENT" });
});

test("speech text store persists and reloads buttons", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "media-controller-"));
  const first = controller(dataDir);
  const id = first.rememberSpeechText("Привет, мир");
  await first.waitForWrites();
  assert.equal(first.speechText(id), "Привет, мир");
  assert.match(await readFile(path.join(dataDir, "speech-texts.json"), "utf8"), /Привет, мир/);

  const second = controller(dataDir);
  await second.load();
  assert.equal(second.speechText(id), "Привет, мир");
});

test("speech button policy rejects disabled and short text", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "media-controller-policy-"));
  assert.equal(controller(dataDir).rememberSpeechText("abc"), null);
  assert.equal(controller(dataDir, { ttsEnabled: false }).rememberSpeechText("long enough"), null);
});

test("Telegram image descriptor selects the largest photo or image document", () => {
  assert.deepEqual(telegramImageDescriptor({
    photo: [
      { file_id: "small", file_size: 10 },
      { file_id: "large", file_size: 20 },
    ],
  }), {
    fileId: "large",
    fileSize: 20,
    fileName: "",
  });
  assert.deepEqual(telegramImageDescriptor({
    document: {
      file_id: "document",
      file_size: 30,
      file_name: "screen.png",
      mime_type: "image/png",
    },
  }), {
    fileId: "document",
    fileSize: 30,
    fileName: "screen.png",
  });
});

test("Telegram image analysis enters the durable queue with exact message identity", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "media-controller-image-"));
  const starts = [];
  const instance = controller(dataDir, {}, {
    startTurn: async (...args) => starts.push(args),
  });
  instance.captureImage = async () => path.join(dataDir, "image.jpg");

  await instance.analyzeImage({
    message_id: 17,
    chat: { id: 42 },
    caption: "проверь изображение",
    photo: [{ file_id: "image", file_size: 20 }],
  }, { provider: "codex", threadId: "thread-1", chatId: 42 });

  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0][0], [
    { type: "text", text: "проверь изображение" },
    { type: "localImage", path: path.join(dataDir, "image.jpg") },
  ]);
  assert.deepEqual(starts[0][1], [path.join(dataDir, "image.jpg")]);
  assert.deepEqual(starts[0][2].target, { provider: "codex", threadId: "thread-1", chatId: 42 });
  assert.equal(starts[0][2].clientUserMessageId, "telegram:42:17");
  assert.match(starts[0][2].messageFingerprint, /^[0-9a-f]{64}$/u);
  assert.equal(starts[0][2].followUpMode, "queue");
});

test("bounded media process stops its whole tree on excess output", async () => {
  let stoppedPid = null;
  await assert.rejects(runBoundedProcess({
    spawnProcess: spawn,
    command: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(10000)); setInterval(() => {}, 1000)"],
    options: { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    stopProcessTree: async (pid) => { stoppedPid = pid; process.kill(pid); },
    timeoutMs: 5_000,
    maxOutputBytes: 100,
    timeoutMessage: "timeout",
  }), /превысил/);
  assert.equal(Number.isSafeInteger(stoppedPid), true);
});

test("bounded media process stops its whole tree on timeout", async () => {
  let stoppedPid = null;
  await assert.rejects(runBoundedProcess({
    spawnProcess: spawn,
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    options: { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    stopProcessTree: async (pid) => { stoppedPid = pid; process.kill(pid); },
    timeoutMs: 30,
    maxOutputBytes: 100,
    timeoutMessage: "timeout",
  }), /timeout/);
  assert.equal(Number.isSafeInteger(stoppedPid), true);
});
