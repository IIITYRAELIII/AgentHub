import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Miniflare } from "miniflare";
import { GitHubAccountService } from "../../../../src/application/github-account-service.mjs";
import { GitHubAccountVault } from "../../../../src/infrastructure/filesystem/github-account-vault.mjs";
import worker, { GitHubOAuthAttempt } from "../../../../cloudflare-github-oauth/worker.mjs";
import { GitHubBrowserAuthorization } from "../../../../src/infrastructure/network/github-browser-authorization.mjs";
import { GITHUB_OAUTH_ORIGIN, githubOAuthRefreshKey } from "../../../../src/infrastructure/network/github-oauth-protocol.mjs";

test("native Worker joins GitHub callback to its exact local Hub and exchanges the code once", { timeout: 30_000 }, async t => {
  const secret = "synthetic-client-secret";
  const token = "gho_SYNTHETIC_WORKER_TOKEN_123456789";
  const exchanges = [];
  const runtime = new Miniflare({
    modules: true,
    scriptPath: fileURLToPath(new URL("../../../../cloudflare-github-oauth/worker.mjs", import.meta.url)),
    modulesRoot: fileURLToPath(new URL("../../../..", import.meta.url)),
    compatibilityDate: "2026-07-28",
    durableObjects: { ATTEMPTS: { className: "GitHubOAuthAttempt", useSQLite: true } },
    bindings: { GITHUB_OAUTH_CLIENT_SECRET: secret },
    outboundService: async request => {
      exchanges.push({ url: request.url, method: request.method, body: await request.text() });
      if (new URLSearchParams(exchanges.at(-1).body).get("code") === "synthetic_redirect") {
        return Response.redirect("https://foreign.example/token", 307);
      }
      return Response.json({ token_type: "bearer", access_token: token, expires_in: 3600 });
    },
    cf: false,
  });
  t.after(() => runtime.dispose());
  const fetchImpl = (url, options) => runtime.dispatchFetch(url, options);
  const post = (path, values) => fetchImpl(GITHUB_OAUTH_ORIGIN + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(values),
  });
  const callback = (state, result) => fetchImpl(GITHUB_OAUTH_ORIGIN + "/github/callback?" + new URLSearchParams({ state, ...result }),
    { redirect: "manual" });
  let now = Date.now();
  const authorization = new GitHubBrowserAuthorization({ fetchImpl, now: () => now });
  const [first, second] = await Promise.all([authorization.start(), authorization.start()]);
  assert.notEqual(first.state, second.state);
  assert.equal((await callback("z".repeat(43), { code: "synthetic_wrong_state" })).status, 409);
  assert.equal((await callback(first.state, { code: "synthetic_code_first" })).status, 303);
  assert.equal((await callback(first.state, { code: "synthetic_code_replacement" })).status, 409);
  const foreign = await post("/github/poll", { state: first.state, verifier: second.verifier });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.text()).includes(token), false);

  const proof = { state: first.state, verifier: first.verifier };
  const replies = await Promise.all([1, 2].map(async () => (await post("/github/poll", proof)).json()));
  const authorized = replies.filter(reply => reply.status === "authorized");
  assert.equal(authorized.length, 1, JSON.stringify({ statuses: replies.map(reply => reply.status), exchanges: exchanges.length }));
  assert.equal(authorized[0].token, token);
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0].url, "https://github.com/login/oauth/access_token");
  assert.equal(exchanges[0].method, "POST");
  const form = new URLSearchParams(exchanges[0].body);
  assert.equal(form.get("client_secret"), secret);
  assert.equal(form.get("client_id"), new URL(first.authorizationUrl).searchParams.get("client_id"));
  assert.equal(form.get("redirect_uri"), GITHUB_OAUTH_ORIGIN + "/github/callback");
  assert.equal(form.get("code_verifier"), first.verifier);
  assert.equal(form.get("code"), "synthetic_code_first");
  assert.deepEqual(await (await post("/github/poll", proof)).json(), { status: "consumed" });

  now += second.intervalMs;
  assert.equal((await authorization.poll(second)).status, "pending");
  const denied = await callback(second.state, { error: "access_denied" });
  assert.equal(denied.status, 303);
  assert.equal(denied.headers.get("Location"), "/github/complete");
  now += second.intervalMs;
  assert.equal((await authorization.poll(second)).status, "denied");
  assert.equal(exchanges.length, 1);

  const redirected = await authorization.start();
  assert.equal((await callback(redirected.state, { code: "synthetic_redirect" })).status, 303);
  const rejected = await (await post("/github/poll", { state: redirected.state, verifier: redirected.verifier })).json();
  assert.deepEqual(rejected, { status: "failed" });
  assert.deepEqual(exchanges.map(item => item.url), Array(2).fill("https://github.com/login/oauth/access_token"));
});

