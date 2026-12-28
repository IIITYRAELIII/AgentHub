import assert from "node:assert/strict";
import test from "node:test";

import { createSnapshotCollectionDelta } from "../../../src/interfaces/desktop/snapshot-collection-delta.mjs";

test("snapshot collection delta resets unknown clients and patches known versions", () => {
  const project = createSnapshotCollectionDelta({ keyOf: (item) => item.id });
  const first = project([{ id: "a", value: 1 }, { id: "b", value: 2 }]);
  assert.deepEqual(first.reset, [{ id: "a", value: 1 }, { id: "b", value: 2 }]);
  first.reset[0].value = 999;
  assert.deepEqual(project([{ id: "a", value: 1 }, { id: "b", value: 2 }], first.version), {
    baseVersion: first.version,
    version: first.version,
  });

  const next = project([{ id: "b", value: 3 }, { id: "c", value: 4 }], first.version);
  assert.equal(next.baseVersion, first.version);
  assert.deepEqual(next.upserts, [{ id: "b", value: 3 }, { id: "c", value: 4 }]);
  assert.deepEqual(next.removed, ["a"]);
  assert.deepEqual(next.order, ["b", "c"]);

  const recovered = project([{ id: "b", value: 3 }, { id: "c", value: 4 }], "unknown-version");
  assert.deepEqual(recovered.reset, [{ id: "b", value: 3 }, { id: "c", value: 4 }]);
});

test("snapshot collection delta resets clients after bounded cache eviction", () => {
  const project = createSnapshotCollectionDelta({ keyOf: (item) => item.id, cacheLimit: 2 });
  const first = project([{ id: "a", value: 1 }]);
  const second = project([{ id: "a", value: 2 }], first.version);
  project([{ id: "a", value: 3 }], second.version);

  assert.deepEqual(project([{ id: "a", value: 4 }], first.version).reset, [{ id: "a", value: 4 }]);
});

test("snapshot collection delta rejects unstable and duplicate identities", () => {
  const project = createSnapshotCollectionDelta({ keyOf: (item) => item.id });
  assert.throws(() => project([{ value: 1 }]), /stable key/u);
  assert.throws(() => project([{ id: "same" }, { id: "same" }]), /duplicate key/u);
});

test("snapshot collection delta reuses serialization for an exact source version", () => {
  let serializations = 0;
  const project = createSnapshotCollectionDelta({
    keyOf: (item) => item.id,
    serialize: (item) => {
      serializations += 1;
      return JSON.stringify(item);
    },
  });
  const item = { id: "a", value: 1 };
  const first = project([item], "", { sourceVersion: "source:1" });
  assert.equal(serializations, 1);

  item.value = 999;
  assert.deepEqual(project([item], first.version, { sourceVersion: "source:1" }), {
    baseVersion: first.version,
    version: first.version,
  });
  assert.equal(serializations, 1);

  const next = project([item], first.version, { sourceVersion: "source:2" });
  assert.equal(serializations, 2);
  assert.deepEqual(next.upserts, [{ id: "a", value: 999 }]);
});

test("four board versions preserve exact deltas across edits, reordering, removal and return", () => {
  const project = createSnapshotCollectionDelta({ keyOf: item => item.id });
  const original = [{ id: "a", title: "Задача" }, { id: "b" }, { id: "c" }];
  const first = project(original, "", { sourceVersion: "1" });
  const edited = [{ id: "c" }, { id: "a", title: "задача" }, { id: "d" }];
  const second = project(edited, first.version, { sourceVersion: "2" });
  assert.deepEqual(second.upserts, edited.slice(1));
  assert.deepEqual(second.removed, ["b"]);
  assert.deepEqual(second.order, ["c", "a", "d"]);
  const third = project([...edited].reverse(), second.version, { sourceVersion: "3" });
  assert.deepEqual(third.upserts, []);
  assert.deepEqual(third.order, ["d", "a", "c"]);
  const fourth = project([{ id: "d" }], third.version, { sourceVersion: "4" });
  assert.deepEqual(project([], fourth.version, { sourceVersion: "1" }), {
    baseVersion: fourth.version, version: first.version, upserts: original, removed: ["d"], order: ["a", "b", "c"],
  });
  const fifth = project(structuredClone(original), first.version, { sourceVersion: "5" });
  assert.deepEqual(fifth, { baseVersion: first.version, version: first.version });
});

test("versioned conversations serialize only changed cards", () => {
  const project = createSnapshotCollectionDelta({ keyOf: item => item.id, reuseItems: true });
  const cards = Array.from({ length: 300 }, (_, index) => ({
    id: String(index), unread: false, run: null, readCursor: null,
  }));
  const coldTiming = {};
  const cold = project(cards, "", { timing: coldTiming });
  assert.equal(coldTiming.conversationSerializations, 300);

  const rebuildTiming = {};
  assert.equal(project(structuredClone(cards), cold.version, { timing: rebuildTiming }).version, cold.version);
  assert.deepEqual(rebuildTiming, { conversationItems: 300, conversationSerializations: 0 });

  cards[0].unread = true;
  cards[0].run = { delivery: "acknowledged" };
  cards[0].readCursor = { revision: 3 };
  const changeTiming = {};
  const changed = project(cards, cold.version, { timing: changeTiming });
  assert.equal(changeTiming.conversationSerializations, 1);
  assert.deepEqual(changed.upserts, [cards[0]]);
  changed.upserts[0].run.delivery = "mutated by the recipient";
  assert.equal(project(cards, changed.version).version, changed.version);

  const rearranged = cards.slice(0, -1).reverse();
  const rearrangeTiming = {};
  const updated = project(rearranged, changed.version, { timing: rearrangeTiming });
  assert.equal(rearrangeTiming.conversationSerializations, 0);
  assert.deepEqual(updated.upserts, []);
  assert.deepEqual(updated.removed, ["299"]);
  assert.deepEqual(updated.order, rearranged.map(card => card.id));
  const delivered = structuredClone(rearranged);
  delivered.at(-1).run.delivery = "delivered";
  delivered.at(-1).readCursor.revision = 4;
  assert.deepEqual(project(delivered, updated.version).upserts, [delivered.at(-1)]);
});
