import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createVoiceDictationService } from "../../src/application/voice-dictation-service.mjs";

test("recognizes ordered audio once under its originating session", async () => {
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const actor = { source: "trusted-device", userId: "owner", deviceId: "device-a" };
  const other = { ...actor, deviceId: "device-b" };
  const received = [];
  const dictation = createVoiceDictationService({
    recognize: async bytes => {
      received.push(bytes.toString());
      return "Голосовой ввод";
    },
  });
  const upload = (index, text, context = actor) =>
    dictation.chunk({ id, index, audio: Buffer.from(text).toString("base64") }, context);
  upload(1, "торая");
  assert.throws(() => dictation.finish({ id, count: 2 }, actor), /неполная/u);
  assert.throws(() => dictation.finish({ id, count: 1 }, other), /не получена/u);
  upload(0, "в");
  assert.deepEqual(upload(0, "в"), { accepted: true });
  assert.throws(() => upload(0, "п"), /заменён/u);
  const original = dictation.finish({ id, count: 2 }, actor);
  assert.equal(dictation.finish({ id, count: 2 }, actor), original);
  assert.deepEqual(await original, { text: "Голосовой ввод" });
  assert.deepEqual(received, ["вторая"]);
});

test("a missing language package is installed explicitly and finish keeps its admitted language", async () => {
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const actor = { source: "trusted-device", userId: "owner", deviceId: "device-a" };
  const installed = new Set();
  let language = null;
  const service = createVoiceDictationService({
    getLanguage: () => language,
    packageAvailable: locale => installed.has(locale),
    preparePackage: locale => { installed.add(locale); },
    recognize: async (_bytes, _signal, locale) => locale,
  });
  assert.deepEqual(await service.languagePackage(), { language: "en-US", configured: false, installed: false });
  await assert.rejects(service.languagePackage({ download: "en-US" }), /изменился/u);
  language = "ru-RU";
  assert.deepEqual(await service.languagePackage(), { language: "ru-RU", configured: true, installed: false });
  assert.deepEqual(await service.languagePackage({ download: "ru-RU" }), {
    language: "ru-RU", configured: true, installed: true,
  });
  service.chunk({ id, index: 0, audio: Buffer.from("audio").toString("base64") }, actor);
  assert.throws(() => service.finish({ id, count: 1, language: "en-US" }, actor), /изменился/u);
  const finish = { id, count: 1, language: "ru-RU" };
  const result = service.finish(finish, actor);
  language = "en-US";
  assert.equal(service.finish(finish, actor), result);
  assert.deepEqual(await result, { text: "ru-RU" });
});

test("admission checks the latest setting and pins it for the original actor before audio arrives", async () => {
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const actor = { source: "trusted-device", userId: "owner", deviceId: "device-a" };
  const other = { ...actor, deviceId: "device-b" };
  const availability = Promise.withResolvers();
  const recognized = [];
  let language = "ru-RU";
  let englishInstalled = false;
  const service = createVoiceDictationService({
    getLanguage: () => language,
    packageAvailable: locale => locale === "ru-RU" ? availability.promise : englishInstalled,
    recognize(_bytes, _signal, locale) { recognized.push(locale); return locale; },
  });
  const first = service.start({ id }, actor);
  language = "en-US";
  availability.resolve(true);
  assert.deepEqual(await first, { admitted: false, language: "en-US", configured: true, installed: false });

  englishInstalled = true;
  const admission = await service.start({ id }, actor);
  assert.equal(admission.admitted, true);
  language = "ru-RU";
  const part = { id, index: 0, audio: Buffer.from("audio").toString("base64"), language: "en-US", ticket: admission.ticket };
  assert.throws(() => service.chunk(part, other), /недоступен/u);
  assert.throws(() => service.chunk({ ...part, language: "ru-RU" }, actor), /недоступен/u);
  assert.throws(() => service.chunk({ ...part, ticket: null }, actor), /недоступен/u);
  assert.deepEqual(service.chunk(part, actor), { accepted: true });
  const finish = { id, count: 1, language: "en-US" };
  const result = service.finish(finish, actor);
  assert.equal(service.finish(finish, actor), result);
  assert.deepEqual(await result, { text: "en-US" });
  assert.deepEqual(recognized, ["en-US"]);
});

