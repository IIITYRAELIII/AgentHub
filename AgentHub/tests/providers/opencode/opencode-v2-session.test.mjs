import assert from "node:assert/strict";
import test from "node:test";
import { openCodeV2Final, openCodeV2Route, readOpenCodeV2Turn } from "../../../src/providers/opencode/opencode-v2-session.mjs";

const code = "api_key_spend_limit_exceeded";
const raw = "sk-fixture-unpublished-key https://example.invalid/billing org-fixture proj-fixture";

function refusal(id, outcome, errorCode) {
  return { id, type: "idle", outcome, error: { type: "provider.quota", message: `${code} ${raw}`,
    response: { body: JSON.stringify({ type: "error", error: { code: errorCode, message: `Quota rejected: ${raw}` } }) } } };
}

test("OpenCode V2 projects only the typed refusal of the exact user's first idle", async () => {
  const route = openCodeV2Route("ses_fixture");
  const spend = { id: "msg_spend", type: "user" };
  const steer = { id: "msg_steer", type: "user", metadata: { agentHubTurnId: spend.id } };
  const neighbor = { id: "msg_neighbor", type: "user" };
  const newest = [refusal("msg_next_idle", "failed", "insufficient_quota"), neighbor,
    refusal("msg_unrelated_idle", "succeeded", undefined), refusal("msg_spend_idle", "failed", code), steer];
  const request = async (endpoint) => {
    if (endpoint === `${route}/message`) return { data: newest, cursor: { next: "older" } };
    if (endpoint === `${route}/message?cursor=older`) return { data: [spend] };
    assert.equal(endpoint, `${route}/message/${spend.id}`);
    return { data: spend };
  };
  const spendTurn = openCodeV2Final(await readOpenCodeV2Turn(request, route, "fixture", spend.id));
  assert.equal(spendTurn.status, "failed");
  assert.equal(spendTurn.terminalFailureCode, code);
  assert.ok(!JSON.stringify(spendTurn).includes(raw));

  const nextTurn = openCodeV2Final(await readOpenCodeV2Turn(request, route, "fixture", neighbor.id));
  assert.equal(nextTurn.status, "failed");
  assert.equal(nextTurn.terminalFailureCode, undefined);
  assert.match(nextTurn.terminalFailureDetail, /^insufficient_quota: Quota rejected:/u);
  assert.ok(!JSON.stringify(nextTurn).includes(code));
  for (const marker of raw.split(" ")) assert.ok(!JSON.stringify(nextTurn).includes(marker));
});

test("OpenCode V2 does not infer a typed refusal from malformed bodies, text or nonfailed idle", () => {
  for (const terminal of [
    refusal("msg_interrupted", "interrupted", code),
    refusal("msg_success", "succeeded", code),
    { type: "idle", outcome: "failed", error: { message: code, response: { body: `not JSON: ${code}` } } },
    { type: "idle", outcome: "failed", error: { message: code } },
  ]) {
    const result = openCodeV2Final({ terminal, steps: [] });
    assert.equal(result.terminalFailureCode, undefined);
    assert.equal(result.terminalFailureDetail, terminal.outcome === "failed" ? code : undefined);
  }
});
