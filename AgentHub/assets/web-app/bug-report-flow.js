"use strict";

(() => {
  const issueList = "https://github.com/IIITYRAELIII/AgentHub/issues";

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
      statusKey: "feedback.pending",
      statusState: "pending",
      focus: false,
    };
  }

  function complete(result = {}) {
    const issueUrl = Number.isSafeInteger(result.issueNumber) && result.issueNumber > 0
      && result.issueUrl === issueList + "/" + result.issueNumber ? result.issueUrl : "";
    if (!issueUrl) {
      return {
        sending: false,
        formHidden: false,
        expanded: true,
        ...(result.error ? { status: String(result.error) } : { statusKey: "feedback.unconfirmed" }),
        statusState: "error",
        focus: true,
        ...(result.unknown === true || result.issueListUrl === issueList
          ? { link: { url: issueList, labelKey: "feedback.openIssues" } } : {}),
      };
    }
    return {
      sending: false,
      formHidden: true,
      expanded: false,
      statusKey: "feedback.published",
      statusState: "success",
      published: true,
      link: { url: issueUrl, labelKey: "feedback.openIssue", parameters: { number: String(result.issueNumber) } },
      focus: false,
    };
  }

  window.AgentHubBugReportFlow = { newReportId, pending, complete };
})();
