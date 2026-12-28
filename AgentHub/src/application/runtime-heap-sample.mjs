import { Session } from "node:inspector/promises";

const source = new URL("../", import.meta.url).href;
const durationMs = 10 * 60_000;

// Attribute each sample once, to the nearest named Hub frame. Never send
// inspector data, URLs, external frame names or variable values to the trace.
export function summarizeHeapSample({ head }) {
  const functions = new Map();
  let sampledBytes = 0, unattributedBytes = 0;
  const pending = [{ node: head, owner: "" }];
  while (pending.length) {
    const { node, owner } = pending.pop();
    const { url, functionName } = node.callFrame;
    const name = url.startsWith(source) && /^[a-zA-Z_$#][a-zA-Z0-9_.$:#-]{0,95}$/u.test(functionName)
      ? functionName : owner;
    if (node.selfSize > 0) {
      sampledBytes += node.selfSize;
      if (name) functions.set(name, (functions.get(name) ?? 0) + node.selfSize);
      else unattributedBytes += node.selfSize;
    }
    for (const child of node.children ?? []) pending.push({ node: child, owner: name });
  }
  return {
    sampledBytes, unattributedBytes,
    functions: [...functions].sort((a, b) => b[1] - a[1]).slice(0, 20)
      .map(([name, bytes]) => ({ name, bytes })),
  };
}

// A private in-process inspector session. Sampling starts only when explicitly
// armed for a dev launch. No inspector listener, heap dump or request for GC.
export function startHeapSample({ trace, instanceId, createSession = () => new Session(),
  now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout }) {
  const started = now();
  const cpu = process.threadCpuUsage?.();
  let session, timer, stopped = false, reading = false, ready = false;
  let nextRead = started;
  function record(outcome, details = {}) {
    try {
      const consumed = cpu && process.threadCpuUsage(cpu);
      trace.recordBestEffort({ commandId: `runtime:${instanceId}`, stage: "runtime-heap-sample",
        transport: "runtime", outcome, metadata: { elapsedMs: now() - started,
          cpuUs: consumed && consumed.user + consumed.system, ...details } });
    } catch { /* Sampling must not affect the runtime. */ }
  }
  function finish(outcome) {
    if (stopped) return;
    stopped = true;
    if (timer) cancel(timer);
    try { session?.disconnect(); } catch { /* Diagnostic teardown only. */ }
    session = undefined;
    record(outcome, { finished: 1 });
  }
  try {
    session = createSession();
    session.connect();
    timer = schedule(() => finish("succeeded"), durationMs);
    timer.unref?.();
    session.post("HeapProfiler.startSampling", { samplingInterval: 128 * 1024 }).then(() => {
      if (stopped) return;
      ready = true;
      record("started");
    }).catch(() => finish("failed"));
  } catch { finish("failed"); }

  return {
    async afterMajorGc(info, majorCount) {
      if (!ready || stopped || reading || now() < nextRead) return;
      reading = true;
      nextRead = now() + 60_000;
      const before = now();
      try {
        const { profile } = await session.post("HeapProfiler.getSamplingProfile");
        if (stopped) return;
        const summary = summarizeHeapSample(profile);
        record("succeeded", { majorCount, heapBytes: info.heapBytes, lagMs: info.lagMs,
          ...summary, readMs: now() - before });
      } catch { finish("failed"); }
      finally { reading = false; }
    },
    stop: () => finish("unknown"),
  };
}
