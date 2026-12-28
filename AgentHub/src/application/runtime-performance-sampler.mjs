import { constants, PerformanceObserver } from "node:perf_hooks";
import { getHeapSpaceStatistics, getHeapStatistics } from "node:v8";
import { scheduleRuntimeWorkerMemory, RUNTIME_WORKER_MEMORY_OWNERS, RUNTIME_WORKER_MEMORY_METRICS } from "./runtime-worker-memory.mjs";
import { startHeapSample } from "./runtime-heap-sample.mjs";
import { createRuntimeCpuSample } from "./runtime-cpu-sample.mjs";

// Observe natural major collections only. The callback runs later, so keep
// the lag with the reading. No heap dump, forced collection or extra timer.
function majorGcSample(entry) {
  const lagMs = Math.max(0, performance.now() - entry.startTime - entry.duration);
  const heap = getHeapStatistics();
  const spaces = getHeapSpaceStatistics();
  const used = name => spaces.find(space => space.space_name === name)?.space_used_size;
  return {
    lagMs, durationMs: entry.duration, heapBytes: heap.used_heap_size,
    oldBytes: used("old_space"), largeObjectBytes: used("large_object_space"),
    newBytes: used("new_space"), codeBytes: used("code_space"),
    nativeContexts: heap.number_of_native_contexts, detachedContexts: heap.number_of_detached_contexts,
  };
}

export function createRuntimePerformanceSampler({ trace, readHealth, instanceId, takeHeapRequest,
  cpuSample = createRuntimeCpuSample({ trace, instanceId }),
  observePerformance = callback => new PerformanceObserver(callback),
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, intervalMs = 10_000,
  clock = Date.now, monotonicClock = () => performance.now() }) {
  let timer, previousTick, observer, lastMajorGc, heapSample;
  let majorCount = 0;
  function sample(window = {}, tickMonotonicMs) {
    try {
      const diagnostics = readHealth()?.diagnostics ?? {};
      const metrics = {};
      function visit(value, prefix, depth) {
        if (Object.keys(metrics).length >= 64 || depth > 3) return;
        if (typeof value === "number" && Number.isFinite(value)) metrics[prefix] = value;
        else if (value && typeof value === "object" && !Array.isArray(value)) {
          for (const [key, child] of Object.entries(value).slice(0, 64)) {
            if (/^[a-zA-Z][a-zA-Z0-9_-]{0,50}$/u.test(key)) visit(child, prefix ? `${prefix}.${key}` : key, depth + 1);
          }
        }
      }
      visit(diagnostics.process, "process", 1);
      const backlog = trace.backpressureStats?.();
      if (backlog) visit(backlog, "trace", 1);
      visit(diagnostics, "", 0);
      trace.recordBestEffort({ commandId: `runtime:${instanceId}`, stage: "runtime-health",
        transport: "runtime", outcome: "succeeded", metadata: { metrics, sampleIntervalMs: intervalMs, ...window,
          ...(lastMajorGc ? { lastMajorGc, majorCount } : {}) } });
      void cpuSample.start({ eventLoopDelayP95Ms: diagnostics.process?.eventLoopDelayP95Ms,
        ...window, tickMonotonicMs })?.catch?.(() => {});
      // Reuse the existing sampler/trace stage; no timer or new profiler.
      // Separate bounded frames preserve the original 64-metric frame intact.
      for (const owner of RUNTIME_WORKER_MEMORY_OWNERS) {
        const view = diagnostics.workerMemory?.[owner];
        if (!view) continue;
        const workerMetrics = {};
        for (const key of RUNTIME_WORKER_MEMORY_METRICS) {
          const value = view[key];
          if (typeof value === "number" && Number.isFinite(value)) workerMetrics[`workers.${owner}.${key}`] = value;
        }
        const workerCpu = (view.workers ?? []).filter(worker => Number.isSafeInteger(worker.cpuSampleAtMs))
          .map(({ threadId, generation, cpuSampleAtMs, cpuUserUs, cpuSystemUs }) =>
            ({ threadId, generation, cpuSampleAtMs, cpuUserUs, cpuSystemUs }));
        trace.recordBestEffort({ commandId: `runtime:${instanceId}`, stage: "runtime-health",
          transport: "runtime", outcome: "succeeded", metadata: { metrics: workerMetrics, sampleIntervalMs: intervalMs,
            ...(workerCpu.length ? { owner, workerCpu } : {}) } });
      }
    } catch { /* Diagnostics cannot fail application work. */ }
    finally { void scheduleRuntimeWorkerMemory()?.catch(() => {}); }
  }
  function takeIntervalSample() {
    const tick = { atMs: clock(), monotonicMs: monotonicClock() };
    const previous = previousTick;
    previousTick = tick;
    sample({
      windowStartedAtMs: previous.atMs,
      windowEndedAtMs: tick.atMs,
      intervalOverrunMs: Math.max(0, tick.monotonicMs - previous.monotonicMs - intervalMs),
    }, tick.monotonicMs);
  }
  return {
    start() {
      if (timer) return;
      try {
        observer = observePerformance(list => {
          try {
            const major = list.getEntries().filter(entry => entry.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR);
            if (!major.length) return;
            lastMajorGc = majorGcSample(major.at(-1));
            majorCount += major.length;
            heapSample?.afterMajorGc(lastMajorGc, majorCount);
          } catch { /* Leave the preceding sample intact. */ }
        });
        observer.observe({ entryTypes: ["gc"] });
        if (takeHeapRequest?.()) heapSample = startHeapSample({ trace, instanceId });
      } catch { /* Existing process and worker samples remain available. */ }
      previousTick = { atMs: clock(), monotonicMs: monotonicClock() };
      timer = setIntervalImpl(takeIntervalSample, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
      observer?.disconnect();
      heapSample?.stop();
      heapSample = undefined;
      observer = lastMajorGc = undefined;
      majorCount = 0;
      return cpuSample.stop();
    },
    sample,
  };
}
