import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const DEFAULT_CACHE_LIMIT = 4;

export function createSnapshotCollectionDelta({
  keyOf,
  cacheLimit = DEFAULT_CACHE_LIMIT,
  serialize = JSON.stringify,
  reuseItems = false,
}) {
  if (typeof keyOf !== "function") throw new TypeError("Snapshot collection keyOf is required");
  if (typeof serialize !== "function") throw new TypeError("Snapshot collection serializer must be a function");
  const snapshots = new Map();
  const sourceSnapshots = new Map();
  let latestSourceKeys;
  const collectedByContext = new Map();
  const limit = Math.max(2, Number(cacheLimit) || DEFAULT_CACHE_LIMIT);

  function collect(items, contextKey, timing, previousKeys) {
    if (reuseItems) {
      const current = collectReusable(items, collectedByContext.get(contextKey), timing);
      collectedByContext.delete(contextKey);
      collectedByContext.set(contextKey, current);
      while (collectedByContext.size > limit) collectedByContext.delete(collectedByContext.keys().next().value);
      return current;
    }
    const hash = createHash("sha256");
    const keyed = new Map();
    const order = [];
    const values = new Map();
    for (const item of items) {
      const key = String(keyOf(item) ?? "").trim();
      if (!key) throw new Error("Snapshot collection item has no stable key");
      if (keyed.has(key)) throw new Error(`Snapshot collection contains duplicate key: ${key}`);
      const serialized = serialize(item);
      hash.update(String(serialized.length)).update(":").update(serialized);
      // Share only identical strings across board revisions. Keep this revision's own values.
      const previous = previousKeys?.get(key);
      keyed.set(key, previous === serialized ? previous : serialized);
      values.set(key, item);
      order.push(key);
    }
    return {
      keyed,
      order,
      values,
      version: hash.digest("base64url").slice(0, 22),
    };
  }

  // The fingerprint is part of the existing snapshot history. The retained
  // value is owned by this collection, so later mutations cannot hide a delta.
  function collectReusable(items, lastCollected, timing) {
    const order = [];
    const keyed = new Map();
    const values = new Map();
    let itemSerializations = 0;
    let sameOrder = items.length === lastCollected?.order.length;
    for (const [index, item] of items.entries()) {
      const key = String(keyOf(item) ?? "").trim();
      if (!key) throw new Error("Snapshot collection item has no stable key");
      if (keyed.has(key)) throw new Error(`Snapshot collection contains duplicate key: ${key}`);
      order.push(key);
      sameOrder &&= key === lastCollected.order[index];
      const retained = lastCollected?.values.get(key);
      if (retained !== undefined && isDeepStrictEqual(retained, item)) {
        values.set(key, retained);
        keyed.set(key, lastCollected.keyed.get(key));
        continue;
      }
      itemSerializations += 1;
      keyed.set(key, createHash("sha256").update(serialize(item)).digest("base64url"));
      values.set(key, structuredClone(item));
    }
    if (timing) {
      timing.conversationItems = items.length;
      timing.conversationSerializations = itemSerializations;
    }
    if (sameOrder && !itemSerializations) return lastCollected;
    const hash = createHash("sha256");
    for (const key of order) hash.update(keyed.get(key));
    return { keyed, order, values, version: hash.digest("base64url").slice(0, 22) };
  }

  function remember(version, keyed, order) {
    snapshots.delete(version);
    snapshots.set(version, { keyed, order });
    while (snapshots.size > limit) snapshots.delete(snapshots.keys().next().value);
    return snapshots.get(version);
  }

  function rememberSource(sourceVersion, current) {
    sourceSnapshots.delete(sourceVersion);
    sourceSnapshots.set(sourceVersion, current);
    latestSourceKeys = current.keyed;
    while (sourceSnapshots.size > limit) sourceSnapshots.delete(sourceSnapshots.keys().next().value);
    return current;
  }

  return function project(items, knownVersion = "", { sourceVersion = "", contextKey = "", timing } = {}) {
    const values = Array.isArray(items) ? items : [];
    const exactSourceVersion = String(sourceVersion ?? "");
    const current = exactSourceVersion
      ? sourceSnapshots.get(exactSourceVersion)
        ?? rememberSource(exactSourceVersion, collect(values, contextKey, timing, latestSourceKeys))
      : collect(values, contextKey, timing);
    const { version } = current;
    const previous = snapshots.get(String(knownVersion ?? ""));
    remember(version, current.keyed, current.order);
    if (previous && knownVersion === version) {
      return { baseVersion: String(knownVersion), version };
    }
    if (!previous) {
      return {
        version,
        reset: current.order.map((key) => structuredClone(current.values.get(key))),
      };
    }
    const upserts = [];
    for (const key of current.order) {
      if (previous.keyed.get(key) !== current.keyed.get(key)) {
        upserts.push(structuredClone(current.values.get(key)));
      }
    }
    const removed = previous.order.filter((key) => !current.keyed.has(key));
    return {
      baseVersion: String(knownVersion),
      version,
      upserts,
      removed,
      order: current.order,
    };
  };
}
