(function installAnswerNotifications(global) {
  "use strict";

  const defaults = Object.freeze({ enabled: true, reply: true, question: true, interstream: false, system: true, volume: 65 });
  const storageKey = "agentHub.notifications.v1";

  function preferences() {
    function normalize(value = {}) {
      const result = { ...defaults };
      for (const key of ["enabled", "reply", "question", "interstream", "system"]) {
        if (typeof value?.[key] === "boolean") result[key] = value[key];
      }
      if (Number.isInteger(value?.volume)) result.volume = Math.min(100, Math.max(0, value.volume));
      if (value?.sound === false) result.volume = 0;
      return result;
    }
    function read() {
      try { return normalize(JSON.parse(global.localStorage.getItem(storageKey))); }
      catch { return { ...defaults }; }
    }
    let current = read();
    return {
      get: () => current,
      update(key, value) {
        current = normalize({ ...current, [key]: value });
        try { global.localStorage.setItem(storageKey, JSON.stringify(current)); } catch {}
      },
      reload() { current = read(); },
    };
  }

  function create({ notify, finalIdentity, questionsForTask, loadPage }) {
    const seen = new Set();
    const activeQueues = new Map();
    let startedAt;

    function observeFinal(task, final, initial = false) {
      const key = finalIdentity(final);
      if (!key || seen.has(key)) return;
      seen.add(key);
      if (!initial && Date.parse(final.completedAt) >= startedAt) {
        notify(final.interstreamOnly ? "interstream" : "reply", task, key, { failed: final.status === "failed" });
      }
    }

    async function observeQueue(task, key, version) {
      let after = null;
      do {
        const page = await loadPage(task, after, startedAt);
        if (activeQueues.get(key) !== version || !page || page.reset) return;
        for (const final of page.answers ?? []) observeFinal(task, final);
        after = page.next;
      } while (after);
    }

    return function observe(snapshot) {
      if (!Array.isArray(snapshot.tasks)) return;
      const initial = startedAt === undefined;
      if (initial) startedAt = Date.parse(snapshot.generatedAt) || Date.now();
      const present = new Set();
      for (const task of snapshot.tasks) {
        const queue = task.readyAnswerQueue;
        const finals = task.readyAnswers ?? (queue?.first ? [queue.first] : []);
        for (const final of [...finals, task.latestFinal]) observeFinal(task, final, initial);
        if (loadPage && queue?.count > 1 && Date.parse(task.latestFinal?.completedAt) >= startedAt) {
          const key = JSON.stringify([task.streamId, task.provider, task.threadId]);
          present.add(key);
          if (activeQueues.get(key) !== queue.version) {
            activeQueues.set(key, queue.version);
            if (!initial) void observeQueue(task, key, queue.version).catch(() => {
              if (activeQueues.get(key) === queue.version) activeQueues.delete(key);
            });
          }
        }
        if (!snapshot.pendingApprovals?.length) continue;
        for (const question of questionsForTask(snapshot, task, task.selected)) {
          if (!question.questions?.length || !question.id || question.state === "dispatching") continue;
          const key = JSON.stringify(["question", question.id]);
          if (seen.has(key)) continue;
          seen.add(key);
          if (!initial) notify("question", task, key);
        }
      }
      for (const key of activeQueues.keys()) if (!present.has(key)) activeQueues.delete(key);
    };
  }

  global.AgentHubAnswerNotifications = { create, preferences, storageKey };
})(window);
