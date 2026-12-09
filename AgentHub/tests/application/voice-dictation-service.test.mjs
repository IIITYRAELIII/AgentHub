import assert from "node:assert/strict";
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
