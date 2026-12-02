import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readCodexAnnotationSourceInWorker } from "../../../src/providers/codex/codex-rollout-activity-worker-client.mjs";

const threadId = "thread-a";
const turnId = "turn-a";
const itemId = "msg_native-final";
const identity = { threadId, turnId, itemId };
const body = 'Exact :agent-annotation{index="1"} final.';
const meta = { type: "session_meta", payload: { id: threadId, session_id: threadId } };
const event = (type, fields = {}) => ({ type: "event_msg", payload: { type, turn_id: turnId, ...fields } });
const started = event("task_started");
const completed = event("task_complete", { last_agent_message: body });
const answer = (fields = {}, scope = {}) => event("item_completed", {
  thread_id: threadId,
  item: { type: "AgentMessage", phase: "final_answer", id: itemId,
    content: [{ type: "text", text: body }], ...fields },
  ...scope,
});
const source = [meta, started, answer(), completed];

test("the addressed rollout worker proves only one completed native final", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-citation-final-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rollout = path.join(root, "rollout.jsonl");
  const read = async (rows, overrides, suffix = "\n") => {
    await writeFile(rollout, rows.map(row => JSON.stringify(row)).join("\n") + suffix);
    return readCodexAnnotationSourceInWorker(rollout, { ...identity, ...overrides });
  };
  const large = { type: "compacted", payload: { message: "x".repeat(5 * 1024 * 1024) } };
  const compacted = { type: "compacted", payload: { replacement_history: [
    { type: "message", role: "assistant", id: itemId, phase: "final_answer", content: body },
  ] } };
  assert.equal(await read([meta, large, started, answer(), completed, compacted]), "Exact \nЦитата 1\nfinal.");
  assert.equal(await read(source, { threadId: "other-thread" }), null);
  assert.equal(await read(source, { turnId: "other-turn" }), null);
  assert.equal(await read(source, { itemId: "msg_other" }), null);
  assert.equal(await read([meta, started, answer({}, { thread_id: "other-thread" }), completed]), null);
  assert.equal(await read([meta, started, answer({ phase: "commentary" }), completed]), null);
  assert.equal(await read([meta, started, answer(), event("task_complete", { last_agent_message: "Changed." })]), null);
  assert.equal(await read([meta, started, answer(), completed, started, answer(), completed]), null);
  assert.equal(await read([meta, started, answer(), answer({ id: "msg_another" }), completed]), null);
  assert.equal(await read([meta, started, answer(), completed, answer()]), null);
  assert.equal(await read([meta, started, answer(), answer({ content: large.payload.message }), completed]), null);
  assert.equal(await read([meta, started, answer(), event("turn_aborted"), completed]), null);
  assert.equal(await read([meta, started, answer()]), null);
  assert.equal(await read(source, {}, ""), null);
});
