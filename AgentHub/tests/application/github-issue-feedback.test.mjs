import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { GitHubAccountService } from "../../src/application/github-account-service.mjs";
import { githubIssueReportRetentionMs, submitGitHubIssueFeedback } from "../../src/application/github-issue-feedback.mjs";
import { createDesktopControlRouter } from "../../src/interfaces/desktop/desktop-control-router.mjs";

const issueUrl = "https://github.com/IIITYRAELIII/AgentHub/issues/42";
function reportId(timestamp = Date.now()) {
  const time = timestamp.toString(16).padStart(12, "0");
  return time.slice(0, 8) + "-" + time.slice(8) + "-7" + randomUUID().slice(15);
}

const input = {
  accountId: 7, confirmed: true, reportId: reportId(),
  title: "Опечатка в настройках", text: "Только этот текст.",
  privateLog: "omit", repository: "not-the-destination",
};

function fixture({ status = 201, initial = true, expired = false, accessChecks = [] } = {}) {
  const calls = [];
  const rejected = [];
  let preflight = 0;
  const row = { id: "connection", account: { id: 7 } };
  const vault = {
    read: async () => initial ? row : null,
    access: async () => {
      if (expired) throw new Error("Переподключите GitHub-аккаунт");
      return { row, token: "fixture-token" };
    },
    selection: async () => row,
    reject: async credential => { rejected.push(credential.id); },
  };
  const account = new GitHubAccountService({
    vault, fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (new URL(url).pathname === "/graphql") {
        const { status: probeStatus = 200, canCreate = true, accountId = 7, scopes } = accessChecks[preflight++] ?? {};
        const { query, variables } = JSON.parse(options.body);
        assert.match(query, /^query\(/u);
        assert.deepEqual(variables, { owner: "IIITYRAELIII", name: "AgentHub" });
        return Response.json({ data: {
          viewer: { databaseId: accountId }, repository: { viewerCanCreateIssues: canCreate, hasIssuesEnabled: true },
        } }, { status: probeStatus, headers: scopes == null ? {} : { "X-OAuth-Scopes": scopes } });
      }
      if (status === "offline") throw new Error("response connection lost");
      return Response.json({ html_url: issueUrl, number: 42 }, { status });
    },
  });
  return { account, vault, calls, rejected };
}