test("native Worker gives a rotated pair back once admitted, including a lost Hub response", { timeout: 30_000 }, async t => {
  const refreshToken = "ghr_REFRESH_FIXTURE_INITIAL_123456789";
  const nextRefreshToken = "ghr_REFRESH_FIXTURE_ROTATED_123456789";
  const nextToken = "gho_REFRESH_FIXTURE_ROTATED_123456789";
  const brokenToken = "ghr_REFRESH_FIXTURE_UNKNOWN_123456789";
  const recoveringToken = "ghr_REFRESH_FIXTURE_RECOVERING_123456789";
  const revokedToken = "ghr_REFRESH_FIXTURE_REVOKED_123456789";
  const lostToken = "ghr_REFRESH_FIXTURE_LOST_123456789";
  const exchangeStarted = Promise.withResolvers(), releaseExchange = Promise.withResolvers();
  const retryStarted = Promise.withResolvers(), releaseRetry = Promise.withResolvers();
  const exchanges = [];
  const pair = { token_type: "bearer", access_token: nextToken, expires_in: 28_800,
    refresh_token: nextRefreshToken, refresh_token_expires_in: 15_897_600 };
  const runtime = new Miniflare({
    modules: true,
    scriptPath: fileURLToPath(new URL("../../../../cloudflare-github-oauth/worker.mjs", import.meta.url)),
    modulesRoot: fileURLToPath(new URL("../../../..", import.meta.url)),
    compatibilityDate: "2026-07-28",
    durableObjects: { ATTEMPTS: { className: "GitHubOAuthAttempt", useSQLite: true } },
    bindings: { GITHUB_OAUTH_CLIENT_SECRET: "synthetic-client-secret" },
    outboundService: async request => {
      assert.equal(request.url, "https://github.com/login/oauth/access_token");
      const values = new URLSearchParams(await request.text());
      exchanges.push(values);
      if (values.has("code")) return Response.json(pair);
      switch (values.get("refresh_token")) {
        case refreshToken: exchangeStarted.resolve(); await releaseExchange.promise; return Response.json(pair);
        case lostToken: return Response.json(pair);
        case revokedToken: return Response.json({ error: "bad_refresh_token" });
        case brokenToken: return Response.json({ error: "indeterminate" }, { status: 502 });
        case recoveringToken:
          if (exchanges.filter(form => form.get("refresh_token") === recoveringToken).length === 1) {
            return Response.json({ error: "indeterminate" }, { status: 502 });
          }
          retryStarted.resolve();
          await releaseRetry.promise;
          return Response.json(pair);
        default: throw new Error("Unexpected synthetic refresh");
      }
    },
    cf: false,
  });
  t.after(() => runtime.dispose());
  const post = (endpoint, body) => runtime.dispatchFetch(GITHUB_OAUTH_ORIGIN + endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  let clock = Date.now();
  const authorization = new GitHubBrowserAuthorization({ fetchImpl: (url, options) => runtime.dispatchFetch(url, options),
    now: () => clock });
  for (const modern of [false, true]) {
    const login = await authorization.start();
    const callback = await runtime.dispatchFetch(GITHUB_OAUTH_ORIGIN + "/github/callback?" +
      new URLSearchParams({ state: login.state, code: "fixture_oauth_code" }), { redirect: "manual" });
    assert.equal(callback.status, 303);
    clock += login.intervalMs;
    const credentials = modern ? await authorization.poll(login)
      : await (await post("/github/poll", { state: login.state, verifier: login.verifier })).json();
    assert.equal(credentials.token, nextToken);
    assert.equal(credentials.refreshToken, modern ? nextRefreshToken : undefined);
  }
  const proof = { refreshToken, verifier: "v".repeat(43), deadline: Date.now() + 60_000 };
  const first = post("/github/refresh", proof);
  try {
    await exchangeStarted.promise;
    assert.deepEqual(await (await post("/github/refresh", proof)).json(), { status: "pending" });
    assert.deepEqual(await (await post("/github/refresh", { ...proof, verifier: "x".repeat(43) })).json(),
      { status: "unknown" });
  } finally { releaseExchange.resolve(); }
  const raw = await (await first).text();
  assert.equal(JSON.parse(raw).status, "refreshed");
  assert.ok([nextToken, nextRefreshToken, proof.verifier].every(secret => !raw.includes(secret)));
  // Discard the first response. A fresh caller reads back the same durable result.
  assert.equal(await (await post("/github/refresh", proof)).text(), raw);
  const current = await authorization.refresh(proof, { readbackOnly: true });
  assert.equal(current.token, nextToken);
  assert.equal(current.refreshToken, nextRefreshToken);
  assert.equal(exchanges.filter(form => form.get("refresh_token") === refreshToken).length, 1);
  const form = exchanges.at(-1);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("client_secret"), "synthetic-client-secret");
  assert.equal(form.has("scope"), false);
  for (const [refreshToken, status] of [[revokedToken, "reconnect"], [brokenToken, "unknown"]]) {
    const same = { ...proof, refreshToken };
    for (let i = 0; i < 2; i++) assert.deepEqual(await authorization.refresh(same), { status });
    assert.equal(exchanges.filter(form => form.get("refresh_token") === refreshToken).length, 1);
  }
  const recovering = { ...proof, refreshToken: recoveringToken };
  assert.deepEqual(await authorization.refresh(recovering), { status: "unknown" });
  assert.deepEqual(await authorization.refresh(recovering, { readbackOnly: true }), { status: "unknown" });
  assert.deepEqual(await authorization.refresh({ ...recovering, verifier: "x".repeat(43) }, { retryUnknown: true }),
    { status: "unknown" });
  const retry = authorization.refresh(recovering, { retryUnknown: true });
  try {
    const observed = await Promise.race([retryStarted.promise.then(() => "started"), retry.then(outcome => outcome.status)]);
    assert.equal(observed, "started");
    assert.deepEqual(await authorization.refresh(recovering, { retryUnknown: true }), { status: "pending" });
  } finally { releaseRetry.resolve(); }
  assert.equal((await retry).token, nextToken);
  assert.equal((await authorization.refresh(recovering, { retryUnknown: true })).token, nextToken);
  assert.equal(exchanges.filter(form => form.get("refresh_token") === recoveringToken).length, 2);

  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-worker-refresh-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = () => clock;
  let loseReply = true, timer;
  const broker = new GitHubBrowserAuthorization({ now, fetchImpl: async (url, options) => {
    const response = await runtime.dispatchFetch(url, options);
    if (!loseReply) return response;
    loseReply = false;
    assert.equal((await response.json()).status, "refreshed");
    throw new Error("Synthetic lost Worker reply");
  } });
  const vault = () => new GitHubAccountVault({ directory, now, authorization: broker,
    crypt: async bytes => Buffer.from(bytes).reverse(), protect: async () => {} });
  const original = vault();
  await original.initialize();
  const id = randomUUID();
  const account = { id: 5, login: "fixture", name: "Fixture", email: "fixture@example.test" };
  await original.save({ id, account, token: "gho_REFRESH_FIXTURE_PREVIOUS_123456789",
    expiresAt: clock - 1, refreshToken: lostToken, refreshExpiresAt: clock + 1_800_000 });
  await original.publish({ id, account });
  const reopen = async () => new GitHubAccountService({ vault: vault(), now,
    setTimer(callback, delay) { return timer = { callback, due: now() + delay }; },
    clearTimer(handle) { if (handle === timer) timer = null; },
  }).initialize();
  const firstHub = await reopen();
  await timer.callback();
  const pending = (await original.read()).refreshAttempt;
  assert.equal(pending.retryAt, clock + 300_000);
  await firstHub.dispose();
  const secondHub = await reopen();
  try {
    await timer.callback();
    assert.equal(timer.due, pending.retryAt);
    clock = timer.due;
    await timer.callback();
    assert.equal(await original.token(await original.read()), nextToken);
    assert.equal((await original.read()).refreshAttempt, undefined);
    assert.equal(exchanges.filter(form => form.get("refresh_token") === lostToken).length, 1);
  } finally { await secondHub.dispose(); }
});

