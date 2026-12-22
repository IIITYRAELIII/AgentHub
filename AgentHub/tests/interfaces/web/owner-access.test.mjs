
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRuntimeHealth } from "../../../src/application/runtime-health.mjs";
import { OpenCodeCredentialVault } from "../../../src/infrastructure/filesystem/opencode-credential-vault.mjs";
import { deviceSessionMessage, TrustedDeviceStore } from "../../../src/infrastructure/persistence/trusted-device-store.mjs";
import { DesktopDirectoryPickerService } from "../../../src/interfaces/desktop/desktop-directory-picker-service.mjs";
import { createDesktopApplicationRouter } from "../../../src/interfaces/desktop/desktop-application-router.mjs";
import { MiniAppServer } from "../../../src/interfaces/web/mini-app-server.mjs";

const owner = "42";
const otherUser = "43";
const domain = "hub-owner.test";

async function pairDevice(devices, userId) {
  const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url");
  const pair = await devices.createPairing(userId);
  const { device } = await devices.pair({ code: pair.code, name: "Owner parity fixture", publicKey });
  const origin = "https://" + domain;
  const challenge = await devices.createChallenge({ deviceId: device.id, origin });
  const proof = deviceSessionMessage({ ...challenge, origin, deviceId: device.id });
  const signature = Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(proof),
  )).toString("base64url");
  const session = await devices.createSession({ deviceId: device.id, challengeId: challenge.challengeId, signature });
  return { id: device.id, cookie: "agent_hub_device=" + session.token };
}

