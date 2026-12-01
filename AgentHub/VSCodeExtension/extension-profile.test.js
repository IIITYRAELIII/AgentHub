const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { loadExtensionProfile } = require("./extension-profile.js");

test("extension resolves the installed runtime profile", async () => {
  const productionRoot = await mkdtemp(path.join(os.tmpdir(), "agent-hub-extension-production-"));
  try {
    const environment = { LOCALAPPDATA: "C:/state" };
    const production = loadExtensionProfile(productionRoot, {
      environment,
      platform: "win32",
    });
    assert.equal(production.viewId, "agentHub.view");
    assert.equal(production.runtimeRoot, path.resolve("C:/state", "AgentHub"));
  } finally {
    await rm(productionRoot, { recursive: true, force: true });
  }
});