test("the sealed pair survives a five-minute readback and legacy alarm cleanup preserves admission", async t => {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const startedAt = clock, deadline = clock + 86_400_000, objects = new Map();
  let exchanges = 0;
  t.mock.method(globalThis, "fetch", async () => {
    exchanges++;
    return Response.json({ token_type: "bearer", access_token: "gho_ROLLBACK_FIXTURE_ROTATED_123456789",
      expires_in: 28_800, refresh_token: "ghr_ROLLBACK_FIXTURE_ROTATED_123456789", refresh_token_expires_in: 15_897_600 });
  });
  const env = { GITHUB_OAUTH_CLIENT_SECRET: "synthetic-client-secret", ATTEMPTS: {
    getByName(name) {
      if (!objects.has(name)) {
        const rows = new Map();
        const record = { rows, alarmAt: null };
        const storage = { kv: { get: key => rows.get(key), put: (key, value) => rows.set(key, value) },
          setAlarm: async at => { record.alarmAt = at; }, sync: async () => {}, deleteAll: async () => rows.clear() };
        record.runAlarm = () => storage.deleteAll(); // The previously deployed Worker uses whole-object cleanup.
        record.fetch = (url, options) => new GitHubOAuthAttempt({ storage }, env).fetch(new Request(url, options));
        objects.set(name, record);
      }
      return objects.get(name);
    },
  } };
  const proof = { refreshToken: "ghr_ROLLBACK_FIXTURE_INITIAL_123456789", verifier: "v".repeat(43), deadline };
  const key = await githubOAuthRefreshKey(proof.refreshToken);
  const post = (endpoint, body) => worker.fetch(new Request(GITHUB_OAUTH_ORIGIN + endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), env);
  const readback = () => post("/github/refresh-result", { key, verifier: proof.verifier, deadline });
  assert.deepEqual(await (await readback()).json(), { status: "unknown" });
  assert.equal(exchanges, 0);
  assert.equal((await (await post("/github/refresh", proof)).json()).status, "refreshed");

  const admission = objects.get("refresh-admission:" + key);
  const sealed = objects.get("refresh-result:" + key);
  assert.equal(sealed.alarmAt, startedAt + 600_000);
  assert.equal(admission.alarmAt, deadline);
  const completed = admission.rows.get("refresh");
  // The result was sealed, then the admission owner died before saving completion.
  admission.rows.set("refresh", { ...completed, status: "exchanging", startedAt });
  clock += 300_001;
  const authorization = new GitHubBrowserAuthorization({
    now: () => clock,
    fetchImpl: (url, options) => {
      assert.equal(new URL(url).pathname, "/github/refresh-result");
      const body = JSON.parse(options.body);
      assert.equal(body.key, key);
      assert.equal(Object.hasOwn(body, "refreshToken"), false);
      return worker.fetch(new Request(url, options), env);
    },
  });
  const result = await authorization.refresh(proof, { readbackOnly: true });
  assert.equal(result.status, "refreshed");
  assert.equal(result.refreshToken, "ghr_ROLLBACK_FIXTURE_ROTATED_123456789");
  assert.deepEqual(await (await post("/github/refresh-result", { key, verifier: "x".repeat(43), deadline })).json(),
    { status: "unknown" });
  admission.rows.set("refresh", completed);
  clock = sealed.alarmAt;
  // Even a delayed alarm cannot expose the result after its configured expiry.
  assert.deepEqual(await (await readback()).json(), { status: "reconnect" });
  await sealed.runAlarm();
  assert.equal(sealed.rows.size, 0);
  assert.equal(admission.rows.get("refresh").status, "refreshed");
  assert.deepEqual(await (await post("/github/refresh", proof)).json(), { status: "reconnect" });
  assert.equal(exchanges, 1);
});
