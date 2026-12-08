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