test("feedback creates an issue as the selected account with only confirmed title and text", async () => {
  const { account, calls } = fixture();
  assert.deepEqual(await submitGitHubIssueFeedback(account, input), { issueUrl, issueNumber: 42 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.github.com/repos/IIITYRAELIII/AgentHub/issues");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.Authorization, "Bearer fixture-token");
  assert.equal(calls[0].options.redirect, "error");
  assert.deepEqual(JSON.parse(calls[0].options.body), { title: input.title, body: input.text });
});

test("feedback checks current authorization, confirmation and account selection before the GitHub request", async () => {
  for (const [options, fields, message] of [
    [{ initial: false }, {}, /Войдите в GitHub/u],
    [{ expired: true }, {}, /Переподключите/u],
    [{}, { accountId: 8 }, /сменился/u],
    [{}, { confirmed: false }, /Подтвердите/u],
    [{}, { attachments: ["local-image"] }, /Хранилище вложений/u],
  ]) {
    const { account, calls } = fixture(options);
    assert.match((await submitGitHubIssueFeedback(account, { ...input, ...fields })).error, message);
    assert.equal(calls.length, 0);
  }
  const { account, vault, calls } = fixture();
  vault.selection = async () => ({ id: "replaced-while-loading" });
  assert.match((await submitGitHubIssueFeedback(account, input)).error, /изменилось/u);
  assert.equal(calls.length, 0);
});

test("feedback distinguishes permission refusal, rejected credentials and an unconfirmed outcome", async () => {
  const badRequest = fixture({ status: 400 });
  assert.deepEqual(await submitGitHubIssueFeedback(badRequest.account, input), {
    error: "GitHub отклонил запрос на публикацию (400).",
  });
  assert.equal(badRequest.calls.length, 1);
  const denied = fixture({ status: 403 });
  assert.match((await submitGitHubIssueFeedback(denied.account, input)).error, /403.*доступ/u);
  assert.equal(denied.calls.length, 1);
  const rejected = fixture({ status: 401 });
  assert.match((await submitGitHubIssueFeedback(rejected.account, input)).error, /Войдите/u);
  assert.deepEqual(rejected.rejected, ["connection"]);
  for (const status of [408, 503, "offline"]) {
    const uncertain = fixture({ status });
    const result = await submitGitHubIssueFeedback(uncertain.account, input);
    assert.equal(result.unknown, true);
    assert.equal(result.issueListUrl, "https://github.com/IIITYRAELIII/AgentHub/issues");
    assert.equal(uncertain.calls.length, 1);
  }
});

async function feedbackControl(t, extension = "sqlite", receiptOptions, publishAttachments) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-issue-receipt-"));
  const file = path.join(directory, "desktop-control-receipts." + extension);
  const routers = [];
  t.after(async () => {
    for (const router of routers) await router.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { account, calls } = fixture();
  const open = () => {
    const router = createDesktopControlRouter({
      handlers: {
        "submit-bug-report": params => submitGitHubIssueFeedback(account, params, { publishAttachments }),
        "send-message": () => ({ accepted: true }),
      },
      mutationActions: ["submit-bug-report", "send-message"],
      receiptFile: file,
      receiptOptions,
    });
    routers.push(router);
    return router;
  };
  const control = (context = {}, fields = {}) => ({
    action: "submit-bug-report", params: { ...input, ...fields },
    context: { source: "local-mini-app", commandId: input.reportId, ...context },
  });
  const send = (router, commandId) => router.handleDesktopControl({
    action: "send-message", params: { text: "A normal chat message" },
    context: { source: "local-mini-app", commandId },
  });
  return { file, open, control, send, calls };
}

for (const extension of ["sqlite", "json"]) {
  test("feedback ACK and reconnect preserve only the original publication in " + extension, async (t) => {
    const { open, control, calls } = await feedbackControl(t, extension);
    const sender = open();
    const result = await sender.handleDesktopControl(control());
    assert.deepEqual(result, { issueUrl, issueNumber: 42 });
    assert.equal(await sender.forgetDesktopControl(input.reportId), false);
    assert.equal(await sender.forgetDesktopControl("github-issue:" + input.reportId), false);
    await sender.close();
    const reopened = open();
    assert.deepEqual(await reopened.handleDesktopControl(
      control({ source: "local-vscode-webview", commandId: "reconnected-wire" }, { limit: 5, maxResponseBytes: 20 }),
    ), result);
    for (const [context, fields] of [
      [{ userId: "different-owner" }, {}],
      [{ source: "trusted-device", userId: "paired" }, {}],
      [{}, { accountId: 8 }],
      [{}, { title: "Another report" }],
      [{}, { confirmed: false }],
    ]) await assert.rejects(reopened.handleDesktopControl(control(context, fields)), /fingerprint conflict/u);
    await assert.rejects(reopened.handleDesktopControl(control({ source: "trusted-device" })), /авторизованная/u);
    assert.equal(calls.length, 1);
  });
}

test("the ordinary SQLite budget still accepts its last command after a delivered report", async (t) => {
  const { open, control, send, file, calls } = await feedbackControl(t);
  const sender = open();
  assert.deepEqual(await send(sender, "warmup"), { accepted: true });
  assert.equal(await sender.forgetDesktopControl("warmup"), true);
  const database = new DatabaseSync(file);
  try {
    const seed = database.prepare(`
      INSERT INTO durable_command_receipts(id,fingerprint,action,phase,result_json,created_at_ms,updated_at_ms)
      VALUES(?, 'prior', 'send-message', 'completed', '{}', 0, 0)
    `);
    database.exec("BEGIN");
    for (let i = 0; i < 1999; i++) seed.run("prior-" + i);
    database.exec("COMMIT");
  } finally { database.close(); }
  assert.deepEqual(await sender.handleDesktopControl(control()), { issueUrl, issueNumber: 42 });
  assert.equal(await sender.forgetDesktopControl(input.reportId), false);
  assert.deepEqual(await sender.handleDesktopControl(control()), { issueUrl, issueNumber: 42 });
  assert.deepEqual(await send(sender, "last-normal"), { accepted: true });
  await assert.rejects(send(sender, "over-budget"), /unacknowledged results/u);
  assert.equal(await sender.forgetDesktopControl("last-normal"), true);
  assert.deepEqual(await send(sender, "after-normal-ack"), { accepted: true });
  assert.equal(calls.length, 1);
});

test("SQLite prunes expired terminal feedback and refuses its old identity after removal", async (t) => {
  const { open, control, send, file, calls } = await feedbackControl(t);
  const sender = open();
  await send(sender, "ordinary");
  const expiredAt = Date.now() - githubIssueReportRetentionMs - 60_000;
  const expiredId = reportId(expiredAt);
  const expiredKey = "github-issue:" + expiredId;
  const database = new DatabaseSync(file);
  try {
    const seed = database.prepare(`
      INSERT INTO durable_command_receipts(id,fingerprint,action,phase,result_json,created_at_ms,updated_at_ms)
      VALUES(?, 'prior', 'submit-bug-report', ?, '{}', ?, ?)
    `);
    const now = Date.now();
    database.exec("BEGIN");
    for (let i = 0; i < 253; i++) seed.run("recent-" + i, "completed", now, now);
    seed.run(expiredKey, "completed", expiredAt, expiredAt);
    seed.run("expired-effect", "effect-started", expiredAt, expiredAt);
    // At the maximum possible clock skew, a still valid report can be older
    // in the journal than its full 24-hour client replay window.
    const skewedAt = now - githubIssueReportRetentionMs + 60_000;
    seed.run("still-replayable", "completed", skewedAt, skewedAt);
    database.exec("COMMIT");
    assert.deepEqual(await sender.handleDesktopControl(control()), { issueUrl, issueNumber: 42 });
    const get = database.prepare("SELECT phase FROM durable_command_receipts WHERE id = ?");
    assert.equal(get.get(expiredKey), undefined);
    assert.equal(get.get("expired-effect").phase, "effect-started");
    assert.equal(get.get("still-replayable").phase, "completed");
    const expired = await sender.handleDesktopControl(control({}, { reportId: expiredId }));
    assert.equal(expired.unknown, true);
    assert.match(expired.error, /Истёк/u);
    await assert.rejects(sender.handleDesktopControl(control({}, { reportId: reportId() })), /retained receipt capacity/u);
    assert.deepEqual(await send(sender, "next-ordinary"), { accepted: true });
    assert.equal(calls.length, 1);
  } finally { database.close(); }
});

test("a lost SQLite publication receipt reopens as unknown and does not send GitHub another POST", async (t) => {
  let uploads = 0;
  const { open, control, file, calls } = await feedbackControl(t, "sqlite", undefined, async () => {
    uploads += 1;
    return { links: [{ name: "capture.png", url: "https://storage.to/FQxyz1234" }], discard: assert.fail };
  });
  const fields = { attachments: ["synthetic-capture"] };
  const sender = open();
  await sender.handleDesktopControl(control({}, fields));
  await sender.close();
  const database = new DatabaseSync(file);
  try {
    database.prepare(`
      UPDATE durable_command_receipts
      SET phase = 'effect-started', result_json = NULL, effect_started_at_ms = 1
      WHERE id = ?
    `).run("github-issue:" + input.reportId);
  } finally { database.close(); }
  const reopened = open();
  const result = await reopened.handleDesktopControl(control({ source: "local-vscode-webview" }, fields));
  assert.equal(result.unknown, true);
  assert.deepEqual(await reopened.handleDesktopControl(control({}, fields)), result);
  assert.equal(calls.filter(call => new URL(call.url).pathname.endsWith("/issues")).length, 1);
  assert.equal(uploads, 1);
});

for (const extension of ["sqlite", "json"]) {
  test("expired feedback only retires a known exited owner in " + extension, async (t) => {
    const exitedPid = process.pid + 1;
    const { open, control, send, file, calls } = await feedbackControl(t, extension, {
      isProcessAlive: (pid) => pid !== exitedPid,
    });
    const router = open();
    await send(router, "warmup");
    const now = Date.now();
    const old = now - githubIssueReportRetentionMs - 60_000;
    const exitedId = reportId(old);
    const liveId = reportId(old);
    const futureId = reportId(now + 600_000);
    const record = (id, phase, time, pid) => ({
      id: "github-issue:" + id, fingerprint: "prior", action: "submit-bug-report", phase,
      createdAtMs: time, updatedAtMs: time,
      ...(pid ? { effectOwner: { pid, token: id }, effectStartedAtMs: time } : { result: {} }),
    });
    const records = [
      ...Array.from({ length: 253 }, () => record(reportId(now), "completed", now)),
      record(exitedId, "effect-started", old, exitedPid),
      record(liveId, "effect-started", old, process.pid),
      record(futureId, "effect-started", old, exitedPid),
    ];
    let readPhase;
    if (extension === "sqlite") {
      const database = new DatabaseSync(file);
      try {
        const insert = database.prepare(`
          INSERT INTO durable_command_receipts (
            id, fingerprint, action, phase, result_json, effect_owner_json,
            effect_started_at_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        database.exec("BEGIN");
        for (const r of records) insert.run(r.id, r.fingerprint, r.action, r.phase,
          JSON.stringify(r.result ?? null), JSON.stringify(r.effectOwner ?? null),
          r.effectStartedAtMs ?? null, r.createdAtMs, r.updatedAtMs);
        database.exec("COMMIT");
      } finally { database.close(); }
      readPhase = (id) => {
        const read = new DatabaseSync(file, { readOnly: true });
        try {
          return read.prepare("SELECT phase FROM durable_command_receipts WHERE id = ?").get("github-issue:" + id)?.phase;
        } finally { read.close(); }
      };
    } else {
      const journal = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...journal, records: [...journal.records, ...records] }));
      readPhase = async (id) => JSON.parse(await readFile(file, "utf8")).records
        .find((r) => r.id === "github-issue:" + id)?.phase;
    }

    assert.equal((await router.handleDesktopControl(control({}, { reportId: exitedId }))).unknown, true);
    assert.equal(calls.length, 0);
    assert.deepEqual(await router.handleDesktopControl(control({}, { reportId: reportId() })), { issueUrl, issueNumber: 42 });
    assert.equal(await readPhase(exitedId), undefined);
    assert.equal(await readPhase(liveId), "effect-started");
    assert.equal(await readPhase(futureId), "effect-started");
    assert.equal((await router.handleDesktopControl(control({}, { reportId: exitedId }))).unknown, true);
    assert.equal(calls.length, 1);
  });
}

test("feedback puts only permitted file links in the issue and replays its exact receipt", async t => {
  const storageCalls = [];
  const link = "https://storage.to/FQxyz1234";
  const publishAttachments = async (files) => {
    storageCalls.push(files);
    return { links: [{ name: "capture [1].png", url: link }], discard: assert.fail };
  };
  const { open, control, calls } = await feedbackControl(t, "sqlite", undefined, publishAttachments);
  const sender = open();
  const params = { attachments: ["synthetic-capture"] };
  assert.deepEqual(await sender.handleDesktopControl(control({}, params)), { issueUrl, issueNumber: 42 });
  await sender.close();
  assert.deepEqual(await open().handleDesktopControl(control({}, params)), { issueUrl, issueNumber: 42 });
  assert.deepEqual(storageCalls, [params.attachments]);
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ["/graphql", "/graphql", "/repos/IIITYRAELIII/AgentHub/issues"]);
  assert.deepEqual(JSON.parse(calls[2].options.body), {
    title: input.title, body: input.text + "\n\nВложения (доступны 7 суток)\n\n- [capture \\[1\\].png](" + link + ")",
  });
});

test("feedback checks GitHub authorization before placing a file and stops after storage refusal", async () => {
  let attempts = 0;
  const publishAttachments = async () => { ++attempts; throw new Error("Склад недоступен"); };
  const params = { ...input, attachments: ["synthetic-capture"] };
  const unauthorized = fixture({ initial: false });
  assert.match((await submitGitHubIssueFeedback(unauthorized.account, params, { publishAttachments })).error, /Войдите/u);
  assert.equal(attempts, 0);
  assert.equal(unauthorized.calls.length, 0);
  const authorized = fixture();
  const result = await submitGitHubIssueFeedback(authorized.account, params, { publishAttachments });
  assert.match(result.error, /Склад недоступен/u);
  assert.equal(result.unknown, undefined);
  assert.equal(attempts, 1);
  assert.deepEqual(authorized.calls.map(call => new URL(call.url).pathname), ["/graphql"]);
});

test("revoked credentials and known issue permission denials prevent all storage and issue creation", async () => {
  const params = { ...input, attachments: ["synthetic-capture"] };
  for (const [access, error] of [
    [{ status: 401 }, /Войдите/u], [{ canCreate: false }, /403/u],
    [{ accountId: 99 }, /403/u], [{ scopes: "read:org" }, /403/u],
  ]) {
    const { account, calls, rejected } = fixture({ accessChecks: [access] });
    const result = await submitGitHubIssueFeedback(account, params, {
      publishAttachments: async () => assert.fail("Should not transfer attachments"),
    });
    assert.match(result.error, error);
    assert.deepEqual(calls.map(call => new URL(call.url).pathname), ["/graphql"]);
    assert.deepEqual(rejected, access.status === 401 ? ["connection"] : []);
  }
});

test("feedback removes placed files on a definitive denial, keeps them on an unknown issue outcome", async () => {
  const params = { ...input, attachments: ["synthetic-capture"] };
  for (const [settings, expectedCalls, cleanup] of [
    [{ accessChecks: [{}, { canCreate: false }] }, 2, 1],
    [{ status: 400 }, 3, 1],
    [{ status: 403 }, 3, 1],
    [{ status: 408 }, 3, 0],
    [{ status: 503 }, 3, 0],
    [{ status: "offline" }, 3, 0],
  ]) {
    const { account, calls } = fixture(settings);
    let discarded = 0;
    const result = await submitGitHubIssueFeedback(account, params, {
      publishAttachments: async () => {
        assert.deepEqual(calls.map(call => new URL(call.url).pathname), ["/graphql"]);
        return { links: [{ name: "capture.png", url: "https://storage.to/FQxyz1234" }], discard: async () => ++discarded };
      },
    });
    assert.equal(result.unknown === true, !cleanup);
    if (settings.status === 400) assert.match(result.error, /GitHub отклонил запрос.*400/u);
    assert.equal(discarded, cleanup);
    assert.equal(calls.length, expectedCalls);
  }
});
