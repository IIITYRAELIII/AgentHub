(function installAnswerNotifications(global) {
  "use strict";

  const defaults = Object.freeze({ enabled: true, reply: true, question: true, interstream: false, volume: 65, bank: "ocean" });
  const banks = ["ocean", "contour", "ion", "prism", "orbit"];
  const storageKey = "agentHub.notifications.v1";

  function preferences() {
    function normalize(value = {}) {
      const result = { ...defaults };
      for (const key of ["enabled", "reply", "question", "interstream"]) {
        if (typeof value?.[key] === "boolean") result[key] = value[key];
      }
      if (Number.isInteger(value?.volume)) result.volume = Math.min(100, Math.max(0, value.volume));
      if (banks.includes(value?.bank)) result.bank = value.bank;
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

  function create({ notify, finalIdentity, questionsForTask }) {
    const seen = new Set();
    let startedAt;
    return function observe(snapshot) {
      if (!Array.isArray(snapshot.tasks)) return;
      const initial = startedAt === undefined;
      if (initial) startedAt = Date.parse(snapshot.generatedAt) || Date.now();
      for (const task of snapshot.tasks) {
        const finals = task.readyAnswers ?? [];
        for (const final of [...finals, task.latestFinal]) {
          const key = finalIdentity(final);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          if (!initial && Date.parse(final.completedAt) >= startedAt) {
            notify(final.interstreamOnly ? "interstream" : "reply", task, key);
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
    };
  }

  global.AgentHubAnswerNotifications = { create, preferences, storageKey };
})(window);
