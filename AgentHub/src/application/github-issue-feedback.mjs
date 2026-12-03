const repository = "IIITYRAELIII/AgentHub";
const issueListUrl = "https://github.com/" + repository + "/issues";
const authorizationRequired = "Войдите в GitHub в разделе Сервер → Аккаунты, чтобы отправить отчёт.";
export const unconfirmedGitHubIssueReport = () => ({
  error: "GitHub не подтвердил создание issue. Проверьте список Issues перед повторной отправкой.",
  issueListUrl,
  unknown: true,
});
const refusal = new Map([
  [400, "GitHub отклонил запрос на публикацию (400)."],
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

async function verifyIssueAccess(request, accountId, usesOAuthScopes) {
  const [owner, name] = repository.split("/");
  const response = await request("/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: "query($owner: String!, $name: String!) { viewer { databaseId } repository(owner: $owner, name: $name) { hasIssuesEnabled viewerCanCreateIssues } }",
      variables: { owner, name },
    }),
  });
  const { data, errors } = await response.json();
  if (!errors?.length && data?.viewer?.databaseId === accountId && data.repository?.hasIssuesEnabled === false) {
    throw Object.assign(new Error(refusal.get(410)), { status: 410 });
  }
  if (errors?.length || data?.viewer?.databaseId !== accountId || data.repository?.viewerCanCreateIssues !== true
    || data.repository?.hasIssuesEnabled !== true) {
    throw Object.assign(new Error(refusal.get(403)), { status: 403 });
  }
  const scopes = response.headers.get("X-OAuth-Scopes") ?? "";
  if ((usesOAuthScopes || scopes) && !scopes.split(/[,\s]+/u).some(scope => scope === "repo" || scope === "public_repo")) {
    throw Object.assign(new Error(refusal.get(403)), { status: 403 });
  }
}

export async function submitGitHubIssueFeedback(githubAccount, params = {}, { publishAttachments = null } = {}) {
  const accountId = params.accountId;
  if (!githubAccount || !Number.isSafeInteger(accountId) || accountId <= 0) {
    return { error: authorizationRequired };
  }
  if (params.confirmed !== true || !githubIssueReportId(params.reportId)) {
    return { error: "Подтвердите публикацию отчёта в GitHub." };
  }
  const files = params.attachments ?? [];
  if (!Array.isArray(files)) return { error: "Некорректный список вложений отчёта." };
  if (files.length && !publishAttachments) return { error: "Хранилище вложений отчёта недоступно." };
  const title = typeof params.title === "string" ? params.title.trim() : "";
  const body = typeof params.text === "string" ? params.text.trim() : "";
  if (!title || title.length > 200 || /[\r\n]/u.test(title) || body.length > 20_000) {
    return { error: "Укажите заголовок в одну строку до 200 символов. Описание — до 20 000 символов." };
  }
  let published;
  try {
    const response = await githubAccount.request("/repos/" + repository + "/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, body }),
    }, {
      expectedAccountId: accountId,
      ...(files.length ? { verifyAccess: (request, usesOAuthScopes) => verifyIssueAccess(request, accountId, usesOAuthScopes),
        prepareOptions: async (options) => {
        try {
          published = await publishAttachments(files);
          const links = published.links.map(({ name, url }) => {
            const label = name.replace(/[\\[\]]/gu, "\\$&");
            return "- [" + label + "](" + url + ")";
          });
          const section = "Вложения (доступны 7 суток)\n\n" + links.join("\n");
          return { ...options, body: JSON.stringify({ title, body: body ? body + "\n\n" + section : section }) };
        } catch (error) {
          throw Object.assign(new Error("Не удалось разместить вложения. " + error.message),
            { code: "FEEDBACK_ATTACHMENT_FAILED" });
        }
      } } : {}),
    });
    if (response.status !== 201) return unconfirmedGitHubIssueReport();
    const issue = await response.json();
    if (!Number.isSafeInteger(issue?.number) || issue.number <= 0
      || issue.html_url !== issueListUrl + "/" + issue.number) return unconfirmedGitHubIssueReport();
    return { issueUrl: issue.html_url, issueNumber: issue.number };
  } catch (error) {
    if (error.code === "FEEDBACK_ATTACHMENT_FAILED" || error.code === "GITHUB_ACCOUNT_NOT_READY"
      || error.code === "GITHUB_ISSUE_PREFLIGHT_FAILED" || error.status === 401 || refusal.has(error.status)) {
      await published?.discard();
    }
    if (error.code === "FEEDBACK_ATTACHMENT_FAILED") return { error: error.message };
    if (error.status === 401) return { error: authorizationRequired };
    if (error.code === "GITHUB_ACCOUNT_NOT_READY") {
      return { error: error.message + " " + authorizationRequired };
    }
    if (refusal.has(error.status)) return { error: refusal.get(error.status) };
    if (error.code === "GITHUB_ISSUE_PREFLIGHT_FAILED") {
      return { error: "Не удалось проверить доступ к GitHub. " + error.message };
    }
    return unconfirmedGitHubIssueReport();
  }
}
