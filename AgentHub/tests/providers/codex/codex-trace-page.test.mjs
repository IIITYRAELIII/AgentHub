import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, appendFile, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { readCodexTracePageInWorker } from "../../../src/providers/codex/codex-rollout-activity-worker-client.mjs";
import { readCodexRolloutActivity } from "../../../src/providers/codex/codex-rollout-activity.mjs";

const turnId = "turn-details";
const meta = { type: "session_meta", payload: { id: "01a0ea85-db2c-7bd3-bfad-2634824c6069" } };
const row = (index, text = `block-${index}`) => ({ type: "response_item", payload: {
  type: "message", id: `analysis-${index}`, role: "assistant", phase: "analysis",
  content: [{ type: "output_text", text }], internal_chat_message_metadata_passthrough: { turn_id: turnId },
} });
const jsonl = rows => `${rows.map(value => JSON.stringify(value)).join("\n")}\n`;
const started = id => ({ type: "event_msg", payload: { type: "task_started", turn_id: id } });

test("native trace range proves only its pinned bytes, preserves pagination and reuses a verified seek",
  async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "hub603-trace-range-"));
    const file = path.join(folder, "rollout.jsonl");
    const legacy = { turnId, groupId: "commentary:analysis-1" };
    const request = { ...legacy, sourceProof: "turn-range-v1", expectedSessionId: meta.payload.id };
    const prefix = jsonl([meta, started("older-turn"), {
      type: "response_item", payload: { type: "function_call_output", output: "p".repeat(12 * 1024 * 1024) },
    }]);
    const range = jsonl([started(turnId), ...Array.from({ length: 60 }, (_, i) => row(i))]);
    const source = prefix + range;
    const readMeasured = async params => {
      let timing;
      const page = await readCodexTracePageInWorker(file, params, value => { timing = value; });
      return { page, timing };
    };
    try {
      await writeFile(file, source);
      const prior = await readCodexTracePageInWorker(file, legacy);
      const { page: quote, timing: cold } = await readMeasured(request);
      assert.equal(quote.sourceSize, Buffer.byteLength(source));
      assert.equal(quote.sourceHash.split(":")[1], String(Buffer.byteLength(prefix)));
      assert.deepEqual(quote.groups, prior.groups);
      assert.equal(quote.generation, prior.generation);
      assert.equal(cold.traceMetrics.scope, "turn-range");
      assert.ok(cold.traceMetrics.seekReadBytes > 0);
      assert.ok(cold.traceMetrics.seekReadBytes + cold.traceMetrics.sourceReadBytes
        + cold.traceMetrics.provenanceReadBytes < Buffer.byteLength(prefix));
      const { page: repeat, timing: warm } = await readMeasured(request);
      assert.deepEqual(repeat, quote);
      assert.equal(warm.traceMetrics.seekReadBytes, 0);
      assert.ok(warm.traceMetrics.sourceReadBytes >= Buffer.byteLength(range));
      assert.ok(warm.returnMs >= 0);

      const first = await readCodexTracePageInWorker(file, { ...request, groupId: undefined });
      assert.equal(first.nextOffset, 50);
      const frozen = { ...request, generation: first.generation, sourceSize: first.sourceSize, sourceHash: first.sourceHash };
      await appendFile(file, jsonl([started("later-turn"), row(99)]));
      const next = await readCodexTracePageInWorker(file, { ...frozen, groupId: undefined, offset: first.nextOffset });
      assert.deepEqual(next.groups.map(group => group.id),
        Array.from({ length: 10 }, (_, index) => `commentary:analysis-${50 + index}`));
      assert.equal(next.nextOffset, null);
      assert.equal(next.sourceHash, first.sourceHash);

      // Rewriting a foreign turn's same-length bytes is outside the new proof.
      const changedPrefix = prefix.replace("pppp", "zzzz");
      await writeFile(file, changedPrefix + range);
      assert.deepEqual((await readCodexTracePageInWorker(file, frozen)).groups, quote.groups);
      await assert.rejects(readCodexTracePageInWorker(file, { ...legacy, sourceHash: prior.sourceHash }), /prefix changed/);
      await assert.rejects(readCodexTracePageInWorker(file, { ...request, expectedSessionId: "foreign-thread" }),
        /identity unavailable/);

      await writeFile(file, prefix + range.replace("block-1", "other-1"));
      let failed;
      await assert.rejects(readCodexTracePageInWorker(file, frozen, (timing, outcome) => {
        failed = { timing, outcome };
      }), /range changed/);
      assert.equal(failed.outcome, "failed");
      assert.ok(failed.timing.traceMetrics.sourceReadBytes > 0);
      await writeFile(file, source.slice(0, -30));
      await assert.rejects(readCodexTracePageInWorker(file, frozen), /source changed/);
      await rename(file, path.join(folder, "former.jsonl"));
      await writeFile(file, source);
      await assert.rejects(readCodexTracePageInWorker(file, frozen), /range changed/);
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

test("range verification keeps partial rows and falls back on a repeated or missing lifecycle start", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "hub603-trace-boundary-"));
  const file = path.join(folder, "rollout.jsonl");
  const request = { turnId, groupId: "commentary:analysis-1", sourceProof: "turn-range-v1" };
  try {
    await writeFile(file, jsonl([meta, started(turnId), row(1)]) + JSON.stringify(row(1)));
    const first = await readCodexTracePageInWorker(file, request);
    assert.match(first.sourceHash, /^turn-range-v1:/);
    await appendFile(file, "\n");
    await assert.rejects(readCodexTracePageInWorker(file, request), /ambiguous/);
    await writeFile(file, jsonl([meta, started(turnId), row(1), started(turnId), row(1)]));
    await assert.rejects(readCodexTracePageInWorker(file, request), /ambiguous/);
    await writeFile(file, jsonl([meta, row(1)]));
    const legacy = await readCodexTracePageInWorker(file, request);
    assert.match(legacy.sourceHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(legacy.groups, first.groups);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("a complete task start at the first byte of the seek overlap is included in duplicate detection", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "hub603-trace-overlap-"));
  const file = path.join(folder, "rollout.jsonl");
  const request = { turnId, groupId: "commentary:analysis-1", sourceProof: "turn-range-v1" };
  try {
    for (const shift of [0, 1]) {
      const twoStarts = "\n".repeat(shift) + jsonl([started(turnId), row(1), started(turnId), row(1)]);
      const padding = text => jsonl([{ type: "ignored", payload: { text } }]);
      const tail = twoStarts + padding("x".repeat(1024 * 1024 - Buffer.byteLength(twoStarts + padding(""))));
      assert.equal(Buffer.byteLength(tail), 1024 * 1024);
      await writeFile(file, jsonl([meta]) + tail);
      await assert.rejects(readCodexTracePageInWorker(file, request), /missing or ambiguous/);
    }
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("large tool results and item completion events cannot hide a later exact streaming quote source", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub469-tool-result-"));
  const file = path.join(directory, "rollout.jsonl");
  try {
    const output = "image or tool result ".repeat(230_000);
    const ignored = ["custom_tool_call_output", "customToolCallOutput", "function_call_output", "functionCallOutput"]
      .map(type => ({ type: "response_item", payload: { type, call_id: "old-tool", output } }));
    const fileChange = { type: "event_msg", payload: { type: "item_completed", turn_id: "old-turn",
      item: { type: "FileChange", id: "old-edit", stdout: output } } };
    const source = jsonl([meta, ...ignored, fileChange, row(7, "Exact currently visible source")]);
    await writeFile(file, source);
    const page = await readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-7" });
    assert.equal(page.groups[0].reasoning, "Exact currently visible source");
    assert.equal(page.groups.length, 1);
    assert.equal(await readFile(file, "utf8"), source);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("oversized compacted history cannot hide an exact current commentary source", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub237-trace-"));
  const file = path.join(directory, "rollout.jsonl");
  const compacted = { type: "compacted", payload: { replacement_history: [{
    role: "user", content: [{ type: "input_text", text: 'escaped \\" \u0001 🦊 '.repeat(400_000) }],
  }] } };
  try {
    const user = { type: "response_item", payload: { type: "message", role: "user",
      content: [{ type: "input_text", text: "user context ".repeat(400_000) }] } };
    const source = jsonl([meta, compacted, user,
      { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
      row(1, "Current exact commentary"), compacted, user, row(2),
    ]);
    await writeFile(file, source);
    const page = await readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-1" });
    assert.equal(page.groups[0].reasoning, "Current exact commentary");
    assert.equal(page.groups.length, 1);
    assert.equal(await readFile(file, "utf8"), source);
    const stable = { ...page, groups: undefined, groupId: "commentary:analysis-1" };
    await appendFile(file, jsonl([row(3)]));
    assert.deepEqual((await readCodexTracePageInWorker(file, stable)).groups, page.groups);
    await writeFile(file, source.replace("escaped", "changed"));
    await assert.rejects(readCodexTracePageInWorker(file, stable), /prefix changed|source changed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("compaction projection cannot admit oversized trace data or malformed records", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub237-trace-guards-"));
  const file = path.join(directory, "rollout.jsonl");
  const huge = "x".repeat(4 * 1024 * 1024 + 100);
  try {
    for (const record of [
      JSON.stringify(row(1, huge)),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: turnId, text: huge } }),
      `{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"FileChange","stdout":"${huge}\\q"}}}`,
      JSON.stringify({ type: "compacted", payload: { text: huge } }).slice(0, -1),
      `{"type":"compacted","payload":{"text":"${huge}\\q"}}`,
      `{"type":"compacted","payload":{"text":"${huge}"},"type":"response_item"}`,
      `{"type":"compacted","payload":{"text":"${huge}\\u0G00"}}`,
      `{"type":"compacted","${huge}":1}`,
    ]) {
      await writeFile(file, jsonl([meta]) + record + "\n" + jsonl([row(2)]));
      await assert.rejects(readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-2" }),
        /read budget|invalid record/);
    }
    await writeFile(file, jsonl([meta, row(1), { type: "compacted", payload: { text: huge } }, row(1)]));
    await assert.rejects(readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-1" }), /ambiguous/);
    await writeFile(file, jsonl([meta]) + `{"type":"compacted","payload":{"text":"${huge}`);
    await assert.rejects(readCodexTracePageInWorker(file, { turnId }), /incomplete record/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("worker preview stays bounded; explicit pages recover every exact block without rewriting rollout", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub239-trace-"));
  const file = path.join(directory, "rollout.jsonl");
  const source = jsonl([meta, ...Array.from({ length: 600 }, (_, i) => row(i, i === 0 ? `start-${"Ж".repeat(50_000)}` : undefined))]);
  try {
    await writeFile(file, source);
    const preview = await readCodexRolloutActivity(file);
    assert.equal(preview.activityGroups[turnId].length, 256);
    let page = await readCodexTracePageInWorker(file, { turnId });
    const all = [...page.groups];
    const first = page;
    await appendFile(file, jsonl([row(600)]));
    while (page.nextOffset !== null) {
      page = await readCodexTracePageInWorker(file, { ...first, groups: undefined, turnId, offset: page.nextOffset });
      assert.ok(page.groups.length <= 50);
      all.push(...page.groups);
    }
    assert.equal(all.length, 600);
    assert.equal(all[0].reasoning, `start-${"Ж".repeat(50_000)}`);
    assert.equal(all.at(-1).id, "commentary:analysis-599");
    const exact = await readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-0" });
    assert.deepEqual(exact.groups, [all[0]]);
    assert.equal(await readFile(file, "utf8"), source + jsonl([row(600)]));
    await writeFile(file, source.replace("block-1", "other-1") + jsonl([row(600)]));
    await assert.rejects(readCodexTracePageInWorker(file, { ...first, groups: undefined, offset: 50 }), /prefix changed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("large-turn exact reuse verifies bytes and rejects a duplicate in the appended suffix", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub583-exact-large-turn-"));
  const file = path.join(directory, "rollout.jsonl");
  const groupId = "commentary:analysis-300";
  const request = { turnId, groupId };
  const source = jsonl([meta, ...Array.from({ length: 600 }, (_, index) => row(index))]);
  try {
    await writeFile(file, source);
    const exact = await readCodexTracePageInWorker(file, request);
    assert.equal(exact.groups[0].reasoning, "block-300");
    assert.deepEqual(await readCodexTracePageInWorker(file, request), exact);
    const other = await readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-599" });
    assert.equal(other.groups[0].reasoning, "block-599");
    await appendFile(file, jsonl([row(300)]));
    await assert.rejects(readCodexTracePageInWorker(file, request), /missing or ambiguous/);
    await writeFile(file, source.replace("block-300", "other-300"));
    assert.equal((await readCodexTracePageInWorker(file, request)).groups[0].reasoning, "other-300");
    await assert.rejects(readCodexTracePageInWorker(file, { ...request, sourceHash: exact.sourceHash }), /prefix changed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("exact trace resolves a complete first session record beyond the ordinary provenance window", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "agent-hub-long-trace-provenance-"));
  const file = path.join(folder, "rollout.jsonl");
  try {
    const wideMeta = { ...meta, payload: { ...meta.payload, instructions: "Ж".repeat(150_000) } };
    await writeFile(file, jsonl([wideMeta, row(1, "exact after long session metadata")]));
    assert.equal((await readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-1" })).groups[0].reasoning,
      "exact after long session metadata");
    await writeFile(file, jsonl([wideMeta, row(1), { ...meta, payload: { id: "different-session" } }]));
    await assert.rejects(readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-1" }), /identity unavailable/u);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("trace lookup rejects duplicate identities, foreign turns and oversized blocks explicitly", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub239-trace-"));
  const file = path.join(directory, "rollout.jsonl");
  try {
    await writeFile(file, jsonl([meta, row(1), row(1)]));
    await assert.rejects(readCodexTracePageInWorker(file, { turnId, groupId: "commentary:analysis-1" }), /ambiguous/);
    assert.deepEqual((await readCodexTracePageInWorker(file, { turnId: "foreign" })).groups, []);
    await writeFile(file, jsonl([meta, row(1, "x".repeat(600_000))]));
    await assert.rejects(readCodexTracePageInWorker(file, { turnId }), /transport budget/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("exact reads verify the old prefix and see new evidence after append, rewrite, and replacement", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub546-exact-trace-"));
  const file = path.join(directory, "rollout.jsonl");
  const request = { turnId, groupId: "commentary:analysis-1" };
  const start = { type: "event_msg", payload: { type: "task_started", turn_id: turnId } };
  const ignored = { type: "response_item", payload: { type: "function_call_output", output: "unrelated old bytes" } };
  const initial = jsonl([meta, ignored, start, row(1), row(2)]);
  const digest = value => createHash("sha256").update(value).digest("hex");
  try {
    await writeFile(file, initial);
    const first = await readCodexTracePageInWorker(file, request);
    const frozen = { ...request, sourceSize: first.sourceSize, sourceHash: first.sourceHash, generation: first.generation };
    assert.equal(first.sourceHash, digest(initial));
    assert.deepEqual(await readCodexTracePageInWorker(file, frozen), first);
    const appended = row(3);
    delete appended.payload.internal_chat_message_metadata_passthrough;
    await appendFile(file, jsonl([appended]));
    const [grown, other, fixed] = await Promise.all([
      readCodexTracePageInWorker(file, request),
      readCodexTracePageInWorker(file, { ...request, groupId: "commentary:analysis-3" }),
      readCodexTracePageInWorker(file, frozen),
    ]);
    assert.deepEqual(grown.groups, first.groups);
    assert.equal(grown.sourceHash, digest(initial + jsonl([appended])));
    assert.equal(other.groups[0].reasoning, "block-3");
    assert.deepEqual(fixed, first);
    await appendFile(file, jsonl([row(1)]));
    await assert.rejects(readCodexTracePageInWorker(file, request), /ambiguous/);
    await writeFile(file, initial.replace("unrelated old bytes", "unrelated new bytes"));
    await assert.rejects(readCodexTracePageInWorker(file, frozen), /prefix changed/);
    assert.deepEqual((await readCodexTracePageInWorker(file, request)).groups, first.groups);
    await rename(file, path.join(directory, "prior.jsonl"));
    await writeFile(file, initial.replace("block-1", "fresh-1"));
    await assert.rejects(readCodexTracePageInWorker(file, frozen), /prefix changed/);
    assert.equal((await readCodexTracePageInWorker(file, request)).groups[0].reasoning, "fresh-1");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an incomplete last record is reconsidered when it acquires a newline", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub546-partial-trace-"));
  const file = path.join(directory, "rollout.jsonl");
  const request = { turnId, groupId: "commentary:analysis-1" };
  try {
    await writeFile(file, jsonl([meta, row(1)]) + JSON.stringify(row(1)));
    assert.equal((await readCodexTracePageInWorker(file, request)).groups[0].reasoning, "block-1");
    await appendFile(file, "\n");
    await assert.rejects(readCodexTracePageInWorker(file, request), /ambiguous/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a tool detail is read by exact call without putting arguments in the ordinary trace page", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-tool-detail-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "rollout.jsonl");
  const call = (id, command, nativeTurn) => ({ type: "response_item", payload: {
    type: "custom_tool_call", id, name: "exec",
    input: "await tools.exec_command({ cmd: " + JSON.stringify(command) + " })",
    internal_chat_message_metadata_passthrough: { turn_id: nativeTurn },
  } });
  await writeFile(file, jsonl([meta, started("foreign-turn"), call("second-call", "foreign", "foreign-turn"),
    started(turnId), row(1), call("first-call", "git diff", turnId), call("second-call", "git status --short", turnId),
    { type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
      item: { id: "search", type: "mcpToolCall", server: "agent_hub", tool: "hub_messages_search",
        arguments: { query: "SYNTHETIC_QUERY", context_token: "SYNTHETIC_TOKEN", mode: "phrase",
          role: "user", limit: 4, offset: 0 } } } },
  ]));
  const identity = { turnId, expectedSessionId: meta.payload.id, sourceProof: "turn-range-v1" };
  const summary = await readCodexTracePageInWorker(file, identity);
  assert.doesNotMatch(JSON.stringify(summary), /git diff|git status|foreign/);
  const detail = await readCodexTracePageInWorker(file, { ...identity, activityId: "item:second-call" });
  assert.equal(detail.activityId, "item:second-call");
  assert.deepEqual(detail.activityDetail, {
    toolCommand: "git status --short",
    execInput: 'await tools.exec_command({ cmd: "git status --short" })',
  });
  assert.equal(detail.groups, undefined);
  assert.doesNotMatch(JSON.stringify(summary), /SYNTHETIC_|mode = phrase/u);
  const search = await readCodexTracePageInWorker(file, { ...identity, activityId: "item:search" });
  assert.deepEqual(search.activityDetail, { toolParameters: "mode = phrase\nrole = user\nlimit = 4\noffset = 0" });
  await appendFile(file, jsonl([call("second-call", "duplicate", turnId)]));
  await assert.rejects(readCodexTracePageInWorker(file, { ...identity, activityId: "item:second-call" }), /ambiguous/u);
});

test("a literal is not the exact command when a dynamic argument can replace it", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-wrapper-proof-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "rollout.jsonl");
  const call = (id, input) => ({ type: "response_item", payload: {
    type: "custom_tool_call", id, name: "exec", input,
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  } });
  const loadInput = 'text([load("first"), !!load("second")]);';
  const shellInput = 'const args = load("args"); await tools.exec_command(args);';
  await writeFile(file, jsonl([meta, started(turnId),
    call("load-data", loadInput),
    call("shell-from-storage", shellInput),
    call("literal", 'await tools.exec_command({ cmd: "echo literal" })'),
    call("constant", 'const cmd = "echo exact"; await tools.exec_command({ cmd })'),
    call("constant-template", 'const name = "fixture"; const cmd = `echo ${name}`; await tools.exec_command({ cmd })'),
    call("raw-constant", 'const workspace = "."; const path = String.raw`a\\b`; const cmd = "echo " + path; await tools.exec_command({ cmd, workdir: workspace })'),
    call("stored-argument", 'const workspace = load("fixture"); await tools.exec_command({ cmd: "echo unknown", workdir: workspace })'),
    call("missing-property", 'const state = load("fixture"); await tools.exec_command({ cmd: "echo skipped", workdir: state.missing.path })'),
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "missing-property",
      output: "TypeError: Cannot read properties of undefined (reading 'path')" } },
    { type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
      item: { id: "native-command", type: "CommandExecution", command: "echo recorded" } } },
    call("raw-shadowed", 'const String = makeString(); const cmd = String.raw`echo wrong`; await tools.exec_command({ cmd })'),
    call("raw-side-effect", 'mutateGlobal(); const cmd = String.raw`echo wrong`; await tools.exec_command({ cmd })'),
    call("mutable", 'let cmd = "echo old"; cmd = readCommand(); await tools.exec_command({ cmd })'),
    call("shadowed", 'const cmd = "echo wrong"; async function run(cmd) { await tools.exec_command({ cmd }); } await run(input)'),
    call("multiple", 'const cmd = "echo first"; await tools.exec_command({ cmd }); await tools.exec_command({ cmd: "echo second" });'),
    call("unreachable", 'const cmd = "echo skipped"; await tools["exec_" + "command"]({ cmd: "echo ran" }); if (false) await tools.exec_command({ cmd });'),
    call("early-return", 'const cmd = "echo skipped"; if (input) return; await tools.exec_command({ cmd });'),
    call("direct-empty", 'await tools.exec_command({ cmd: "", command: "echo legacy" });'),
    call("duplicate-key", 'const actual = "echo actual"; await tools.exec_command({ cmd: "echo stale", cmd: actual })'),
    call("spread", 'const actual = { cmd: "echo actual" }; await tools.exec_command({ cmd: "echo stale", ...actual })'),
    call("computed", 'await tools.exec_command({ cmd: "echo stale", ["cmd"]: "echo actual" })'),
    call("accessor", 'await tools.exec_command({ cmd: "echo stale", get cmd() { return "echo actual" } })'),
    call("dynamic", 'await tools.exec_command({ command: "echo stale", cmd: actual })'),
  ]));
  const read = activityId => readCodexTracePageInWorker(file, {
    turnId, expectedSessionId: meta.payload.id, sourceProof: "turn-range-v1", activityId: "item:" + activityId,
  });
  assert.deepEqual((await read("load-data")).activityDetail, { execInput: loadInput });
  assert.deepEqual((await read("shell-from-storage")).activityDetail, { execInput: shellInput });
  assert.equal((await read("literal")).activityDetail.toolCommand, "echo literal");
  assert.equal((await read("constant")).activityDetail.toolCommand, "echo exact");
  assert.equal((await read("constant-template")).activityDetail.toolCommand, "echo fixture");
  assert.equal((await read("raw-constant")).activityDetail.toolCommand, "echo a\\b");
  assert.equal((await read("native-command")).activityDetail.toolCommand, "echo recorded");
  assert.equal((await read("direct-empty")).activityDetail.toolCommand, "");
  for (const id of ["duplicate-key", "spread", "computed", "accessor", "dynamic", "mutable", "shadowed", "multiple",
    "raw-shadowed", "raw-side-effect", "unreachable", "early-return", "stored-argument", "missing-property"]) {
    assert.equal((await read(id)).activityDetail?.toolCommand, undefined, id);
  }
});
