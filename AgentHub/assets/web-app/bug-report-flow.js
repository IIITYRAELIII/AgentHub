"use strict";

(() => {
  function pending() {
    return {
      sending: true,
      formHidden: false,
      expanded: true,
      status: "Публикуем отчёт в GitHub…",
      statusState: "pending",
      focus: false,
    };
  }

  function complete(result = {}) {
    const issueList = "https://github.com/IIITYRAELIII/AgentHub/issues";
    const issueUrl = Number.isSafeInteger(result.issueNumber) && result.issueNumber > 0
      && result.issueUrl === issueList + "/" + result.issueNumber ? result.issueUrl : "";
    if (!issueUrl) {
      return {
        sending: false,
        formHidden: false,
        expanded: true,
        status: String(result.error || "GitHub не подтвердил создание issue."),
        statusState: "error",
        focus: true,
        ...(result.issueListUrl === issueList ? { link: { url: issueList, label: "Открыть GitHub Issues" } } : {}),
      };
    }
    return {
      sending: false,
      formHidden: true,
      expanded: false,
      status: "Отчёт опубликован.",
      statusState: "success",
      published: true,
      link: { url: issueUrl, label: "Открыть issue #" + result.issueNumber },
      focus: false,
    };
  }

  window.AgentHubBugReportFlow = { pending, complete };
})();
