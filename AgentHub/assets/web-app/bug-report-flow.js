"use strict";

(() => {
  const issueList = "https://github.com/IIITYRAELIII/AgentHub/issues";
  const maxDraftUrlLength = 8_000;

  function newReportId() {
    const time = Date.now().toString(16).padStart(12, "0");
    // UUIDv7 combines the replay window's timestamp with fresh random bits.
    return time.slice(0, 8) + "-" + time.slice(8) + "-7" + crypto.randomUUID().slice(15);
  }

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

  function draftDestination(title, text) {
    const url = new URL(issueList + "/new");
    url.searchParams.set("title", title);
    if (text) url.searchParams.set("body", text);
    const copyDescription = url.href.length > maxDraftUrlLength;
    if (copyDescription) url.searchParams.delete("body");
    return { href: url.href, copyDescription };
  }

  function complete(result = {}) {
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
        ...(result.unknown === true || result.issueListUrl === issueList
          ? { link: { url: issueList, label: "Открыть GitHub Issues" } } : {}),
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

  window.AgentHubBugReportFlow = { newReportId, pending, complete, draftDestination };
})();