test("failed recognition retains content-free timing under the original recording ID", async () => {
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const actor = { source: "trusted-device", transport: "worker", userId: "owner", deviceId: "device-a" };
  const traces = [];
  const audio = Buffer.from("private audio fixture");
  const service = createVoiceDictationService({
    commandTrace: { recordBestEffort: span => traces.push(span) },
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    recognize(_bytes, _signal, _language, trace) {
      trace("voice-dictation-engine", 750, "failed", { result: "near-silence" });
      throw new Error("В записи почти нет звука.");
    },
  });
  const admission = await service.start({ id }, actor);
  service.chunk({ id, index: 0, audio: audio.toString("base64"), language: "ru-RU", ticket: admission.ticket }, actor);
  await assert.rejects(service.finish({ id, count: 1, language: "ru-RU" }, actor), /почти нет звука/u);
  assert.deepEqual(traces.map(({ commandId, stage, outcome, transport, metadata }) =>
    ({ commandId, stage, outcome, transport, metadata })), [
    { commandId: id, transport: "worker", stage: "voice-dictation-audio-ready", outcome: "succeeded",
      metadata: { encodedBytes: audio.length, chunks: 1 } },
    { commandId: id, transport: "worker", stage: "voice-dictation-profile-wait", outcome: "succeeded", metadata: undefined },
    { commandId: id, transport: "worker", stage: "voice-dictation-engine", outcome: "failed", metadata: { result: "near-silence" } },
  ]);
  assert.ok(traces.every(span => span.monotonicDurationMs >= 0));
});

test("recognizer warmup overlaps capture without delaying admission or stacking jobs", async () => {
  const actor = { source: "trusted-device", userId: "owner", deviceId: "device-a" };
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const otherId = "0142c7af-443d-4c8f-a269-8428a650e62a";
  const warmed = Promise.withResolvers();
  const steps = [];
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    warmRecognizer: async locale => { steps.push(["warm", locale]); await warmed.promise; },
    recognize: (_bytes, _signal, locale) => { steps.push(["recognize", locale]); return "Текст"; },
  });
  const { language, ticket, admitted } = await service.start({ id }, actor);
  assert.equal(admitted, true);
  assert.equal((await service.start({ id: otherId }, actor)).admitted, true);
  service.chunk({ id, index: 0, audio: Buffer.from("audio").toString("base64"), language, ticket }, actor);
  const result = service.finish({ id, count: 1, language }, actor);
  assert.deepEqual(steps, [["warm", "ru-RU"]]);
  warmed.resolve();
  assert.deepEqual(await result, { text: "Текст" });
  assert.deepEqual(steps, [["warm", "ru-RU"], ["recognize", "ru-RU"]]);
});

test("live dictation returns a preview before Stop and feeds each ordered frame once", async () => {
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const actor = { source: "trusted-device", deviceId: "a" };
  const framesSeen = [];
  const previewReady = Promise.withResolvers();
  const traceSpans = [];
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    commandTrace: { recordBestEffort: span => traceSpans.push(span) },
    async recognizeLive({ frames, signal, onPreview }) {
      for await (const frame of frames(signal)) {
        framesSeen.push(frame.readInt16LE());
        onPreview("мои слова");
        previewReady.resolve();
      }
      return "мои слова целиком";
    },
  });
  const { streaming, language, ticket } = await service.start({ id, streaming: true }, actor);
  assert.equal(streaming, true);
  const part = (index, audio, after) => ({ id, index, audio, after, streaming: true, language, ticket });
  assert.throws(() => service.chunk(part(0, "AQA="), { ...actor, deviceId: "b" }), /недоступен/u);
  service.chunk(part(1, "AgA="), actor);
  service.chunk(part(0, "AQA="), actor);
  await previewReady.promise;
  assert.deepEqual(service.chunk(part(0, "AQA="), actor), { accepted: true, preview: "мои слова", revision: 1 });
  assert.deepEqual(service.chunk(part(1, "AgA=", 1), actor), { accepted: true });
  assert.throws(() => service.chunk(part(1, "AwA="), actor), /заменён/u);
  assert.throws(() => service.finish({ id, count: 3, language }, actor), /неполная/u);
  const final = service.finish({ id, count: 2, language }, actor);
  assert.equal(service.finish({ id, count: 2, language }, actor), final);
  assert.deepEqual(await final, { text: "мои слова целиком" });
  assert.deepEqual(framesSeen, [1, 2]);
  assert.deepEqual(traceSpans.map(span => span.stage), [
    "voice-dictation-live-first-frame", "voice-dictation-profile-wait", "voice-dictation-preview-ready",
    "voice-dictation-preview-response", "voice-dictation-audio-ready", "voice-dictation-live-finish",
  ]);
  assert.ok(traceSpans.every(span => span.commandId === id));
  assert.doesNotMatch(JSON.stringify(traceSpans), /мои слова/u);
});

