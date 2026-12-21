import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createProviderExecutableUpdateComposition } from "../../src/composition/provider-executable-update-composition.mjs";
import { hasSavedClaudeLogin, hasSavedCodexLogin } from "../../src/infrastructure/process/provider-saved-login.mjs";
import { applyInstalledReleaseCliRecommendations } from "../../src/runtime/recommended-provider-cli.mjs";
import { isRuntimeSourceFile, verifyRuntimeImportClosure } from "../../src/infrastructure/filesystem/runtime-manifest-verifier.mjs";

async function temporary(t) {
  const root = await mkdtemp(path.join(tmpdir(), "hub-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function updates(owners, options = {}) {
  return createProviderExecutableUpdateComposition({
    isReady: () => true, isStopping: () => false, activeRuns: () => [], owners, ...options,
  });
}

test("installed release updates only authorized older or missing CLIs and retries only the failed provider", async t => {
  const root = await temporary(t);
  const currentFile = path.join(root, "current.json");
  const versions = { codex: "0.179.0", claude: "2.1.348", opencode: "2.6.3" };
  const installed = { codex: "0.178.0", claude: null, opencode: "2.6.3" };
  const attempts = [];
  const effective = [];
  let refuseClaude = true;
  let signedIn = false;
  const service = updates(Object.fromEntries(Object.keys(versions).map(provider => [provider, {
    recommendedStatus: async () => ({ activeVersion: installed[provider], missing: !installed[provider] }),
    hasSavedLogin: async () => provider !== "opencode" || signedIn,
    exactRelease: async version => {
      attempts.push([provider, version]);
      return { version };
    },
    prepare: async release => release,
    apply: async release => {
      if (provider === "claude" && refuseClaude) throw new Error("candidate rejected");
      effective.push(provider);
      installed[provider] = release.version;
      return true;
    },
  }])));
  const run = () => applyInstalledReleaseCliRecommendations({
    runtimeRoot: root, dataDir: root, releaseId: "new-build", versions, update: service.updateRecommended,
  });
  await writeFile(currentFile, JSON.stringify({ current: "new-build" }));
  await run();
  assert.deepEqual(attempts, []);
  await writeFile(currentFile, JSON.stringify({ current: "new-build", guardedPrevious: "old-build" }));
  assert.deepEqual(await run(), [
    ["codex", versions.codex, "installed"], ["claude", versions.claude, "retry"], ["opencode", versions.opencode, "current"],
  ]);
  assert.deepEqual(installed, { codex: versions.codex, claude: null, opencode: versions.opencode });
  refuseClaude = false;
  assert.deepEqual(await run(), [["claude", versions.claude, "installed"]]);
  installed.codex = "0.178.0"; // The user rolls back after the release update.
  assert.deepEqual(await run(), []);
  assert.deepEqual(effective, ["codex", "claude"]);
  assert.deepEqual(attempts, [["codex", versions.codex], ["claude", versions.claude], ["claude", versions.claude]]);

  await writeFile(currentFile, JSON.stringify({ current: "second-build", previous: "new-build" }));
  installed.codex = "0.200.0";
  installed.opencode = null;
  const next = () => applyInstalledReleaseCliRecommendations({
    runtimeRoot: root, dataDir: root, releaseId: "second-build", versions, update: service.updateRecommended,
  });
  assert.deepEqual(await next(), [
    ["codex", versions.codex, "current"], ["claude", versions.claude, "current"], ["opencode", versions.opencode, "signed-out"],
  ]);
  signedIn = true;
  assert.deepEqual(await next(), []);
  assert.equal(installed.opencode, null);
});

test("first use joins the exact missing repair, never waits for a release switch blocked by its own run", async () => {
  const checked = Promise.withResolvers();
  const released = Promise.withResolvers();
  const version = "2.1.348";
  let calls = 0;
  let authorized = false;
  let missing = true;
  const provider = {
    recommendedStatus: async () => ({ missing, activeVersion: missing ? null : "2.1.300" }),
    hasSavedLogin: async () => authorized,
    exactRelease: async target => {
      calls++;
      checked.resolve();
      await released.promise;
      return { version: target };
    },
    recoverMissing: async release => {
      assert.equal(release.version, version);
      missing = false;
    },
  };
  const service = updates({ claude: provider });
  const launch = () => service.updateRecommended("claude", version, { missingOnly: true });
  assert.equal(await launch(), "signed-out");
  assert.equal(calls, 0);
  authorized = true;
  const first = launch();
  await checked.promise;
  const simultaneous = launch();
  assert.equal(await service.updateRecommended("claude", version), "retry");
  released.resolve();
  assert.deepEqual(await Promise.all([first, simultaneous]), ["installed", "installed"]);
  assert.equal(await launch(), "current");
  assert.equal(calls, 1);
});

test("first use cannot wait on a release job replacing a working CLI", async () => {
  const enteredWait = Promise.withResolvers();
  const idle = Promise.withResolvers();
  let active = true;
  const service = updates({ claude: {
    recommendedStatus: async () => ({ activeVersion: "2.1.300" }),
    hasSavedLogin: async () => true,
    exactRelease: async version => ({ version }),
    prepare: async release => release,
    apply: async () => true,
  } }, {
    activeRuns: () => active ? [{ provider: "claude" }] : [],
    wait: () => {
      enteredWait.resolve();
      return idle.promise;
    },
  });
  const update = service.updateRecommended("claude", "2.1.348");
  await enteredWait.promise;
  assert.equal(await service.updateRecommended("claude", "2.1.348", { missingOnly: true }), "retry");
  active = false;
  idle.resolve();
  assert.equal(await update, "installed");
});

test("saved vendor login works without the CLI and account metadata alone does not authorize installation", async t => {
  const root = await temporary(t);
  const codex = path.join(root, "codex");
  const claude = path.join(root, "claude");
  await Promise.all([mkdir(codex), mkdir(claude)]);
  const env = { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude };
  await writeFile(path.join(claude, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "a@example.test" } }));
  assert.deepEqual(await Promise.all([hasSavedCodexLogin(env), hasSavedClaudeLogin(env)]), [false, false]);
  await writeFile(path.join(codex, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", tokens: { access_token: "synthetic", refresh_token: "synthetic" },
  }));
  await writeFile(path.join(claude, ".credentials.json"), JSON.stringify({
    claudeAiOauth: { accessToken: "synthetic", refreshToken: "synthetic" },
  }));
  assert.deepEqual(await Promise.all([hasSavedCodexLogin(env), hasSavedClaudeLogin(env)]), [true, true]);
});

test("runtime package includes the exact recommendations and refuses a missing imported file", async () => {
  const source = "src/runtime/recommended-provider-cli.mjs";
  const companion = "src/runtime/recommended-provider-cli-versions.mjs";
  assert.equal(isRuntimeSourceFile(companion), true);
  const root = path.resolve(import.meta.dirname, "../..");
  await assert.rejects(verifyRuntimeImportClosure(root, [source]), /recommended-provider-cli-versions\.mjs/u);
});
