(function installAnswerNotifications(global) {
  "use strict";

  function create({ notify, finalIdentity }) {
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
          if (!initial && Date.parse(final.completedAt) >= startedAt) notify(task, final);
        }
      }
    };
  }

  global.AgentHubAnswerNotifications = { create };
})(window);