test("cancelling live capture releases the profile and never feeds a replayed frame", async () => {
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const other = "0142c7af-443d-4c8f-a269-8428a650e62a";
  const actor = { source: "trusted-device", deviceId: "a" };
  const started = Promise.withResolvers();
  const traceSpans = [];
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    commandTrace: { recordBestEffort: span => traceSpans.push(span) },
    async recognizeLive({ frames, signal }) {
      for await (const _frame of frames(signal)) started.resolve();
    },
    recognize: () => "другая запись",
  });
  const { language, ticket } = await service.start({ id, streaming: true }, actor);
  const first = { id, language, ticket, streaming: true, index: 0, audio: "AQA=" };
  service.chunk(first, actor);
  await started.promise;
  assert.deepEqual(service.finish({ id, cancel: true }, actor), { cancelled: true });
  assert.throws(() => service.chunk({ ...first, index: 1 }, actor), /отменена/u);
  service.chunk({ id: other, index: 0, audio: "YXVkaW8=" }, actor);
  assert.deepEqual(await service.finish({ id: other, count: 1 }, actor), { text: "другая запись" });
  assert.ok(traceSpans.some(span => span.commandId === id && span.stage === "voice-dictation-live-settle" && span.outcome === "failed"));
});

test("an authenticated cancellation fences the first frame and a stale admission", async () => {
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  const actor = { source: "trusted-device", deviceId: "a" };
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    recognizeLive: () => assert.fail("Cancelled audio reached the recognizer"),
  });
  const { language, ticket } = await service.start({ id, streaming: true }, actor);
  const cancel = { id, language, ticket, cancel: true };
  assert.throws(() => service.finish(cancel, { ...actor, deviceId: "b" }), /недоступен/u);
  assert.deepEqual(service.finish(cancel, actor), { cancelled: true });
  assert.deepEqual(service.finish({ id, cancel: true }, actor), { cancelled: true });
  assert.throws(() => service.chunk({ id, language, ticket, streaming: true, index: 0, audio: "AQA=" }, actor), /отменена/u);
  assert.throws(() => service.finish({ id, count: 1, language }, actor), /отменена/u);
  await assert.rejects(service.start({ id, streaming: true }, actor), /отменена/u);
});

test("live cancellation retains its admission while all final receipt slots are occupied", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const actor = { source: "desktop-control" };
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    recognize: () => "Готовый итог",
    recognizeLive: () => assert.fail("Cancelled audio reached the recognizer"),
  });
  const completed = async () => {
    const id = randomUUID();
    service.chunk({ id, index: 0, audio: "AA==" }, actor);
    const finish = { id, count: 1 };
    const result = service.finish(finish, actor);
    await result;
    return { finish, result };
  };
  await completed();
  t.mock.timers.tick(1000);
  const retained = [];
  for (let index = 0; index < 23; index += 1) retained.push(await completed());
  t.mock.timers.tick(178_999);

  const id = randomUUID();
  const { admitted, language, ticket } = await service.start({ id, streaming: true }, actor);
  assert.equal(admitted, true);
  const firstFrame = { id, language, ticket, streaming: true, index: 0, audio: "AQA=" };
  assert.throws(() => service.chunk(firstFrame, actor), /занято/u);
  assert.deepEqual(service.finish({ id, language, ticket, cancel: true }, actor), { cancelled: true });

  t.mock.timers.tick(1);
  assert.throws(() => service.chunk(firstFrame, actor), /отменена/u);
  for (const { finish, result } of retained) assert.equal(service.finish(finish, actor), result);
  await completed();
});

test("an expired live ticket cannot activate another admission with the same id", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const actor = { source: "desktop-control" };
  const id = randomUUID();
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    recognizeLive: () => assert.fail("Expired audio reached the recognizer"),
  });
  const original = await service.start({ id, streaming: true }, actor);
  assert.equal((await service.start({ id, streaming: true }, actor)).ticket, original.ticket);
  service.finish({ id, language: original.language, ticket: original.ticket, cancel: true }, actor);
  t.mock.timers.tick(180_000);
  const frame = { id, language: original.language, ticket: original.ticket, streaming: true, index: 0, audio: "AQA=" };
  assert.throws(() => service.chunk(frame, actor), /недоступен/u);
  const next = await service.start({ id, streaming: true }, actor);
  assert.notEqual(next.ticket, original.ticket);
  assert.throws(() => service.chunk(frame, actor), /недоступен/u);
});

test("a client can still send batch audio after requesting live capability", async () => {
  const actor = { source: "desktop-control" };
  const id = randomUUID();
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    recognize: bytes => bytes.toString(),
    recognizeLive: () => assert.fail("Batch audio reached the streaming recognizer"),
  });
  const { language, ticket } = await service.start({ id, streaming: true }, actor);
  const part = { id, language, ticket, index: 0, audio: "YXVkaW8=" };
  assert.deepEqual(service.chunk(part, actor), { accepted: true });
  assert.deepEqual(await service.finish({ id, count: 1, language }, actor), { text: "audio" });
  assert.deepEqual(service.chunk(part, actor), { accepted: true });
});
