import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { GitHubAccountService } from "../../src/application/github-account-service.mjs";
import { submitGitHubIssueFeedback } from "../../src/application/github-issue-feedback.mjs";
import { createDesktopControlRouter } from "../../src/interfaces/desktop/desktop-control-router.mjs";

const issueUrl = "https://github.com/IIITYRAELIII/AgentHub/issues/42";
const input = {
  accountId: 7, confirmed: true, reportId: "12345678-1234-1234-1234-123456789012",
  title: "Опечатка в настройках", text: "Только этот текст.",
  privateLog: "omit", repository: "not-the-destination",
};

function fixture({ status = 201, initial = true, expired = false } = {}) {
  const calls = [];
  const rejected = [];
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
    [{}, { attachments: ["local-image"] }, /скриншоты в GitHub/u],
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
  const denied = fixture({ status: 403 });
  assert.match((await submitGitHubIssueFeedback(denied.account, input)).error, /403.*доступ/u);
  assert.equal(denied.calls.length, 1);
  const rejected = fixture({ status: 401 });
  assert.match((await submitGitHubIssueFeedback(rejected.account, input)).error, /Войдите/u);
  assert.deepEqual(rejected.rejected, ["connection"]);
  for (const status of [503, "offline"]) {
    const uncertain = fixture({ status });
    const result = await submitGitHubIssueFeedback(uncertain.account, input);
    assert.equal(result.unknown, true);
    assert.equal(result.issueListUrl, "https://github.com/IIITYRAELIII/AgentHub/issues");
    assert.equal(uncertain.calls.length, 1);
  }
});

test("an identical report joins the durable control receipt after transport reconnect", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-issue-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { account, calls } = fixture();
  const open = () => createDesktopControlRouter({
    handlers: { "submit-bug-report": params => submitGitHubIssueFeedback(account, params) },
    mutationActions: ["submit-bug-report"],
    receiptFile: path.join(directory, "control.json"),
  });
  const control = commandId => ({
    action: "submit-bug-report", params: input,
    context: { source: "local-mini-app", userId: "owner", commandId },
  });
  const sender = open();
  assert.deepEqual(await sender.handleDesktopControl(control("first-wire")), { issueUrl, issueNumber: 42 });
  assert.equal(await sender.forgetDesktopControl(input.reportId), false);
  const reopened = open();
  assert.deepEqual(await reopened.handleDesktopControl(control("reconnected-wire")), { issueUrl, issueNumber: 42 });
  await assert.rejects(reopened.handleDesktopControl({
    ...control("unrelated-wire"), params: { ...input, title: "Another report" },
  }));
  assert.equal(calls.length, 1);
});