test("protected local and paired domain owners share the server OpenCode vault", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-owner-access-"));
  const secret = "s".repeat(43);
  const devices = new TrustedDeviceStore({ filePath: path.join(root, "devices.json") });
  const vault = new OpenCodeCredentialVault(path.join(root, "vault"));
  const health = createRuntimeHealth();
  health.begin();
  health.complete();
  const picker = new DesktopDirectoryPickerService({ projectRoot: root, pickDirectory: async () => ({ path: root }) });
  await mkdir(path.join(root, "example"));
  const accountCalls = [];
  const operations = [];
  const folderDispatches = [];
  let serverChanges = 0;
  const handlers = new Proxy({
    snapshot: async () => ({ settings: { openCodeEnabled: true } }),
    updateServerConfiguration: async () => ({
      saved: ++serverChanges,
      snapshot: { settings: { openCodeEnabled: true } },
    }),
    browseDirectory: (params, context) => picker.browse(params, context),
    openCodeCredentials: async ({ operation, key }) => {
      accountCalls.push(operation);
      if (operation === "save") await vault.update("openai", key);
      else if (operation === "remove") await vault.update("openai", null);
      const keys = await vault.read();
      return { providers: [{ id: "openai", connected: Boolean(keys.openai) }] };
    },
  }, { get: (target, name) => target[name] ?? (async () => {
    operations.push(name);
    return { delegated: name };
  }) });
  const control = createDesktopApplicationRouter({
    handlers,
    commands: { dispatch: async (name, payload) => {
      assert.equal(name, "workspace.folder.command");
      folderDispatches.push(payload);
      return { dispatched: true };
    }, settingTarget: () => ({}) },
  });
  const service = new MiniAppServer({
    port: 0, health, localAccessSecret: secret, deviceStore: devices, allowedUserIds: [42, 43],
    journalDatabase: { subscribe: () => () => {}, version: "owner-parity", html: () => "" },
    controlHandler: control.handleDesktopControl,
  });
  let proxy;
  t.after(async () => {
    if (proxy?.listening) {
      proxy.closeAllConnections();
      await new Promise(resolve => proxy.close(resolve));
    }
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  await devices.load();
  const { url } = await service.start();
  proxy = createServer((incoming, outgoing) => {
    const upstream = request(new URL(incoming.url, url), { method: incoming.method, headers: {
      ...incoming.headers, host: domain, "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https",
    } }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    outgoing.on("close", () => upstream.destroy());
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const remote = "http://127.0.0.1:" + proxy.address().port;
  const pairedOwner = await pairDevice(devices, owner);
  const pairedOther = await pairDevice(devices, otherUser);
  const local = await fetch(new URL("/api/local-session", url), {
    method: "POST", headers: { Authorization: "local " + secret, "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(local.status, 200);
  const localCookie = local.headers.get("set-cookie").split(";", 1)[0];

  async function checkSnapshot(base, cookie, expected) {
    const response = await fetch(new URL("/api/snapshot", base), { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ownerAccess, expected);
  }
  await checkSnapshot(url, localCookie, undefined);
  await checkSnapshot(remote, pairedOwner.cookie, true);
  await checkSnapshot(remote, pairedOther.cookie, false);
  async function command(base, cookie, action, params) {
    const response = await fetch(new URL("/api/control", base), {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ action, params, ownerAccess: true, source: "desktop-control" }),
    });
    return { status: response.status, text: await response.text() };
  }
  const credentials = (base, cookie, operation, key) => command(base, cookie, "opencode-credentials",
    { provider: "openai", operation, key, ownerAccess: true });
  const domainCredentials = (operation, key) => credentials(remote, pairedOwner.cookie, operation, key);
  const localCredentials = (operation, key) => credentials(url, localCookie, operation, key);
  const firstKey = "fixture-opencode-previous";
  const secondKey = "fixture-opencode-replacement";
  function checkResult(result, connected) {
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(JSON.parse(result.text).result, { providers: [{ id: "openai", connected }] });
    for (const key of [firstKey, secondKey]) assert.equal(result.text.includes(key), false);
  }
  checkResult(await domainCredentials("list"), false);
  checkResult(await domainCredentials("save", firstKey), true);
  checkResult(await localCredentials("list"), true);
  checkResult(await localCredentials("save", secondKey), true);
  assert.equal((await vault.credentials(await vault.read())).get("openai"), secondKey);
  const stored = await readFile(vault.file, "utf8");
  for (const key of [firstKey, secondKey]) assert.equal(stored.includes(key), false);
  checkResult(await domainCredentials("remove"), false);
  assert.equal((await vault.read()).openai, null);

  const configuration = await command(remote, pairedOwner.cookie, "update-server-configuration", {});
  assert.equal(configuration.status, 200);
  assert.equal(JSON.parse(configuration.text).result.snapshot.ownerAccess, true);
  async function copyFile(base, cookie) {
    return fetch(new URL("/api/workspace-file/copy", base), {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ path: path.join(root, "example") }),
    });
  }
  const unavailableClipboard = await copyFile(url, localCookie);
  assert.equal(unavailableClipboard.status, 503);
  assert.equal((await unavailableClipboard.json()).reason, "clipboard-unavailable");
  assert.equal((await copyFile(remote, pairedOwner.cookie)).status, 403);
  assert.equal((await command(remote, pairedOther.cookie, "update-server-configuration", {})).status, 400);
  assert.equal(serverChanges, 1);
  const localPicker = await command(url, localCookie, "browse-directory", {});
  assert.equal(JSON.parse(localPicker.text).result.path, root);
  const remotePicker = await command(remote, pairedOwner.cookie, "browse-directory", { list: true });
  assert.equal(remotePicker.status, 200);
  assert.ok(JSON.parse(remotePicker.text).result.directories.some(entry => entry.name === "example"));
  const folder = await command(remote, pairedOwner.cookie, "browse-directory", {
    list: true, initialPath: path.join(root, "example"),
  });
  assert.equal(JSON.parse(folder.text).result.current, await realpath(path.join(root, "example")));
  assert.equal((await command(remote, pairedOther.cookie, "browse-directory", { list: true })).status, 400);

  for (const [action, handler] of [
    ["restart-package", "restartPackage"],
    ["resume-package", "resumePackage"],
    ["refresh-model-catalog", "refreshModelCatalog"],
    ["start-provider-login", "startProviderLogin"],
    ["submit-provider-login-code", "submitProviderLoginCode"],
    ["cancel-provider-login", "cancelProviderLogin"],
    ["command-trace-timeline", "commandTraceTimeline"],
    ["command-trace-percentiles", "commandTracePercentiles"],
    ["command-trace-stats", "commandTraceStats"],
    ["repository-git-guards", "repositoryGitGuards"],
    ["recover-git-guard", "recoverGitGuard"],
    ["read-context-rules", "readContextRules"],
    ["preview-context-rules", "previewContextRules"],
    ["save-context-rules", "saveContextRules"],
    ["set-hub-guide-section", "setHubGuideSection"],
  ]) {
    const initialCalls = operations.length;
    for (const [base, cookie] of [[url, localCookie], [remote, pairedOwner.cookie]]) {
      const result = await command(base, cookie, action, {});
      assert.equal(result.status, 200, action);
      assert.equal(JSON.parse(result.text).result.delegated, handler, action);
    }
    assert.equal((await command(remote, pairedOther.cookie, action, {})).status, 400, action);
    assert.deepEqual(operations.slice(initialCalls), [handler, handler]);
  }
  for (const action of ["installer-wait-cutover", "runtime-maintenance-checkpoint", "attachment-upload"]) {
    assert.equal((await command(remote, pairedOwner.cookie, action, {})).status, 400, action);
  }
  const folderUpdate = { requestId: "access-folder-rules", action: "update", payload: {
    folderId: "folder", expectedRevision: 1, name: "Folder", comment: "",
    rules: { own: { expectedRevision: 0, content: "Owner rule" } },
  } };
  for (const [base, cookie] of [[url, localCookie], [remote, pairedOwner.cookie]]) {
    assert.equal((await command(base, cookie, "mutate-workspace-folder", folderUpdate)).status, 200);
  }
  assert.equal((await command(remote, pairedOther.cookie, "mutate-workspace-folder", folderUpdate)).status, 400);
  assert.equal(folderDispatches.length, 2);
  assert.equal((await credentials(remote, "", "save", "invalid")).status, 401);
  assert.equal((await credentials(remote, localCookie, "save", "invalid")).status, 401);
  assert.equal((await credentials(remote, pairedOther.cookie, "save", "invalid")).status, 400);
  await devices.revoke(owner, pairedOwner.id);
  assert.equal((await domainCredentials("save", "invalid")).status, 403);
  assert.deepEqual(accountCalls, ["list", "save", "list", "save", "remove"]);
});
