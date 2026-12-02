const repository = "IIITYRAELIII/AgentHub";
const issueListUrl = "https://github.com/" + repository + "/issues";
const authorizationRequired = "Войдите в GitHub в разделе Сервер → Аккаунты, чтобы отправить отчёт.";
export const unconfirmedGitHubIssueReport = () => ({
  error: "GitHub не подтвердил создание issue. Проверьте список Issues перед повторной отправкой.",
  issueListUrl,
  unknown: true,
});
const refusal = new Map([
  [403, "GitHub отклонил публикацию (403). Проверьте доступ аккаунта и разрешения токена."],
  [404, "GitHub не предоставил доступ к репозиторию Agent Hub (404)."],
  [410, "GitHub Issues отключены для репозитория Agent Hub (410)."],
  [422, "GitHub отклонил данные issue (422). Проверьте заголовок и описание."],
  [429, "GitHub ограничил частоту публикаций (429). Повторите отправку позже."],
]);

const replayWindowMs = 24 * 60 * 60 * 1_000;
const clockSkewMs = 5 * 60 * 1_000;
export const githubIssueReportRetentionMs = replayWindowMs + clockSkewMs;

export function githubIssueReportId(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
    ? value.toLowerCase() : "";
}

function reportTimestamp(reportId) {
  const id = githubIssueReportId(reportId);
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

export function githubIssueReportInWindow(reportId, now = Date.now()) {
  const createdAt = reportTimestamp(reportId);
  return createdAt >= now - replayWindowMs && createdAt <= now + clockSkewMs;
}

export function githubIssueReportExpired(reportId, now) {
  return reportTimestamp(reportId) < now - replayWindowMs;
}

export function expiredGitHubIssueReport() {
  return { ...unconfirmedGitHubIssueReport(), error: "Истёк срок повтора отчёта. Проверьте список GitHub Issues." };
}

export async function submitGitHubIssueFeedback(githubAccount, params = {}) {
  const accountId = params.accountId;
  if (!githubAccount || !Number.isSafeInteger(accountId) || accountId <= 0) {
    return { error: authorizationRequired };
  }
  if (params.confirmed !== true || !githubIssueReportId(params.reportId)) {
    return { error: "Подтвердите публикацию отчёта в GitHub." };
  }
  if (params.attachments?.length) {
    return { error: "Приложите скриншоты в GitHub после создания issue. Отправьте заголовок и описание из Agent Hub." };
  }
  const title = typeof params.title === "string" ? params.title.trim() : "";
  const body = typeof params.text === "string" ? params.text.trim() : "";
  if (!title || title.length > 200 || /[\r\n]/u.test(title) || body.length > 20_000) {
    return { error: "Укажите заголовок в одну строку до 200 символов. Описание — до 20 000 символов." };
  }
  try {
    const response = await githubAccount.request("/repos/" + repository + "/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, body }),
    }, { expectedAccountId: accountId });
    if (response.status !== 201) return unconfirmedGitHubIssueReport();
    const issue = await response.json();
    if (!Number.isSafeInteger(issue?.number) || issue.number <= 0
      || issue.html_url !== issueListUrl + "/" + issue.number) return unconfirmedGitHubIssueReport();
    return { issueUrl: issue.html_url, issueNumber: issue.number };
  } catch (error) {
    if (error.status === 401) return { error: authorizationRequired };
    if (error.code === "GITHUB_ACCOUNT_NOT_READY") {
      return { error: error.message + " " + authorizationRequired };
    }
    if (error.status >= 400 && error.status < 500) {
      return { error: refusal.get(error.status) ?? error.message };
    }
    return unconfirmedGitHubIssueReport();
  }
}
