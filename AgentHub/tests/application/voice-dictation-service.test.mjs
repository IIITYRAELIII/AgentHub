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
