import { createHash } from "node:crypto";
import { durationStartForRecord } from "../domain/turn-duration-recovery.mjs";
import path from "node:path";
import { interfaceLocalization } from "../../assets/web-app/interface-language/index.mjs";

import { isCodexAutoCompactionTurnId } from "../domain/codex-internal-turn.mjs";
import { isInheritedSubagentTurn } from "../domain/subagent-turn-identity.mjs";
import { formatQuotaUnits, PROVISIONAL_QU_PER_API_CREDIT,
  QUOTA_CALIBRATION_VERSION, turnQuotaBreakdown } from "../domain/quota-units.mjs";
import { taskDisplayTitle } from "../domain/task-display-title.mjs";
import {
  normalizeInterstreamClientUserMessageId,
  normalizeInterstreamOrigin,
  sameInterstreamOrigin,
} from "../domain/interstream-message.mjs";
import { displayUserPrompt } from "./task-history.mjs";
import {
  addCreditBreakdown,
  emptyCreditBreakdown,
  fastModeCreditMultiplier,
  formatCredits,
  formatTaskCreditBreakdown,
  isGpt62UsageModel,
  measuredGpt62TokenUsage,
  normalizeJournalTokenUsage,
  normalizeServiceTier,
  normalizeTokenUsage,
  turnCreditBreakdown,
} from "../domain/token-usage.mjs";
import {
  normalizeUsageSyncEvent,
  usageSyncEventIdentity,
  usageSyncEventFromLedgerRecord,
} from "../domain/work-log-usage-sync.mjs";
import { mergeUsageLimitSamples, normalizeAuthObservation } from "../domain/usage-facts.mjs";

const WORK_LOG_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACCOUNT_ATTRIBUTIONS = new Set(["exact", "inferred", "unknown"]);
const UNKNOWN_ACCOUNT_UI_KEY = "__unknown_account__";

/* Stable shipped identity of the account-usage projection algorithm. Bump this
   only when the same durable facts must be materialized again after upgrade. */
export const WORK_LOG_ACCOUNT_USAGE_PROJECTION_VERSION = "2026.9.29.1";

export function normalizeWorkLogId(value) {
  const id = String(value ?? "").trim().toLowerCase();
  if (!WORK_LOG_ID_PATTERN.test(id)) {
    throw new Error("work-log id must be a UUID");
  }
  return id;
}

export function workLogTurnKey({ provider = "codex", threadId, turnId }) {
  const normalizedProvider = String(provider ?? "").trim().toLowerCase();
  const normalizedThreadId = String(threadId ?? "").trim();
  const normalizedTurnId = String(turnId ?? "").trim();
  if (!normalizedProvider || !normalizedThreadId || !normalizedTurnId) {
    throw new Error("work-log usage requires provider, threadId and turnId");
  }
  return `${normalizedProvider}\0${normalizedThreadId}\0${normalizedTurnId}`;
}

export function normalizeProjectRoot(value, fallback = "") {
  const candidate = String(value ?? fallback).trim();
  return candidate ? path.resolve(candidate) : "";
}

export function sameProjectRoot(left, right) {
  const normalizedLeft = normalizeProjectRoot(left);
  const normalizedRight = normalizeProjectRoot(right);
  if (!normalizedLeft || !normalizedRight) return normalizedLeft === normalizedRight;
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

export function normalizeEstimatedCredits(value) {
  const credits = Number(value ?? 0);
  return Number.isFinite(credits) && credits > 0 ? credits : 0;
}

function normalizeImageGenerationCount(value, { estimatedCredits = 0, estimateKind = "" } = {}) {
  const explicit = Math.max(0, Math.floor(Number(value) || 0));
  if (explicit) return explicit;
  // Legacy ledgers stored 90 credits per image instead of a separate count.
  if (String(estimateKind ?? "").trim() !== "imagegen-default") return 0;
  return Math.max(0, Math.round(normalizeEstimatedCredits(estimatedCredits) / 90));
}

function mergeLedgerAccounting(existing, incoming) {
  if (incoming.usageReported || !existing.usageReported) {
    existing.usage = incoming.usage;
    existing.usageReported = incoming.usageReported;
  }
  if (incoming.estimatedCredits > 0) {
    existing.estimatedCredits = incoming.estimatedCredits;
    existing.estimateKind = incoming.estimateKind;
  }
  if (incoming.imageGenerationCount > 0) existing.imageGenerationCount = incoming.imageGenerationCount;
  return existing;
}

export function journalAccountingCoversTerminal(record, completion) {
  const merged = mergeLedgerAccounting({ ...record }, normalizedLedgerAccounting(completion));
  return record.usageReported === merged.usageReported
    && JSON.stringify(normalizeTokenUsage(record.usage)) === JSON.stringify(normalizeTokenUsage(merged.usage))
    && (Number(record.estimatedCredits) || 0) === (Number(merged.estimatedCredits) || 0)
    && (record.estimateKind ?? "") === (merged.estimateKind ?? "")
    && (Number(record.imageGenerationCount) || 0) === (Number(merged.imageGenerationCount) || 0);
}

function effectiveEstimatedCredits(record) {
  return String(record?.estimateKind ?? "").trim() === "imagegen-default"
    ? 0
    : normalizeEstimatedCredits(record?.estimatedCredits);
}

function normalizedSkillsUsed(value) {
  return [...new Set(
    (Array.isArray(value) ? value : [])
      .map((name) => String(name ?? "").trim())
      .filter(Boolean),
  )];
}

function normalizedMcpCalls(value) {
  const calls = new Map();
  for (const call of Array.isArray(value) ? value : []) {
    const id = String(call?.id ?? "").trim();
    if (!id) continue;
    calls.set(id, {
      id,
      server: String(call?.server ?? "").trim(),
      tool: String(call?.tool ?? "").trim(),
      status: String(call?.status ?? "completed").trim() || "completed",
    });
  }
  return [...calls.values()];
}

export function normalizeAccountAttribution(value, { hasAccountKey = false } = {}) {
  const candidate = String(value ?? "").trim().toLowerCase();
  if (ACCOUNT_ATTRIBUTIONS.has(candidate)) return candidate;
  return hasAccountKey ? "exact" : "inferred";
}

function accountKeyFromDimension(account) {
  const key = String(account?.key ?? account?.accountKey ?? "").trim();
  if (key) return key;
  const type = String(account?.type ?? "").trim();
  const email = String(account?.email ?? "").trim().toLowerCase();
  if (type === "chatgpt" && email) {
    return `chatgpt:${createHash("sha256").update(email).digest("hex")}`;
  }
  if (type === "apiKey") return "api-key";
  if (type === "amazonBedrock") return "amazon-bedrock";
  return "";
}

export function normalizedAccountFields(value = {}) {
  const rawAccount = value?.account && typeof value.account === "object" ? value.account : null;
  const account = rawAccount?.account && typeof rawAccount.account === "object"
    ? rawAccount.account
    : rawAccount;
  const accountKey = String(value?.accountKey ?? accountKeyFromDimension(account) ?? "").trim();
  const accountLabel = String(
    value?.accountLabel
      ?? account?.label
      ?? account?.email
      ?? "",
  ).trim();
  const accountType = String(value?.accountType ?? account?.type ?? "").trim();
  const accountPlan = String(
    value?.accountPlan
      ?? value?.accountPlanType
      ?? account?.planType
      ?? account?.plan
      ?? "",
  ).trim();
  return {
    accountKey,
    accountLabel,
    accountType,
    accountPlan,
    accountAttribution: normalizeAccountAttribution(
      value?.accountAttribution,
      { hasAccountKey: Boolean(accountKey) },
    ),
  };
}

function isLegacyEmptyAutoCompactRecord(record, { provider, turnId, status, usageReported }) {
  if (provider !== "codex"
    || !isCodexAutoCompactionTurnId(turnId)
    || status !== "aborted"
    || usageReported
    || normalizeEstimatedCredits(record?.estimatedCredits) > 0) {
    return false;
  }
  const usage = normalizeTokenUsage(record?.usage);
  return !Object.values(usage).some((value) => value > 0)
    && !String(record?.prompt ?? "").trim()
    && !String(record?.body ?? record?.text ?? "").trim()
    && !(Array.isArray(record?.changedFiles) && record.changedFiles.length)
    && !(Array.isArray(record?.skillsUsed) && record.skillsUsed.length)
    && !(Array.isArray(record?.mcpCalls) && record.mcpCalls.length);
}

function recordCreditBreakdown(record) {
  return turnCreditBreakdown(
    record?.usageReported === false ? null : record?.usage,
    {
      // Ledgers written before v6 have no model. Price them temporarily as Sol
      // so the journal remains usable while the startup backfill reads the exact
      // model and Fast tier from each rollout.
      model: record?.model || "gpt-5.6-sol",
      serviceTier: record?.serviceTier,
      estimatedCredits: effectiveEstimatedCredits(record),
      completedAt: record?.completedAt,
    },
  );
}

function recordQuotaBreakdown(record) {
  const quota = turnQuotaBreakdown(record?.usageReported === false ? null : record?.usage, {
    model: record?.model,
    serviceTier: record?.serviceTier,
    estimatedCredits: effectiveEstimatedCredits(record),
    completedAt: record?.completedAt,
  });
  return record?.usageReported === false ? { ...quota, uncalibrated: true } : quota;
}

function sumRecordQuota(records) {
  return records.reduce((sum, record) => {
    const quota = recordQuotaBreakdown(record);
    for (const field of ["input", "cache", "cacheWrite", "output", "total", "apiEstimateCredits"]) {
      sum[field] += quota[field];
    }
    sum.uncalibratedCount += Number(quota.uncalibrated);
    return sum;
  }, { input: 0, cache: 0, cacheWrite: 0, output: 0, total: 0,
    apiEstimateCredits: 0, uncalibratedCount: 0 });
}

function recordCredits(record) {
  return recordCreditBreakdown(record).total;
}

function recordCreditsKnown(record, breakdown = recordCreditBreakdown(record)) {
  const total = breakdown.total;
  return !(
    (record?.usageReported === false && total <= 0)
    || (!breakdown.priced && total <= 0)
  );
}

export function normalizedLedger(value = {}, { defaultProjectRoot = "" } = {}) {
  const sourceVersion = Number(value?.version ?? 0);
  const legacyLedger = sourceVersion < 5;
  const turns = {};
  const invalidRecords = [];
  for (const [key, record] of Object.entries(value?.turns ?? {})) {
    if (record?.[publishedLeaf]) {
      turns[key] = record;
      continue;
    }
    try {
      const keyParts = key.split("\0");
      const provider = keyParts.length >= 3
        ? keyParts[0]
        : String(record?.provider ?? "codex").trim().toLowerCase();
      const threadId = keyParts.length >= 3 ? keyParts[1] : String(record?.threadId ?? "").trim();
      const turnId = keyParts.length >= 3 ? keyParts[2] : String(record?.turnId ?? key).trim();
      if (!provider || !turnId) continue;
      const taskThreadId = String(record?.taskThreadId ?? threadId).trim() || threadId;
      if (isInheritedSubagentTurn({
        aggregateOnly: record?.aggregateOnly,
        threadId,
        turnId,
      })) {
        throw new Error("inherited parent turn was copied into a subagent rollout");
      }
      const prompt = displayUserPrompt(record?.prompt);
      const status = String(record?.status ?? "completed").trim() || "completed";
      const usageReported = record?.usageReported !== false;
      // Early rollout backfills treated Codex's internal auto-compaction
      // response item as an aborted subagent turn. It has no prompt, answer,
      // usage or work and should not surface as a journal event.
      if (isLegacyEmptyAutoCompactRecord(record, {
        provider,
        turnId,
        status,
        usageReported,
      })) continue;
      let workLogId = null;
      if (record?.workLogId) workLogId = normalizeWorkLogId(record.workLogId);
      const serviceUsageKind = ["context-probe", "context-compaction"].includes(record?.serviceUsageKind)
        ? record.serviceUsageKind : "";
      const account = normalizedAccountFields(serviceUsageKind ? {
        accountKey: "", accountLabel: "", accountType: "", accountPlan: "",
        accountAttribution: "unknown",
      } : record);
      const estimatedCredits = normalizeEstimatedCredits(
        record?.estimatedCredits
          ?? (sourceVersion < 6 && record?.estimatedUnits != null
            ? Number(record.estimatedUnits) / 8_000
            : 0),
      );
      const estimateKind = String(record?.estimateKind ?? "").trim();
      turns[key] = {
        workLogId,
        projectRoot: normalizeProjectRoot(record?.projectRoot, defaultProjectRoot),
        usage: normalizeJournalTokenUsage(record?.usage, record?.model),
        usageReported,
        estimatedCredits,
        estimateKind,
        imageGenerationCount: normalizeImageGenerationCount(record?.imageGenerationCount, {
          estimatedCredits,
          estimateKind,
        }),
        model: String(record?.model ?? "").trim().toLowerCase(),
        serviceTier: normalizeServiceTier(record?.serviceTier ?? record?.service_tier),
        pricingMetadataResolved: sourceVersion >= 7
          && record?.pricingMetadataResolved === true,
        provider,
        threadId,
        taskThreadId,
        parentThreadId: String(record?.parentThreadId ?? "").trim(),
        parentTurnId: String(record?.parentTurnId ?? "").trim(),
        aggregateOnly: record?.aggregateOnly === true,
        serviceUsageKind,
        provisional: record?.provisional === true || (
          legacyLedger
          && String(record?.status ?? "") === "aborted"
          && String(record?.title ?? "") === "Ход остановлен пользователем"
          && String(record?.body ?? record?.text ?? "") === "Ход остановлен пользователем."
        ),
        turnId,
        runId: String(record?.runId ?? "").trim() || null,
        taskTitle: String(record?.taskTitle ?? "").trim(),
        title: String(record?.title ?? "").trim(),
        body: String(record?.body ?? record?.text ?? "").trim(),
        prompt,
        changedFiles: Array.isArray(record?.changedFiles)
          ? record.changedFiles.map((file) => String(file).trim()).filter(Boolean)
          : [],
        diff: String(record?.diff ?? ""),
        skillsUsed: normalizedSkillsUsed(record?.skillsUsed),
        mcpCalls: normalizedMcpCalls(record?.mcpCalls),
        toolMetricsKnown: sourceVersion >= 8 && record?.toolMetricsKnown === true,
        limitSamples: mergeUsageLimitSamples(record?.limitSamples),
        startedAt: String(record?.startedAt ?? ""),
        ...(record?.durationRecovery ? { durationRecovery: structuredClone(record.durationRecovery) } : {}),
        ...(record?.completionRecovery ? { completionRecovery: structuredClone(record.completionRecovery) } : {}),
        completedAt: String(record?.completedAt ?? ""),
        observedAt: String(record?.observedAt ?? ""),
        status,
        ...account,
      };
    } catch (error) {
      invalidRecords.push({
        key,
        record,
        error: String(error?.message ?? error),
      });
    }
  }
  return { ledger: { version: 9, turns }, invalidRecords };
}

export function normalizePersistedWorkLog(value = {}, { defaultProjectRoot = "" } = {}) {
  const normalized = normalizedLedger(value, { defaultProjectRoot });
  const migrated = Number(value?.version ?? 0) !== normalized.ledger.version
    || Object.entries(value?.turns ?? {}).some(
      ([key, record]) => (
        String(record?.prompt ?? "").trim() !== String(normalized.ledger.turns[key]?.prompt ?? "")
        || normalizeProjectRoot(record?.projectRoot) !== normalized.ledger.turns[key]?.projectRoot
        || normalizeEstimatedCredits(
          record?.estimatedCredits
            ?? (Number(value?.version ?? 0) < 6
              ? Number(record?.estimatedUnits ?? 0) / 8_000
              : 0),
        ) !== normalized.ledger.turns[key]?.estimatedCredits
        || String(record?.estimateKind ?? "").trim()
          !== normalized.ledger.turns[key]?.estimateKind
        || String(record?.model ?? "").trim().toLowerCase()
          !== normalized.ledger.turns[key]?.model
        || normalizeServiceTier(record?.serviceTier ?? record?.service_tier)
          !== normalized.ledger.turns[key]?.serviceTier
        || String(record?.accountKey ?? "").trim()
          !== normalized.ledger.turns[key]?.accountKey
        || normalizeAccountAttribution(record?.accountAttribution, {
          hasAccountKey: Boolean(String(record?.accountKey ?? "").trim()),
        }) !== normalized.ledger.turns[key]?.accountAttribution
      ),
    );
  return { ...normalized, migrated };
}

export function formatWorkLogUsage(breakdown) {
  const telegramText = formatTaskCreditBreakdown(breakdown)
    .replace(/^📊\s*/, "")
    .replace(/^За (?:задачу|поток):\s*/u, "Итого ");
  return telegramText
    .split("\n")
    .flatMap((line) => line.split(/\s+\|\s+/))
    // Estimated credits already contribute to the total; they are not a
    // separate usage category alongside input, cache, output and reasoning.
    .filter((line) => !/^ImageGen:/u.test(line))
    .join("<br>");
}

function formatTaskShare(breakdown, dayCredits) {
  const taskCredits = Number(breakdown?.total) || 0;
  const percent = dayCredits > 0 ? Math.round(taskCredits / dayCredits * 100) : 0;
  return formatWorkLogUsage(breakdown).replace(
    /^(Итого [^<\r\n]+?(?:Gcr|Mcr|kcr|cr))/u,
    `$1 (${percent}%)`,
  );
}

function alignUsagePercent(text) {
  return String(text).replace(
    /\s+(\([^()]+%\))$/u,
    " <span data-usage-percent>$1</span>",
  );
}

/* Показанный текст округлён до одного знака и сжат до kcr/Mcr, поэтому клиент не
   может восстановить из него точное число при переходе в $, ₽ или ПТЭ. Точное
   значение едет рядом в data-usage-credits. */
function highlightUsageUnits(text, credits = Number.NaN, quotaUnits = Number.NaN, incomplete = false) {
  const exact = Number(credits);
  const usageCredits = Number.isFinite(exact) && exact >= 0
    ? ` data-usage-credits="${escapeHtmlAttribute(String(exact))}"`
    : "";
  const quota = Number(quotaUnits);
  const usageQuota = Number.isFinite(quota) && quota >= 0
    ? ` data-usage-qu="${escapeHtmlAttribute(String(quota))}"` : "";
  return String(text).replace(
    /(\d+(?:[  ]\d{3})*(?:,\d+)? (Gcr|Mcr|kcr|cr))/gu,
    (match, _value, unit) => {
      const level = unit === "cr" ? "kilo" : unit === "kcr" ? "mega" : "high";
      return `<span data-${level}-usage${usageCredits}${usageQuota}${incomplete ? ' data-usage-qu-incomplete="1"' : ""}>${match}</span>`;
    },
  );
}

const BREAKDOWN_FIELD_BY_LABEL = new Map([
  ["Вход", "input"],
  ["Кэш", "cache"],
  ["Запись кэша", "cacheWrite"],
  ["Выход", "output"],
  ["Думы", "reasoning"],
]);

function breakdownPartCredits(part, breakdown) {
  const label = String(part).match(/^\s*([^:<]+):/u)?.[1]?.trim();
  const field = label ? BREAKDOWN_FIELD_BY_LABEL.get(label) : null;
  return field ? Number(breakdown?.[field] ?? 0) : Number.NaN;
}

function markUsageLabel(text) {
  return String(text).replace(
    /^Итого\s+/u,
    "<span data-usage-label>Итого</span> ",
  );
}

function formatTaskUsageDetails(creditBreakdown, dayCredits, quota) {
  const [total, ...breakdown] = formatTaskShare(creditBreakdown, dayCredits).split("<br>");
  const totalHtml = highlightUsageUnits(
    alignUsagePercent(markUsageLabel(total)),
    creditBreakdown.total,
    quota.total,
    quota.uncalibratedCount > 0,
  );
  return "<details data-task-usage-details>"
    + `<summary data-task-usage>${totalHtml}</summary>`
    + `<span data-task-usage-breakdown>${breakdown
      .map((part) => `<span data-task-usage-part>${
        highlightUsageUnits(alignUsagePercent(part), breakdownPartCredits(part, creditBreakdown), breakdownPartCredits(part, quota), quota.uncalibratedCount > 0)
      }</span>`)
      .join("")}</span></details>\n`;
}

function formatStreamUsage(creditBreakdown, dayCredits, elapsedSeconds, dayElapsedSeconds, quota) {
  const [total] = formatTaskShare(creditBreakdown, dayCredits).split("<br>");
  /* Расход и время стоят в одной строке справа от названия Stream: раньше итог
     занимал отдельную строку под ним, а времени в строке не было вовсе. */
  /* Время прижато влево, расход — вправо: слева читают «сколько это заняло»,
     справа «сколько это стоило». */
  return `<span data-work-log-stream-usage>${
    formatDurationShare(elapsedSeconds, dayElapsedSeconds)
  }<span data-work-log-stream-credits>${highlightUsageUnits(
    alignUsagePercent(total.replace(/^Итого\s+/u, "")),
    creditBreakdown.total,
    quota.total,
    quota.uncalibratedCount > 0,
  )}</span></span>`;
}

function formatWorkspaceUsage(creditBreakdown, dayCredits, quota) {
  const [total] = formatTaskShare(creditBreakdown, dayCredits).split("<br>");
  return highlightUsageUnits(
    alignUsagePercent(total.replace(/^Итого\s+/u, "")),
    creditBreakdown.total,
    quota.total,
    quota.uncalibratedCount > 0,
  );
}

function formatCollapsedWorkspaceUsage(
  creditBreakdown,
  dayCredits,
  elapsedSeconds,
  dayElapsedSeconds,
  quota,
) {
  const [total, ...breakdown] = formatTaskShare(creditBreakdown, dayCredits).split("<br>");
  const totalHtml = highlightUsageUnits(
    alignUsagePercent(total.replace(/^Итого\s+/u, "")),
    creditBreakdown.total,
    quota.total,
    quota.uncalibratedCount > 0,
  );
  return "<details data-task-usage-details data-work-log-workspace-usage-details "
    + "data-work-log-collapsed-workspace-usage-details>"
    + `<summary data-task-usage>${formatDurationShare(elapsedSeconds, dayElapsedSeconds)}${
      totalHtml
    }</summary>`
    + `<span data-task-usage-breakdown>${breakdown
      .map((part) => `<span data-task-usage-part>${
        highlightUsageUnits(alignUsagePercent(part), breakdownPartCredits(part, creditBreakdown), breakdownPartCredits(part, quota), quota.uncalibratedCount > 0)
      }</span>`)
      .join("")}</span></details>`;
}

function formatDayUsageBreakdown(creditBreakdown, quota) {
  const [, ...breakdown] = formatWorkLogUsage(creditBreakdown).split("<br>");
  return `<span data-day-usage-breakdown>${breakdown
    .map((part) => `<span data-day-usage-part>${
      highlightUsageUnits(alignUsagePercent(part), breakdownPartCredits(part, creditBreakdown), breakdownPartCredits(part, quota), quota.uncalibratedCount > 0)
    }</span>`)
    .join("")}</span>`;
}

function accountCatalogByKey(accounts = []) {
  const catalog = new Map();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const key = String(account?.key ?? account?.accountKey ?? "").trim();
    if (!key) continue;
    catalog.set(key, {
      key,
      label: String(account?.label ?? account?.accountLabel ?? "").trim(),
      type: String(account?.type ?? account?.accountType ?? "").trim(),
      planType: String(account?.planType ?? account?.accountPlan ?? "").trim(),
    });
  }
  return catalog;
}

function shortAccountKey(value) {
  const key = String(value ?? "").trim();
  if (!key) return "unknown";
  const [prefix, suffix = ""] = key.split(":", 2);
  return suffix ? `${prefix}:${suffix.slice(0, 8)}` : key.slice(0, 12);
}

function accountDisplayName(accountKey, catalog) {
  if (!accountKey) return "Неизвестный аккаунт";
  const account = catalog.get(accountKey);
  const label = String(account?.label ?? "").trim();
  return label || shortAccountKey(accountKey);
}

function shortDeviceKey(value) {
  const key = String(value ?? "").trim();
  if (!key) return "unknown";
  return key.length <= 12 ? key : key.slice(0, 8);
}

function accountDeviceDisplayName(deviceId, source, label = "") {
  const id = String(deviceId ?? "").trim();
  const displayLabel = String(label ?? "").trim();
  if (displayLabel) return displayLabel;
  if (source === "local") return id && id !== "local" ? `Это устройство · ${shortDeviceKey(id)}` : "Это устройство";
  if (id === "__sync_unlabeled__") return "Другое устройство";
  if (id.startsWith("sync-label:")) return "Другое устройство";
  if (!id || id === "unknown") return "Неизвестное устройство";
  return id.length <= 16 ? id : `device ${shortDeviceKey(id)}`;
}

function deviceLabelQuality(label, deviceId = "") {
  const value = String(label ?? "").trim();
  if (!value) return 0;
  const normalizedLabel = value.toLowerCase();
  const normalizedDeviceId = String(deviceId ?? "").trim().toLowerCase();
  if (normalizedDeviceId && normalizedLabel === normalizedDeviceId) return 1;
  if (/^device\s+[a-f0-9-]{4,}$/iu.test(value)) return 1;
  if (/^(?:desktop|laptop|pc|macbook|notebook)-[a-z0-9-]+$/iu.test(value)) return 2;
  return 3;
}

function deviceLabelTimestamp(record) {
  const completedMs = Date.parse(String(record?.completedAt ?? ""));
  if (Number.isFinite(completedMs)) return completedMs;
  const startedMs = Date.parse(String(record?.startedAt ?? ""));
  if (Number.isFinite(startedMs)) return startedMs;
  const observedMs = Date.parse(String(record?.observedAt ?? ""));
  return Number.isFinite(observedMs) ? observedMs : Number.NEGATIVE_INFINITY;
}

function betterDeviceLabel(current, candidate, deviceId = "") {
  const label = String(candidate?.label ?? "").trim();
  if (!label) return current;
  const quality = deviceLabelQuality(label, deviceId);
  const timestamp = Number(candidate?.timestamp);
  const normalizedTimestamp = Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
  if (!current) return { label, quality, timestamp: normalizedTimestamp };
  if (quality > current.quality) return { label, quality, timestamp: normalizedTimestamp };
  if (quality === current.quality && normalizedTimestamp >= current.timestamp) {
    return { label, quality, timestamp: normalizedTimestamp };
  }
  return current;
}

function preferredSyncDeviceLabels(records = []) {
  const labels = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const deviceId = String(record?.syncDeviceId ?? "").trim();
    if (!deviceId) continue;
    labels.set(deviceId, betterDeviceLabel(labels.get(deviceId), {
      label: record?.syncDeviceLabel,
      timestamp: deviceLabelTimestamp(record),
    }, deviceId));
  }
  return labels;
}

function preferredSyncDeviceLabel(record, labels) {
  const deviceId = String(record?.syncDeviceId ?? "").trim();
  return String(labels?.get(deviceId)?.label ?? record?.syncDeviceLabel ?? "").trim();
}

function accountUsageRangeStart(range, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (range === "24h") return now - 24 * 60 * 60 * 1_000;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (range === "today") return start.getTime();
  if (range === "7d") {
    start.setDate(start.getDate() - 6);
    return start.getTime();
  }
  if (range === "15d") {
    start.setDate(start.getDate() - 14);
    return start.getTime();
  }
  if (range === "30d") {
    start.setDate(start.getDate() - 29);
    return start.getTime();
  }
  return Number.NEGATIVE_INFINITY;
}

const ACCOUNT_USAGE_RANGES = Object.freeze([
  { id: "today", title: "Сегодня" },
  { id: "24h", title: "24 часа" },
  { id: "7d", title: "7 дней" },
  { id: "15d", title: "15 дней" },
  { id: "30d", title: "30 дней" },
  { id: "all", title: "Всё время" },
]);
const NO_COST_ACCOUNT_KEY = "__no_cost__";

function recordTokenTotal(record) {
  const usage = normalizeTokenUsage(record?.usage);
  return Object.values(usage).reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
}

function recordHasNoCost(record, credits) {
  return Number(credits) <= 0
    && normalizeEstimatedCredits(record?.estimatedCredits) <= 0
    && recordTokenTotal(record) <= 0;
}

function emptyAccountUsageBucket(accountKey, catalog) {
  const noCost = accountKey === NO_COST_ACCOUNT_KEY;
  const unknown = accountKey === UNKNOWN_ACCOUNT_UI_KEY;
  const canonicalAccountKey = unknown ? "" : accountKey;
  const catalogAccount = canonicalAccountKey ? catalog.get(canonicalAccountKey) : null;
  return {
    accountKey: canonicalAccountKey,
    uiAccountKey: unknown ? UNKNOWN_ACCOUNT_UI_KEY : accountKey,
    label: noCost ? "Без расхода" : accountDisplayName(unknown ? "" : accountKey, catalog),
    type: String(catalogAccount?.type ?? "").trim(),
    planType: String(catalogAccount?.planType ?? "").trim(),
    noCost,
    unknown,
    credits: 0,
    quotaUnits: 0,
    uncalibratedCount: 0,
    turns: 0,
    exactTurns: 0,
    inferredTurns: 0,
    unknownTurns: 0,
    noCostTurns: 0,
    deviceRecoveredTurns: 0,
    localTurns: 0,
    syncedTurns: 0,
    providers: {},
    devices: {},
  };
}

function accountMetadataFromRecord(record) {
  return {
    label: String(record?.accountLabel ?? "").trim(),
    type: String(record?.accountType ?? "").trim(),
    planType: String(record?.accountPlan ?? "").trim(),
  };
}

function mergeAccountMetadata(bucket, record) {
  if (!bucket?.accountKey) return;
  const metadata = accountMetadataFromRecord(record);
  if (!bucket.label || bucket.label === shortAccountKey(bucket.accountKey)) {
    if (metadata.label) bucket.label = metadata.label;
  }
  if (!bucket.type && metadata.type) bucket.type = metadata.type;
  if (!bucket.planType && metadata.planType) bucket.planType = metadata.planType;
}

function emptyAccountDeviceBucket(deviceId, source, { noCost = false, label = "" } = {}) {
  return {
    deviceId,
    source,
    label: accountDeviceDisplayName(deviceId, source, label),
    noCost,
    credits: 0,
    quotaUnits: 0,
    uncalibratedCount: 0,
    turns: 0,
    exactTurns: 0,
    inferredTurns: 0,
    unknownTurns: 0,
    noCostTurns: 0,
    deviceRecoveredTurns: 0,
    localTurns: 0,
    syncedTurns: 0,
    providers: {},
  };
}

function accountUsageDeviceKey(entry, localDeviceId, record = {}) {
  if (entry.source === "local") return localDeviceId || "local";
  return String(record?.syncDeviceId ?? entry?.deviceId ?? "").trim() || "__sync_unlabeled__";
}

function applyAccountUsageStats(target, entry, record, {
  accountKey = "",
  attribution = "unknown",
  noCost = false,
} = {}) {
  target.credits += entry.credits;
  target.quotaUnits += entry.quota.total;
  target.uncalibratedCount += Number(entry.quota.uncalibrated);
  target.turns += 1;
  if (noCost) target.noCostTurns += 1;
  const provider = String(record?.provider ?? "unknown").trim().toLowerCase() || "unknown";
  target.providers[provider] = (target.providers[provider] ?? 0) + 1;
  if (entry.source === "sync") target.syncedTurns += 1;
  else target.localTurns += 1;
  if (noCost) {
    // Keep technical zero-usage turns visible without treating them as
    // unattributed billable usage.
  } else if (!accountKey) {
    target.unknownTurns += 1;
  } else if (attribution === "exact") {
    target.exactTurns += 1;
  } else {
    target.inferredTurns += 1;
    if (String(record?.accountRecovery ?? "").trim() === "device") {
      target.deviceRecoveredTurns += 1;
    }
  }
}

function syncedUsageRecord(event) {
  if (!event) return null;
  const serviceUsageKind = ["context-probe", "context-compaction"].includes(event.serviceUsageKind)
    ? event.serviceUsageKind : "";
  return {
    usage: event.usage,
    usageReported: event.usageReported,
    estimatedCredits: event.estimatedCredits,
    model: event.model,
    serviceTier: event.serviceTier,
    serviceUsageKind,
    provider: event.provider,
    threadId: `sync:${event.deviceId}:${event.threadKey}`,
    taskThreadId: `sync:${event.deviceId}:${event.taskKey}`,
    turnId: event.eventId,
    startedAt: event.startedAt,
    completedAt: event.completedAt,
    accountKey: serviceUsageKind ? "" : event.accountKey,
    accountAttribution: serviceUsageKind ? "unknown" : event.accountAttribution,
    accountLabel: serviceUsageKind ? "" : event.accountLabel,
    accountType: serviceUsageKind ? "" : event.accountType,
    accountPlan: serviceUsageKind ? "" : event.accountPlan,
    accountRecovery: event.accountRecovery,
    syncDeviceId: event.deviceId,
    syncDeviceLabel: event.deviceLabel,
    syncEventId: event.eventId,
  };
}

function usageFactSets(values) {
  const turns = [];
  const authObservations = [];
  for (const value of Array.isArray(values) ? values : []) {
    const turn = normalizeUsageSyncEvent(value);
    if (turn) {
      turns.push(turn);
      continue;
    }
    const auth = normalizeAuthObservation(value);
    if (auth) authObservations.push(auth);
  }
  return { turns, authObservations };
}

function usageAuthObservationIdentity(value) {
  const deviceId = String(value?.deviceId ?? "").trim();
  const provider = String(value?.provider ?? "").trim().toLowerCase();
  const runtimeHomeId = String(value?.runtimeHomeId ?? "").trim();
  return deviceId && provider && runtimeHomeId
    ? JSON.stringify([deviceId, provider, runtimeHomeId])
    : "";
}

function authCandidateMetadata(current, observation) {
  const observedMs = Date.parse(String(observation?.observedAt ?? ""));
  const currentMs = Date.parse(String(current?.observedAt ?? ""));
  const newer = Number.isFinite(observedMs) && (!Number.isFinite(currentMs) || observedMs >= currentMs);
  return {
    accountKey: String(observation?.accountKey ?? "").trim(),
    accountLabel: String((newer ? observation?.accountLabel : current?.accountLabel)
      || current?.accountLabel
      || observation?.accountLabel
      || "").trim(),
    accountType: String((newer ? observation?.accountType : current?.accountType)
      || current?.accountType
      || observation?.accountType
      || "").trim(),
    accountPlan: String((newer ? observation?.accountPlan : current?.accountPlan)
      || current?.accountPlan
      || observation?.accountPlan
      || "").trim(),
    observedAt: newer ? observation.observedAt : current?.observedAt,
  };
}

function usageAuthCandidatesByRuntimeHome(authObservations = []) {
  const byRuntimeHome = new Map();
  for (const observation of authObservations) {
    const key = usageAuthObservationIdentity(observation);
    if (!key || !observation.accountKey) continue;
    const candidates = byRuntimeHome.get(key) ?? new Map();
    candidates.set(
      observation.accountKey,
      authCandidateMetadata(candidates.get(observation.accountKey), observation),
    );
    byRuntimeHome.set(key, candidates);
  }
  return byRuntimeHome;
}

function attributedUsageSyncRecord(event, authCandidates) {
  const record = syncedUsageRecord(event);
  if (!record || record.serviceUsageKind || String(record.accountKey ?? "").trim()) return record;
  const candidates = authCandidates.get(usageAuthObservationIdentity(event));
  if (!candidates || candidates.size !== 1) return record;
  const [account] = candidates.values();
  return {
    ...record,
    accountKey: account.accountKey,
    accountLabel: account.accountLabel,
    accountType: account.accountType,
    accountPlan: account.accountPlan,
    accountAttribution: "inferred",
  };
}

export function syncedUsageRecords(values) {
  const facts = usageFactSets(values);
  const authCandidates = usageAuthCandidatesByRuntimeHome(facts.authObservations);
  return facts.turns
    .map((event) => attributedUsageSyncRecord(event, authCandidates))
    .filter(Boolean);
}

export function buildWorkLogAccountUsageSummary(turns = {}, {
  usageByRecord,
  normalized = false,
  accountCatalog = [],
  syncedUsageEvents = [],
  preparedSyncedUsageRecords,
  localDeviceId = "",
  localDeviceLabel = "",
  now = Date.now(),
  ranges = ACCOUNT_USAGE_RANGES.map((range) => range.id),
} = {}) {
  const catalog = accountCatalogByKey(accountCatalog);
  const normalizedTurns = normalized ? turns : normalizedLedger({ version: 9, turns }).ledger.turns;
  const normalizedLocalDeviceId = String(localDeviceId ?? "").trim();
  const normalizedLocalDeviceLabel = String(localDeviceLabel ?? "").trim();
  const normalizedSyncedTurns = (preparedSyncedUsageRecords ?? syncedUsageRecords(syncedUsageEvents))
    .filter((record) => record && record.syncDeviceId !== normalizedLocalDeviceId);
  const syncDeviceLabels = preferredSyncDeviceLabels(normalizedSyncedTurns);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const records = [
    ...Object.values(normalizedTurns).map((record) => ({ record, source: "local", deviceId: "" })),
    ...normalizedSyncedTurns.map((record) => ({
      record,
      source: "sync",
      deviceId: String(record?.syncDeviceId ?? "").trim(),
    })),
  ].map((entry) => {
      const { record } = entry;
      let usage = usageByRecord?.get(record);
      if (!usage) {
        const { total, uncalibrated } = recordQuotaBreakdown(record);
        usage = {
          timestamp: Date.parse(record?.completedAt || record?.startedAt || ""),
          credits: recordCredits(record),
          quota: { total, uncalibrated },
        };
        usageByRecord?.set(record, usage);
      }
      return { ...entry, ...usage };
    })
    .filter((entry) => Number.isFinite(entry.timestamp) && entry.timestamp <= nowMs);
  const rangeSet = new Set(ranges.map((range) => String(range)));
  return ACCOUNT_USAGE_RANGES
    .filter((range) => rangeSet.has(range.id))
    .map((range) => {
      const fromMs = accountUsageRangeStart(range.id, nowMs);
      const accounts = new Map();
      let totalCredits = 0;
      let totalQuotaUnits = 0;
      let uncalibratedCount = 0;
      let totalTurns = 0;
      let exactTurns = 0;
      let inferredTurns = 0;
      let unknownTurns = 0;
      let noCostTurns = 0;
      let deviceRecoveredTurns = 0;
      let syncedTurns = 0;
      for (const entry of records) {
        if (entry.timestamp < fromMs) continue;
        const record = entry.record;
        const accountKey = String(record?.accountKey ?? "").trim();
        const noCost = !accountKey && recordHasNoCost(record, entry.credits);
        const key = accountKey || (noCost ? NO_COST_ACCOUNT_KEY : UNKNOWN_ACCOUNT_UI_KEY);
        if (!accounts.has(key)) accounts.set(key, emptyAccountUsageBucket(key, catalog));
        const bucket = accounts.get(key);
        const attribution = normalizeAccountAttribution(record?.accountAttribution, {
          hasAccountKey: Boolean(accountKey),
        });
        mergeAccountMetadata(bucket, record);
        applyAccountUsageStats(bucket, entry, record, { accountKey, attribution, noCost });
        const deviceKey = accountUsageDeviceKey(entry, normalizedLocalDeviceId, record);
        if (!bucket.devices[deviceKey]) {
          bucket.devices[deviceKey] = emptyAccountDeviceBucket(deviceKey, entry.source, {
            noCost: bucket.noCost,
            label: entry.source === "local"
              ? normalizedLocalDeviceLabel
              : preferredSyncDeviceLabel(record, syncDeviceLabels),
          });
        }
        const deviceBucket = bucket.devices[deviceKey];
        if (deviceBucket.source !== entry.source) {
          deviceBucket.source = "mixed";
          deviceBucket.label = accountDeviceDisplayName(
            deviceKey,
            "mixed",
            preferredSyncDeviceLabel(record, syncDeviceLabels),
          );
        }
        applyAccountUsageStats(deviceBucket, entry, record, { accountKey, attribution, noCost });
        if (noCost) {
          noCostTurns += 1;
        }
        if (entry.source === "sync") {
          syncedTurns += 1;
        }
        if (noCost) {
          // Keep technical zero-usage turns visible without treating them as
          // unattributed billable usage.
        } else if (!accountKey) {
          unknownTurns += 1;
        } else if (attribution === "exact") {
          exactTurns += 1;
        } else {
          inferredTurns += 1;
          if (String(record?.accountRecovery ?? "").trim() === "device") {
            deviceRecoveredTurns += 1;
          }
        }
        totalCredits += entry.credits;
        totalQuotaUnits += entry.quota.total;
        uncalibratedCount += Number(entry.quota.uncalibrated);
        totalTurns += 1;
      }
      return {
        id: range.id,
        title: range.title,
        from: Number.isFinite(fromMs) ? new Date(fromMs).toISOString() : null,
        to: new Date(nowMs).toISOString(),
        totalCredits,
        totalQuotaUnits,
        uncalibratedCount,
        totalTurns,
        exactTurns,
        inferredTurns,
        unknownTurns,
        noCostTurns,
        deviceRecoveredTurns,
        syncedTurns,
        accounts: [...accounts.values()].map((account) => ({
          ...account,
          devices: Object.values(account.devices).sort((left, right) => (
            right.credits - left.credits
            || right.turns - left.turns
            || left.label.localeCompare(right.label)
          )),
        })).sort((left, right) => (
          right.credits - left.credits
          || right.turns - left.turns
          || left.label.localeCompare(right.label)
        )),
      };
    });
}

// The rendered panel exposes membership/totals, not its moving from/to
// timestamps. Between these exact boundaries its HTML is stable. Derive the
// window from the SAME normalized local/sync records as the summary owner.
// This is a disposable reuse guard, never another attribution/pricing owner.
export function workLogAccountUsageWindow(turns, {
  syncedUsageEvents = [], preparedSyncedUsageRecords, localDeviceId = "", now = Date.now(),
} = {}) {
  const from = Number(now);
  if (!Number.isSafeInteger(from)) return null;
  const midnight = new Date(from);
  midnight.setHours(24, 0, 0, 0);
  let until = midnight.getTime();
  const observe = record => {
    const timestamp = Date.parse(record?.completedAt || record?.startedAt || "");
    if (!Number.isFinite(timestamp)) return;
    if (timestamp > from) until = Math.min(until, timestamp);
    // At the exact 24h boundary membership is still inclusive. Conservatively
    // refuse reuse AT that boundary too, including fractional caller clocks.
    const expiry = timestamp + 24 * 60 * 60 * 1_000;
    if (expiry >= from) until = Math.min(until, expiry);
  };
  for (const record of Object.values(turns)) observe(record);
  for (const record of preparedSyncedUsageRecords ?? syncedUsageRecords(syncedUsageEvents)) {
    if (record && record.syncDeviceId !== String(localDeviceId ?? "").trim()) observe(record);
  }
  return { from, until };
}

const ACCOUNT_PROVIDER_PRESENTATION = Object.freeze({
  claude: Object.freeze({ title: "Claude", tone: "claude" }),
  codex: Object.freeze({ title: "Codex", tone: "codex" }),
});

function providerPresentation(provider) {
  const key = String(provider ?? "").trim().toLowerCase();
  return ACCOUNT_PROVIDER_PRESENTATION[key] ?? {
    title: String(provider ?? "").trim(),
    tone: "unknown",
  };
}

function sortedProviders(providers = {}) {
  return Object.entries(providers)
    .filter(([, count]) => Number(count) > 0)
    .sort(([left], [right]) => left.localeCompare(right));
}

function formatProviderCounts(providers = {}) {
  return sortedProviders(providers)
    .map(([provider, count]) => `${providerTitle(provider)} ${count}`)
    .join(" · ");
}

/* В строке устройства колонка провайдера несёт только модель: число ходов у
   устройства уже стоит в собственной колонке. */
function formatAccountPlan(planType, providers = {}) {
  const providerEntries = sortedProviders(providers);
  if (providerEntries.length !== 1 || !ACCOUNT_PROVIDER_PRESENTATION[providerEntries[0][0]]) return "";
  const raw = String(planType ?? "").trim();
  const normalized = raw.toLowerCase();
  if (!normalized) return "";
  if (normalized === "apple_subscription") return "Pro";
  const tier = normalized.split(":", 1)[0].replace(/^claude_/u, "");
  if (/^max(?:_\d+x)?$/u.test(tier)) return "Max";
  if (tier === "pro") return "Pro";
  if (tier === "plus") return "Plus";
  if (tier === "team") return "Team";
  if (tier === "enterprise") return "Enterprise";
  if (tier === "free") return "Free";
  return "";
}

function formatProviderRail(entries) {
  if (!entries.length) return "";
  return '<span data-work-log-account-provider-rail aria-hidden="true">'
    + entries.map(([provider]) => {
      const { tone } = providerPresentation(provider);
      return `<span data-work-log-account-provider-rail-segment data-provider-tone="${escapeHtmlAttribute(tone)}"></span>`;
    }).join("")
    + "</span>";
}

function formatProviderLabels(entries) {
  if (!entries.length) return "";
  return '<span data-work-log-account-provider-name>'
    + entries.map(([provider], index) => {
      const { title, tone } = providerPresentation(provider);
      return `${index ? '<span data-work-log-account-provider-separator> · </span>' : ""}`
        + `<span data-work-log-account-provider-label data-provider-tone="${escapeHtmlAttribute(tone)}">${escapeHtmlText(title)}</span>`;
    }).join("")
    + "</span>";
}

function formatAccountProvider(providers = {}, planType = "", { rail = false } = {}) {
  const entries = sortedProviders(providers);
  const plan = formatAccountPlan(planType, providers);
  const tone = entries.length === 1 ? providerPresentation(entries[0][0]).tone : "";
  return "<span data-work-log-account-provider>"
    + (rail ? formatProviderRail(entries) : "")
    + formatProviderLabels(entries)
    + (plan && tone !== "unknown"
      ? `<span data-work-log-account-plan data-provider-tone="${escapeHtmlAttribute(tone)}">${escapeHtmlText(plan)}</span>`
      : "")
    + "</span>";
}

function pluralize(count, [one, few, many]) {
  const value = Math.max(0, Math.trunc(Number(count) || 0));
  const tens = value % 100;
  const ones = value % 10;
  if (tens >= 11 && tens <= 14) return `${value} ${many}`;
  if (ones === 1) return `${value} ${one}`;
  if (ones >= 2 && ones <= 4) return `${value} ${few}`;
  return `${value} ${many}`;
}

function pluralizeAccounts(count) {
  return pluralize(count, ["аккаунт", "аккаунта", "аккаунтов"]);
}

function pluralizeDevices(count) {
  return pluralize(count, ["устройство", "устройства", "устройств"]);
}

function pluralizeTurns(count) {
  return pluralize(count, ["ход", "хода", "ходов"]);
}

/* Цвет аккаунта повторяет палитру серий статистики: один и тот же аккаунт
   получает один и тот же слот в журнале и на графиках лимитов. */
const ACCOUNT_COLOR_SLOTS = 6;

function accountColorSlot(accountKey) {
  const key = String(accountKey ?? "");
  if (!key || key === UNKNOWN_ACCOUNT_UI_KEY) return "none";
  const hash = [...key]
    .reduce((value, character) => ((value * 31) + character.codePointAt(0)) >>> 0, 0);
  return String(hash % ACCOUNT_COLOR_SLOTS);
}

/* «Сегодня» читается без предлога, остальные периоды — с ним. */
function accountRangeIdleSuffix(range) {
  return range.id === "today" ? "сегодня" : `за ${String(range.title).toLowerCase()}`;
}

function accountUsageAmountParts(credits) {
  const text = formatCredits(credits);
  const match = /^(.*?)\s+(Gcr|Mcr|kcr|cr)$/u.exec(text);
  return match ? { amount: match[1], unit: match[2] } : { amount: text, unit: "" };
}

function accountQualityParts(account) {
  if (account.noCost) return account.noCostTurns ? [["noUsage", account.noCostTurns]] : [["noUsageBare"]];
  const deviceRecoveredTurns = Math.max(0, Number(account.deviceRecoveredTurns) || 0);
  const otherInferredTurns = Math.max(0, (Number(account.inferredTurns) || 0) - deviceRecoveredTurns);
  const parts = [
    ["exact", account.exactTurns],
    ["deviceRecovered", deviceRecoveredTurns],
    ["inferred", otherInferredTurns],
    ["noKey", account.unknownTurns],
    ["noUsage", account.noCostTurns],
    ["sync", account.syncedTurns],
  ].filter(([, count]) => count);
  return parts.length ? parts : [["noData"]];
}

function formatAccountQualitySpan(account, marker) {
  const language = interfaceLocalization.forLocale("ru");
  const parts = accountQualityParts(account);
  const text = parts.map(([key, count]) => language.text("journal.accounts." + key, { count })).join(" · ");
  return `<span data-account-quality-copy="${escapeHtmlAttribute(JSON.stringify(parts))}" ${marker}>${escapeHtmlText(text)}</span>`;
}

function accountDevices(account) {
  return Array.isArray(account?.devices) ? account.devices : [];
}

function deviceSourceLabel(device) {
  if (device.source === "local") return "local";
  if (device.source === "sync") return "sync";
  return "local+sync";
}

function accountDeviceName(device) {
  const id = String(device?.deviceId ?? "").trim();
  const label = String(device?.label ?? "").trim();
  if (label) {
    if (device?.source === "local" && label.startsWith("Это устройство ·")) return "Это устройство";
    return label;
  }
  if (device?.source === "sync") {
    return !id || id === "unknown" ? "Неизвестное устройство" : "Другое устройство";
  }
  return "Это устройство";
}

function accountDeviceShortId(device) {
  const id = String(device?.deviceId ?? "").trim();
  if (!id || id === "unknown" || id === "local") return "";
  if (id === "__sync_unlabeled__" || id.startsWith("sync-label:")) return "";
  return shortDeviceKey(id);
}

/* Полоса аккаунта разложена по его устройствам. В строке аккаунта сегменты
   показывают вклад в общий период, в строке устройства — только область этого
   устройства внутри аккаунта. */
function shareSegments(devices, total) {
  return devices.map((device, index) => ({
    index,
    share: total > 0 && device.credits > 0 ? device.credits / total * 100 : 0,
  })).filter((segment) => segment.share > 0);
}

function formatShareSegments(segments, currentIndex = -1) {
  return segments.map((segment) => "<span data-work-log-account-bar-segment "
    + `data-device-index="${escapeHtmlAttribute(String(Math.min(segment.index, 3)))}"`
    + (segment.index === currentIndex ? " data-current" : "")
    + `${currentIndex >= 0 && segment.index !== currentIndex ? " data-muted" : ""} `
    + `data-account-share="${escapeHtmlAttribute(segment.share.toFixed(2))}"></span>`).join("");
}

function formatDeviceShareFill(devices, currentIndex, total) {
  let offset = 0;
  let share = 0;
  for (let index = 0; index < devices.length; index += 1) {
    const deviceShare = total > 0 && devices[index]?.credits > 0
      ? devices[index].credits / total * 100
      : 0;
    if (index === currentIndex) {
      share = deviceShare;
      break;
    }
    offset += deviceShare;
  }
  return "<span data-work-log-account-bar-device-fill "
    + `data-device-index="${escapeHtmlAttribute(String(Math.min(currentIndex, 3)))}" `
    + `data-account-offset="${escapeHtmlAttribute(offset.toFixed(2))}" `
    + `data-account-share="${escapeHtmlAttribute(share.toFixed(2))}"></span>`;
}

function formatAccountUsageRow(account, totalCredits, groupId) {
  const devices = accountDevices(account);
  const uiAccountKey = String(account.uiAccountKey || account.accountKey || "");
  const share = totalCredits > 0 && account.credits > 0
    ? Math.round(account.credits / totalCredits * 100)
    : 0;
  const segments = shareSegments(devices, totalCredits);
  return '<button type="button" data-work-log-account-row '
    + `data-account-key="${escapeHtmlAttribute(uiAccountKey)}" `
    + `data-account-color="${escapeHtmlAttribute(accountColorSlot(uiAccountKey))}" `
    + `data-account-attribution-exact="${escapeHtmlAttribute(String(account.exactTurns))}" `
    + `data-account-attribution-inferred="${escapeHtmlAttribute(String(account.inferredTurns))}" `
    + `data-account-recovery-device="${escapeHtmlAttribute(String(account.deviceRecoveredTurns))}" `
    + (account.noCost ? "data-account-no-cost " : "")
    + `data-account-sync-turns="${escapeHtmlAttribute(String(account.syncedTurns))}" `
    + `data-account-turns="${escapeHtmlAttribute(String(account.turns))}" `
    + `data-account-credits="${escapeHtmlAttribute(String(account.credits))}" `
    + `aria-expanded="false" aria-controls="${escapeHtmlAttribute(groupId)}"`
    + (devices.length ? "" : " disabled")
    + ">"
    + "<span data-work-log-account-name>"
    + '<span data-work-log-account-caret aria-hidden="true"></span>'
    + "<span data-work-log-account-identity>"
    + `<span data-work-log-account-label${account.accountKey ? "" : " data-account-label-unknown"}>${escapeHtmlText(account.label)}</span>`
    + formatAccountQualitySpan(account, "data-work-log-account-quality")
    + (devices.length
      ? `<span data-account-device-count="${devices.length}" data-work-log-account-device-count>${escapeHtmlText(pluralizeDevices(devices.length))}</span>`
      : "")
    + "</span>"
    + "</span>"
    + formatAccountProvider(account.providers, account.planType, { rail: true })
    + `<span data-work-log-account-bar aria-hidden="true">${formatShareSegments(segments)}</span>`
    + `<span data-work-log-account-share>${share}%</span>`
    + `<span data-work-log-account-turns>${account.turns}</span>`
    + `<span data-work-log-account-credits>${highlightUsageUnits(formatCredits(account.credits), account.credits, account.quotaUnits, account.uncalibratedCount > 0)}</span>`
    + "</button>";
}

function formatAccountDeviceRow(account, device, index) {
  const devices = accountDevices(account);
  const uiAccountKey = String(account.uiAccountKey || account.accountKey || "");
  const share = account.credits > 0 && device.credits > 0
    ? Math.round(device.credits / account.credits * 100)
    : 0;
  const shortId = accountDeviceShortId(device);
  const deviceFill = formatDeviceShareFill(devices, index, account.credits);
  return "<div data-work-log-account-device-row "
    + `data-account-key="${escapeHtmlAttribute(uiAccountKey)}" `
    + `data-device-id="${escapeHtmlAttribute(device.deviceId)}" `
    + `data-device-source="${escapeHtmlAttribute(device.source)}" `
    + `data-device-index="${escapeHtmlAttribute(String(Math.min(index, 3)))}" `
    + `data-account-color="${escapeHtmlAttribute(accountColorSlot(uiAccountKey))}" `
    + `data-account-turns="${escapeHtmlAttribute(String(device.turns))}" `
    + `data-account-recovery-device="${escapeHtmlAttribute(String(device.deviceRecoveredTurns))}" `
    + `data-account-credits="${escapeHtmlAttribute(String(device.credits))}">`
    + "<span data-work-log-account-name>"
    + '<span data-work-log-account-device-rail aria-hidden="true"></span>'
    + '<span data-work-log-account-device-swatch aria-hidden="true"></span>'
    + "<span data-work-log-account-identity>"
    + "<span data-work-log-account-device-head>"
    + `<span data-work-log-account-device-label>${escapeHtmlText(accountDeviceName(device))}</span>`
    + (shortId ? `<span data-work-log-account-device-id>${escapeHtmlText(shortId)}</span>` : "")
    + `<span data-work-log-account-device-origin>${escapeHtmlText(deviceSourceLabel(device))}</span>`
    + "</span>"
    + formatAccountQualitySpan(device, "data-work-log-account-device-quality")
    + "</span>"
    + "</span>"
    + formatAccountProvider(device.providers)
    + `<span data-work-log-account-bar aria-hidden="true">${deviceFill}</span>`
    + `<span data-work-log-account-share>${share}%</span>`
    + `<span data-work-log-account-turns>${device.turns}</span>`
    + `<span data-work-log-account-credits>${highlightUsageUnits(formatCredits(device.credits), device.credits, device.quotaUnits, device.uncalibratedCount > 0)}</span>`
    + "</div>";
}

function formatAccountUsageGroup(account, totalCredits, rangeId) {
  const devices = accountDevices(account);
  const uiAccountKey = String(account.uiAccountKey || account.accountKey || "");
  const accountId = String(uiAccountKey || "unknown").replace(/[^a-z0-9]+/giu, "-");
  const groupId = `work-log-account-devices-${rangeId}-${accountId}`;
  const deviceRows = devices.length
    ? `<div data-work-log-account-devices-breakdown id="${escapeHtmlAttribute(groupId)}">`
      + devices.map((device, index) => formatAccountDeviceRow(account, device, index)).join("")
      + "</div>"
    : "";
  return `<div data-work-log-account-group data-account-key="${escapeHtmlAttribute(uiAccountKey)}">`
    + formatAccountUsageRow(account, totalCredits, groupId)
    + deviceRows
    + "</div>";
}

function formatAccountUsagePeriodTab(range, active) {
  const { amount, unit } = accountUsageAmountParts(range.totalCredits);
  return '<button type="button" data-work-log-account-period-tab '
    + `data-account-range="${escapeHtmlAttribute(range.id)}"${active ? " data-active" : ""} `
    + `aria-expanded="${active ? "true" : "false"}" `
    + `aria-controls="work-log-account-period-${escapeHtmlAttribute(range.id)}">`
    + "<span data-work-log-account-period-name>"
    + '<span data-work-log-account-period-dot aria-hidden="true"></span>'
    + `<span data-work-log-account-period-title>${escapeHtmlText(range.title)}</span>`
    + "</span>"
    + '<span data-work-log-account-period-value '
    + `data-account-credits="${escapeHtmlAttribute(String(range.totalCredits))}" `
    + `data-account-qu="${escapeHtmlAttribute(String(range.totalQuotaUnits))}" `
    + `data-account-qu-incomplete="${range.uncalibratedCount > 0 ? "1" : "0"}">`
    + `<span data-work-log-account-period-amount>${escapeHtmlText(amount)}</span>`
    + `<span data-work-log-account-period-unit>${escapeHtmlText(unit)}</span>`
    + "</span>"
    + `<span data-account-compact-turns="${range.totalTurns}" data-work-log-account-period-turns>${range.totalTurns} ход.</span>`
    + formatAccountQualitySpan(range, "data-work-log-account-period-quality")
    + "</button>";
}

/* Телефон показывает активный период отдельным блоком, поэтому те же заголовок,
   сумма и качество живут и в плитке десктопа, и в шапке тела периода. */
function formatAccountUsagePeriodHeadline(range) {
  const { amount, unit } = accountUsageAmountParts(range.totalCredits);
  return "<div data-work-log-account-period-headline>"
    + `<span data-work-log-account-period-headline-title>${escapeHtmlText(range.title)}</span>`
    + formatAccountQualitySpan(range, "data-work-log-account-period-headline-quality")
    + '<span data-work-log-account-period-value data-work-log-account-period-headline-value '
    + `data-account-credits="${escapeHtmlAttribute(String(range.totalCredits))}" `
    + `data-account-qu="${escapeHtmlAttribute(String(range.totalQuotaUnits))}" `
    + `data-account-qu-incomplete="${range.uncalibratedCount > 0 ? "1" : "0"}">`
    + `<span data-work-log-account-period-amount>${escapeHtmlText(amount)}</span>`
    + `<span data-work-log-account-period-unit>${escapeHtmlText(unit)}</span>`
    + "</span>"
    + `<span data-account-compact-turns="${range.totalTurns}" data-work-log-account-period-headline-turns>${range.totalTurns} ход.</span>`
    + "</div>";
}

function formatAccountUsageFootNote(range, idleCount) {
  return [
    idleCount ? `Ещё ${pluralizeAccounts(idleCount)} без расхода ${accountRangeIdleSuffix(range)}` : "",
    range.noCostTurns ? `${pluralizeTurns(range.noCostTurns)} без стоимости` : "",
  ].filter(Boolean).join(" · ");
}

function formatAccountUsagePeriodBody(range, active, accountCount) {
  // Ходы без стоимости не занимают отдельную строку с нулём: их место в подвале.
  const billable = range.accounts.filter((account) => !account.noCost);
  const idleCount = Math.max(0, accountCount - billable.length);
  const rows = billable.length
    ? billable.map((account) => formatAccountUsageGroup(account, range.totalCredits, range.id)).join("")
    : '<div data-work-log-account-empty>За период нет записанного расхода.</div>';
  return "<div data-work-log-account-period-body "
    + `data-account-range="${escapeHtmlAttribute(range.id)}"${active ? " data-active" : ""} `
    + `id="work-log-account-period-${escapeHtmlAttribute(range.id)}">`
    + formatAccountUsagePeriodHeadline(range)
    + '<div data-work-log-account-columns aria-hidden="true">'
    + `<span data-work-log-account-column="account">Аккаунт · ${escapeHtmlText(String(range.title).toLowerCase())}</span>`
    + '<span data-work-log-account-column="provider">Провайдер</span>'
    + '<span data-work-log-account-column="share">Доля расхода</span>'
    + '<span data-work-log-account-column="turns">Ходы</span>'
    + '<span data-work-log-account-column="credits">Расход</span>'
    + "</div>"
    + `<div data-work-log-account-rows>${rows}</div>`
    + "<div data-work-log-account-foot>"
    + `<span data-work-log-account-idle data-account-idle-count="${idleCount}" `
    + `data-account-unpriced-count="${range.noCostTurns}">${escapeHtmlText(formatAccountUsageFootNote(range, idleCount))}</span>`
    + '<span data-work-log-account-total><span data-account-total-label>итого</span> '
    + highlightUsageUnits(formatCredits(range.totalCredits), range.totalCredits,
      range.totalQuotaUnits, range.uncalibratedCount > 0)
    + ` · <span data-account-compact-turns="${range.totalTurns}">${range.totalTurns} ход.</span></span>`
    + "</div>"
    + "</div>";
}

function formatAccountUsagePanel(summary) {
  if (!summary.some((range) => range.accounts.some((account) => (
    !account.noCost && (account.accountKey || account.credits >= 1)
  )))) return "";
  const all = summary.find((range) => range.id === "all") ?? summary.at(-1);
  const accountCount = new Set(all?.accounts
    .filter((account) => !account.noCost)
    .map((account) => account.accountKey || "unknown")).size;
  const activeId = summary[0]?.id;
  return "<!-- work-log-account-panel:start -->"
    + '<section data-work-log-account-panel>'
    + '<div data-work-log-account-panel-head>'
    + '<span data-work-log-account-panel-caption>Расход по аккаунтам</span>'
    + `<span data-account-total-count="${accountCount}" data-work-log-account-panel-total>${pluralizeAccounts(accountCount)}</span>`
    + '<span data-work-log-account-panel-note>exact — текущие записи · inferred — восстановлено · sync — другие устройства</span>'
    + '<button type="button" data-work-log-account-devices-toggle aria-pressed="false">'
    + "Показать устройства</button>"
    + "</div>"
    + '<div data-work-log-account-periods>'
    + '<div data-work-log-account-period-tabs>'
    + summary.map((range) => formatAccountUsagePeriodTab(range, range.id === activeId)).join("")
    + "</div>"
    + summary.map((range) => formatAccountUsagePeriodBody(
      range,
      range.id === activeId,
      accountCount,
    )).join("")
    + "</div>"
    + "</section>"
    + "<!-- work-log-account-panel:end -->";
}

function removeAccountUsagePanel(text) {
  return String(text ?? "").replace(
    /\n?<!-- work-log-account-panel:start -->[\s\S]*?<!-- work-log-account-panel:end -->\n?/giu,
    "\n",
  );
}

function insertAccountUsagePanel(text, panel) {
  const source = removeAccountUsagePanel(text);
  if (!panel) return source;
  const rateLimits = /<div\b[^>]*data-work-log-rate-limits\b[^>]*>[\s\S]*?<\/div>/iu.exec(source);
  if (rateLimits) {
    const insertion = rateLimits.index + rateLimits[0].length;
    return `${source.slice(0, insertion)}\n${panel}\n${source.slice(insertion)}`;
  }
  const heading = /^# [^\r\n]+(?:\r?\n)?/u.exec(source);
  if (heading) {
    return `${source.slice(0, heading[0].length)}\n${panel}\n${source.slice(heading[0].length)}`;
  }
  return `${panel}\n${source}`;
}

function ledgerByWorkLogId(turns = {}) {
  const records = new Map();
  for (const record of Object.values(turns)) {
    if (!record?.workLogId) continue;
    const id = normalizeWorkLogId(record?.workLogId);
    if (records.has(id)) throw new Error(`WORK_LOG placeholder ${id} is assigned more than once`);
    records.set(id, { ...record, usage: normalizeJournalTokenUsage(record?.usage, record?.model) });
  }
  return records;
}

const twoDigits = (part) => String(part).padStart(2, "0");
const WORK_LOG_TURN_TITLE_LIMIT = 100;

function formatCompletedAt(value) {
  const completedAt = new Date(String(value ?? ""));
  if (!Number.isFinite(completedAt.getTime())) return "Время неизвестно";
  return `${twoDigits(completedAt.getHours())}:${twoDigits(completedAt.getMinutes())}`;
}

function durationSeconds(startedValue, completedValue) {
  const startedAt = new Date(String(startedValue ?? ""));
  const completedAt = new Date(String(completedValue ?? ""));
  if (!Number.isFinite(startedAt.getTime()) || !Number.isFinite(completedAt.getTime())) {
    return null;
  }
  return Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000));
}

function recordsDurationSeconds(records) {
  return records.reduce(
    (total, record) => total + (durationSeconds(durationStartForRecord(record), record?.completedAt) ?? 0),
    0,
  );
}

function formatSummaryDuration(totalSeconds) {
  const seconds = Math.max(0, Number(totalSeconds) || 0);
  const totalMinutes = seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : 0;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours ? `${hours} ч ${minutes} мин` : `${minutes} мин`;
}

function formatDurationShare(totalSeconds, dayTotalSeconds) {
  const seconds = Math.max(0, Number(totalSeconds) || 0);
  if (seconds <= 0) return "";
  const daySeconds = Math.max(0, Number(dayTotalSeconds) || 0);
  const percent = daySeconds > 0 ? Math.round(seconds / daySeconds * 100) : 0;
  /* Сначала доля, затем само время: так числа в колонке времени выровнены по
     одинаковому началу, а длинное «8 ч 20 мин» не сдвигает процент. */
  return `<span data-work-log-duration-summary data-work-log-duration-seconds="${seconds}">`
    + `<span data-work-log-duration-percent>(${percent}%)</span>`
    + ` <span data-work-log-duration>${formatSummaryDuration(seconds)}</span></span>`;
}

function formatDuration(startedValue, completedValue) {
  const totalSeconds = durationSeconds(startedValue, completedValue);
  if (totalSeconds === null) return "неизвестно";
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds % 3600 / 60);
  const seconds = totalSeconds % 60;
  return [
    hours ? `${hours} ч` : "",
    minutes ? `${minutes} мин` : "",
    `${seconds} с`,
  ].filter(Boolean).join(" ");
}

function escapeHtmlText(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replace(/\r\n?|\n/g, "<br>");
}

function turnTitle(record) {
  const prefix = record?.aggregateOnly === true ? "Субагент · " : "";
  const titleLimit = Math.max(1, WORK_LOG_TURN_TITLE_LIMIT - prefix.length);
  const explicit = String(record?.title ?? "").trim().replace(/\s+/g, " ");
  if (explicit) return `${prefix}${explicit.slice(0, titleLimit)}`;
  const body = String(record?.body ?? record?.text ?? "").trim().replace(/\s+/g, " ");
  if (!body) {
    const fallback = record?.status && record.status !== "completed"
      ? "Ход остановлен"
      : "Ход завершён";
    return `${prefix}${fallback}`;
  }
  const sentence = body.match(
    new RegExp(`^.{1,${titleLimit}}?(?=[.!?](?:\\s|$)|$)`, "u"),
  )?.[0] ?? body.slice(0, titleLimit);
  return `${prefix}${sentence.trim().replace(/[.!?]+$/u, "") || "Ход завершён"}`;
}

function changedDiffLineCount(value) {
  return String(value ?? "").split(/\r?\n/u).filter(
    (line) => (/^[+-]/u.test(line) && !/^(?:\+\+\+|---)/u.test(line)),
  ).length;
}

function turnProfile(record) {
  const profileAttributes = [
    `data-work-log-turn-file-count="${escapeHtmlAttribute(String(
      Array.isArray(record?.changedFiles) ? record.changedFiles.length : 0
    ))}"`,
    `data-work-log-turn-change-lines="${escapeHtmlAttribute(String(
      changedDiffLineCount(record?.diff)
    ))}"`,
    `data-work-log-turn-subagent="${record?.aggregateOnly === true ? "1" : "0"}"`,
  ].join(" ");
  const toolProfileAttributes = record?.toolMetricsKnown === true
    ? " "
      + `data-work-log-turn-skills="${escapeHtmlAttribute(JSON.stringify(
        normalizedSkillsUsed(record?.skillsUsed)
      ))}" `
      + `data-work-log-turn-mcp-calls="${escapeHtmlAttribute(String(
        normalizedMcpCalls(record?.mcpCalls).length
      ))}" `
      + `data-work-log-turn-mcp-tools="${escapeHtmlAttribute(JSON.stringify(
        [...new Set(normalizedMcpCalls(record?.mcpCalls).map((call) => (
          [call.server, call.tool].filter(Boolean).join("/")
        )).filter(Boolean))]
      ))}" `
      + `data-work-log-turn-mcp-failures="${escapeHtmlAttribute(String(
        normalizedMcpCalls(record?.mcpCalls).filter((call) => call.status === "failed").length
      ))}"`
    : "";
  return profileAttributes + toolProfileAttributes;
}

// Private to this process. Only previously published leaf turns can reuse
// their expanded content. Shares, ordering and workspace labels stay live.
const publishedLeaf = Symbol("published journal leaf");
export function publishedJournalLeaves(turns, fragments, date) {
  const leaves = new Map();
  const parents = new Set(Object.values(turns).map(turn => turn.parentThreadId).filter(Boolean));
  for (const [key, record] of Object.entries(turns)) {
    if (parents.has(record.threadId) || recordLocalDate(record.completedAt) !== date) continue;
    if (record[publishedLeaf]) {
      leaves.set(key, record);
      continue;
    }
    const ref = Buffer.from(JSON.stringify([record.provider, record.threadId, record.turnId])).toString("base64url");
    if (!Object.hasOwn(fragments, ref)) continue;
    const { body, prompt, changedFiles, diff, skillsUsed, mcpCalls, ...header } = record;
    // Detach a body-derived title from the potentially large source string.
    const title = structuredClone(escapeHtmlText(turnTitle(record)));
    header[publishedLeaf] = { ref, profile: turnProfile(record), title };
    leaves.set(key, header);
  }
  return leaves;
}

function formatTurnEntry(
  record,
  _legacyFiles = "",
  taskCredits = 0,
  depth = 0,
  children = "",
  treeCredits = null,
  descendantCount = 0,
  treeCreditsKnown = false,
) {
  const breakdown = recordCreditBreakdown(record);
  const quota = recordQuotaBreakdown(record);
  const quotaQualifier = !quota.uncalibrated ? ""
    : record?.usageReported === false || breakdown.missingTokenBreakdown || quota.basis === "unknown"
      ? " · неполное покрытие" : " · предварительная оценка";
  const modelId = String(record?.model ?? "").trim().toLowerCase();
  const gpt62 = isGpt62UsageModel(modelId);
  const usage = gpt62 && record?.usageReported !== false ? measuredGpt62TokenUsage(record?.usage) : null;
  const tokenParts = usage ? [
    ["Вход", usage.inputTokens], ["Из кэша", usage.cachedInputTokens],
    ["Выход", usage.outputTokens], ["Всего", usage.totalTokens],
    ...(usage.cacheWriteInputTokens > 0 ? [["Запись кэша", usage.cacheWriteInputTokens]] : []),
  ].filter(([, count]) => Number.isSafeInteger(count) && count >= 0) : [];
  const tokens = tokenParts.length
    ? `<div data-work-log-turn-tokens><strong>Токены:</strong> ${tokenParts.map(
      ([name, count]) => `${name} ${count.toLocaleString("ru-RU")}`,
    ).join(" · ")}</div>`
    : "";
  const sol61 = modelId === "gpt-6.1-sol";
  const longContextQualifier = sol61 && Number(record?.usage?.longContextInputTokens) > 0
    ? " · длинный контекст >272K учтён"
    : sol61 && Number(record?.usage?.inputTokens) > 272_000
      ? " · запрос >272K не подтверждён" : "";
  const recordTotal = breakdown.total;
  const displayedTotal = Number.isFinite(treeCredits) ? Math.max(0, treeCredits) : recordTotal;
  const elapsedSeconds = durationSeconds(durationStartForRecord(record), record?.completedAt);
  const creditsKnown = recordCreditsKnown(record, breakdown);
  const ownCredits = record?.usageReported === false && recordTotal <= 0
    ? "нет данных"
    : !breakdown.priced && recordTotal <= 0
      ? breakdown.missingTokenBreakdown ? "нет разбивки токенов" : "нет тарифа"
      : highlightUsageUnits(formatCredits(recordTotal), recordTotal, quota.total, quota.uncalibrated);
  const credits = displayedTotal > 0
    ? highlightUsageUnits(formatCredits(displayedTotal), displayedTotal,
      descendantCount > 0 ? Number.NaN : quota.total, quota.uncalibrated || descendantCount > 0)
    : ownCredits;
  const share = taskCredits > 0 && displayedTotal > 0
    ? `${Math.round(displayedTotal / taskCredits * 100)}%`
    : "";
  const prepared = record[publishedLeaf];
  const title = prepared?.title ?? escapeHtmlText(turnTitle(record));
  const stream = String(record?.workLogStreamDisplayName ?? "").trim();
  const streamTitle = stream
    ? `<span data-work-log-turn-stream>${escapeHtmlText(stream)}</span>`
      + `<span data-work-log-turn-heading>${title}</span>`
    : title;
  const body = escapeHtmlText(String(record?.body ?? record?.text ?? "").trim());
  const prompt = escapeHtmlText(displayUserPrompt(record?.prompt));
  const fastMultiplier = fastModeCreditMultiplier(record?.model, record?.serviceTier);
  const pricing = record?.model
    ? `<div data-work-log-turn-pricing>${
      escapeHtmlText(record.model)
    }${record.serviceTier === "fast" ? ` · Fast ×${String(fastMultiplier).replace(".", ",")}` : ""}${gpt62 && creditsKnown && breakdown.priced ? " · Credits по ставке API" : ""}</div>`
    : "";
  const metaDetails = [
    `<div data-work-log-turn-facts>${pricing}`
      + `<div data-work-log-turn-context><strong>Длит.:</strong> ${
        formatDuration(durationStartForRecord(record), record?.completedAt)
      }</div>`
      + `<div data-work-log-turn-quota><strong>Quota Units:</strong> ${gpt62 && quota.uncalibrated && quota.total === 0 ? "— QU" : formatQuotaUnits(quota.total)}${quotaQualifier}${longContextQualifier}${quota.apiEstimateCredits > 0 ? ` · API-основа: ${formatCredits(quota.apiEstimateCredits)}; опора GPT-6 Sol ≈ ${PROVISIONAL_QU_PER_API_CREDIT} QU/cr` : ""}</div>`
      + tokens
      + (descendantCount > 0
        ? `<div data-work-log-turn-own-usage><strong>Свой расход:</strong> ${ownCredits}</div>`
        : "")
      + "</div>",
    prompt ? `<div data-work-log-turn-prompt><strong>Запрос:</strong> ${prompt}</div>` : "",
  ].filter(Boolean).join("");
  const bodyDetails = body ? `<div data-work-log-turn-body>${body}</div>` : "";
  const provider = escapeHtmlAttribute(record?.provider);
  const turnThread = escapeHtmlAttribute(record?.threadId);
  const rootThread = escapeHtmlAttribute(taskThreadId(record));
  const parentThread = escapeHtmlAttribute(record?.parentThreadId);
  const parentTurn = escapeHtmlAttribute(record?.parentTurnId);
  const timingAttributes = elapsedSeconds === null
    ? ""
    : ` data-work-log-turn-duration-seconds="${elapsedSeconds}"`;
  const completedAtAttribute = record?.completedAt
    ? ` data-work-log-turn-completed-at="${escapeHtmlAttribute(record.completedAt)}"`
    : "";
  const creditsAttribute = creditsKnown
    ? ` data-work-log-turn-credits="${escapeHtmlAttribute(String(recordTotal))}"`
    : "";
  const totalCreditsAttribute = treeCreditsKnown
    ? ` data-work-log-turn-total-credits="${escapeHtmlAttribute(String(displayedTotal))}"`
    : "";
  const profile = prepared?.profile ?? turnProfile(record);
  return `<div data-work-log-turn-entry data-work-log-turn-provider="${provider}" `
    + `data-work-log-turn-thread-id="${turnThread}" data-work-log-task-thread-id="${rootThread}" `
    + `data-work-log-turn-parent-thread-id="${parentThread}" data-work-log-turn-parent-turn-id="${parentTurn}" `
    + `data-work-log-turn-depth="${escapeHtmlAttribute(String(depth))}" `
    + `data-work-log-turn-id="${escapeHtmlAttribute(record?.turnId)}" ${profile}`
    + `${timingAttributes}${completedAtAttribute}${creditsAttribute}${totalCreditsAttribute} data-work-log-turn-quota-units="${escapeHtmlAttribute(String(quota.total))}" data-work-log-turn-quota-incomplete="${quota.uncalibrated ? "1" : "0"}">`
    + (prepared ? `<details data-work-log-turn-details data-lazy-turn-id="${prepared.ref}">` : "<details data-work-log-turn-details>")
    + "<summary>"
    + '<span data-work-log-turn-meta>'
    + `<span data-work-log-turn-measure>${formatCompletedAt(record?.completedAt)} — ${credits}</span>`
    + (share ? `<span data-work-log-turn-share>(${share})</span>` : "")
    + "</span>"
    + `<span data-work-log-turn-title>${streamTitle}</span>`
    /* Переключатель субагентов живёт в самой строке хода: отдельная широкая
       кнопка под ней разрывала список и занимала целую строку. */
    + (children
      ? '<button type="button" data-toggle-subagents aria-pressed="false"'
        + ` aria-label="Субагенты (${descendantCount})" title="Субагенты (${descendantCount})">`
        + '<svg data-phosphor-icon="tree-structure" viewBox="0 0 256 256" aria-hidden="true">'
        + '<rect x="32" y="40" width="56" height="48" rx="8" fill="none" stroke="currentColor"'
        + ' stroke-linecap="round" stroke-linejoin="round" stroke-width="18"></rect>'
        + '<rect x="168" y="24" width="56" height="48" rx="8" fill="none" stroke="currentColor"'
        + ' stroke-linecap="round" stroke-linejoin="round" stroke-width="18"></rect>'
        + '<rect x="168" y="168" width="56" height="48" rx="8" fill="none" stroke="currentColor"'
        + ' stroke-linecap="round" stroke-linejoin="round" stroke-width="18"></rect>'
        + '<path d="M88 64h32a16 16 0 0 1 16 16v96a16 16 0 0 0 16 16h16M136 96V64a16 16 0 0 1 16-16h16"'
        + ' fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"'
        + ' stroke-width="18"></path>'
        + `</svg><span data-subagent-count>${descendantCount}</span></button>`
      : "")
    + '<button type="button" data-open-turn aria-label="Открыть ход" title="Открыть ход">'
    // Phosphor arrow-square-out — тот же набор, что у остальных иконок оболочки
    + '<svg data-phosphor-icon="arrow-square-out" viewBox="0 0 256 256" aria-hidden="true">'
    + '<polyline points="216 100 216 40 156 40" fill="none" stroke="currentColor"'
    + ' stroke-linecap="round" stroke-linejoin="round" stroke-width="16"></polyline>'
    + '<line x1="144" y1="112" x2="216" y2="40" fill="none" stroke="currentColor"'
    + ' stroke-linecap="round" stroke-linejoin="round" stroke-width="16"></line>'
    + '<path d="M184,144v64a8,8,0,0,1-8,8H48a8,8,0,0,1-8-8V80a8,8,0,0,1,8-8h64" fill="none"'
    + ' stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="16"></path>'
    + '</svg></button>'
    + "</summary>"
    + (prepared ? '<div data-lazy-turn-content></div></details>' : '<div data-work-log-turn-expanded>'
    + `<div data-work-log-turn-meta-details>${metaDetails}</div>`
    + `<div data-work-log-turn-body-details>${bodyDetails}</div>`
    + "</div></details>")
    + (children
      ? "<details data-work-log-turn-children-details><summary>"
        + `<span data-work-log-turn-children-closed>Показать субагентов (${descendantCount})</span>`
        + '<span data-work-log-turn-children-open>Свернуть субагентов</span>'
        + `</summary><div data-work-log-turn-children>${children}</div></details>`
      : "")
    + "</div>";
}

function recordTimestamp(record) {
  const value = Date.parse(String(record?.completedAt || record?.startedAt || ""));
  return Number.isFinite(value) ? value : 0;
}

function turnTree(records) {
  const nodes = records.map((record, index) => ({
    record,
    index,
    children: [],
    latestAt: recordTimestamp(record),
  }));
  const exact = new Map(nodes.map((node) => [
    `${String(node.record?.threadId ?? "").trim()}\u0000${String(node.record?.turnId ?? "").trim()}`,
    node,
  ]));
  const byThread = new Map();
  for (const node of nodes) {
    const threadId = String(node.record?.threadId ?? "").trim();
    if (!byThread.has(threadId)) byThread.set(threadId, []);
    byThread.get(threadId).push(node);
  }
  const roots = [];
  for (const node of nodes) {
    const parentThreadId = String(node.record?.parentThreadId ?? "").trim();
    const parentTurnId = String(node.record?.parentTurnId ?? "").trim();
    let parent = parentThreadId && parentTurnId
      ? exact.get(`${parentThreadId}\u0000${parentTurnId}`)
      : null;
    if (!parent && parentThreadId) {
      const childStartedAt = Date.parse(String(node.record?.startedAt || node.record?.completedAt || ""));
      const candidates = (byThread.get(parentThreadId) ?? [])
        .filter((candidate) => candidate !== node)
        .map((candidate) => ({
          candidate,
          startedAt: Date.parse(String(candidate.record?.startedAt || candidate.record?.completedAt || "")),
          completedAt: Date.parse(String(candidate.record?.completedAt || candidate.record?.startedAt || "")),
        }))
        .filter(({ startedAt }) => !Number.isFinite(childStartedAt)
          || !Number.isFinite(startedAt)
          || startedAt <= childStartedAt)
        .sort((left, right) => (right.startedAt || 0) - (left.startedAt || 0));
      parent = candidates.find(({ completedAt }) => !Number.isFinite(childStartedAt)
        || !Number.isFinite(completedAt)
        || completedAt >= childStartedAt)?.candidate ?? candidates[0]?.candidate ?? null;
    }
    if (parent) {
      node.parent = parent;
      parent.children.push(node);
    }
    else roots.push(node);
  }
  const reachable = new Set();
  const markReachable = (node) => {
    if (reachable.has(node)) return;
    reachable.add(node);
    for (const child of node.children) markReachable(child);
  };
  for (const root of roots) markReachable(root);
  for (const node of nodes) {
    if (reachable.has(node)) continue;
    if (node.parent) node.parent.children = node.parent.children.filter((child) => child !== node);
    node.parent = null;
    roots.push(node);
    markReachable(node);
  }
  const sortAndMeasure = (node, ancestors = new Set()) => {
    if (ancestors.has(node)) return node.latestAt;
    const nextAncestors = new Set(ancestors).add(node);
    node.children = node.children.filter((child) => !nextAncestors.has(child));
    for (const child of node.children) {
      node.latestAt = Math.max(node.latestAt, sortAndMeasure(child, nextAncestors));
    }
    node.children.sort((left, right) => right.latestAt - left.latestAt || left.index - right.index);
    return node.latestAt;
  };
  for (const root of roots) sortAndMeasure(root);
  roots.sort((left, right) => right.latestAt - left.latestAt || left.index - right.index);
  return roots;
}

function treeNodeCount(node) {
  return 1 + node.children.reduce((total, child) => total + treeNodeCount(child), 0);
}

function treeNodeCredits(node) {
  return recordCredits(node.record)
    + node.children.reduce((total, child) => total + treeNodeCredits(child), 0);
}

function treeNodeCreditsKnown(node) {
  return recordCreditsKnown(node.record)
    || node.children.some((child) => treeNodeCreditsKnown(child));
}

function formatTurnTreeNode(node, taskCredits, depth = 0) {
  const children = node.children
    .map((child) => formatTurnTreeNode(child, taskCredits, depth + 1))
    .join("\n");
  return formatTurnEntry(
    node.record,
    "",
    taskCredits,
    depth,
    children,
    treeNodeCredits(node),
    treeNodeCount(node) - 1,
    treeNodeCreditsKnown(node),
  );
}

function formatTurnTable(records, legacyOutcome = "", legacyFiles = "") {
  const taskCredits = records.reduce(
    (total, record) => total + recordCredits(record),
    0,
  );
  const roots = turnTree(records);
  const turnRows = roots.map((node) => formatTurnTreeNode(node, taskCredits));
  const previousTurnCount = roots.slice(1).reduce(
    (total, node) => total + treeNodeCount(node),
    0,
  );
  const previousTurns = turnRows.length > 1
    ? [
      "<details data-work-log-previous-turns>",
      "<summary>",
      `<span data-work-log-previous-turns-closed>Показать предыдущие ходы (${previousTurnCount})</span>`,
      '<span data-work-log-previous-turns-open>Свернуть</span>',
      "</summary>",
      `<div data-work-log-previous-turn-list>${turnRows.slice(1).join("\n")}</div>`,
      "</details>",
    ].join("")
    : turnRows.length === 1
      ? "<div data-work-log-no-previous-turns>Предыдущих ходов нет.</div>"
      : "";
  const latestTurn = turnRows[0] ?? "";
  const legacy = legacyOutcome
    ? `<div data-work-log-legacy-outcome>${legacyOutcome}</div>`
    : "";
  return [
    "<div data-work-log-turn-table>",
    [latestTurn, previousTurns, legacy].filter(Boolean).join("\n"),
    "</div>",
  ].join("\n");
}

function formatLocalDate(value) {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  const resolved = Number.isNaN(date.getTime()) ? new Date() : date;
  return [
    twoDigits(resolved.getDate()),
    twoDigits(resolved.getMonth() + 1),
    resolved.getFullYear(),
  ].join(".");
}

function recordLocalDate(value) {
  const date = new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? "" : formatLocalDate(date);
}

function escapeHtmlAttribute(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function daySectionRanges(text) {
  const starts = [...String(text ?? "").matchAll(
    /<details\b[^>]*>\s*<summary[^>]*><strong>(\d{2}\.\d{2}\.\d{4})<\/strong>[\s\S]*?<\/summary>/gi,
  )];
  return starts.map((match, index) => ({
    date: match[1],
    start: match.index,
    end: index + 1 < starts.length ? starts[index + 1].index : String(text).length,
  }));
}

function topLevelElements(source, tagName) {
  const text = String(source ?? "");
  const tag = String(tagName).replace(/[^a-z0-9]/gi, "");
  const pattern = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
  const ranges = [];
  let depth = 0;
  let start = -1;
  for (const match of text.matchAll(pattern)) {
    const closing = /^<\//.test(match[0]);
    if (!closing) {
      if (depth === 0) start = match.index;
      depth += 1;
      continue;
    }
    if (depth <= 0) continue;
    depth -= 1;
    if (depth === 0 && start >= 0) {
      const end = match.index + match[0].length;
      ranges.push({ start, end, text: text.slice(start, end) });
      start = -1;
    }
  }
  return ranges;
}

function nestedElements(source, tagName) {
  const text = String(source ?? "");
  const tag = String(tagName).replace(/[^a-z0-9]/gi, "");
  const pattern = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
  const stack = [];
  const ranges = [];
  for (const match of text.matchAll(pattern)) {
    const closing = /^<\//.test(match[0]);
    if (!closing) {
      stack.push({ start: match.index, opening: match[0] });
      continue;
    }
    const started = stack.pop();
    if (!started) continue;
    const end = match.index + match[0].length;
    ranges.push({
      start: started.start,
      end,
      opening: started.opening,
      text: text.slice(started.start, end),
    });
  }
  return ranges.sort((left, right) => left.start - right.start);
}

function hasBareAttribute(opening, name) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\s${escaped}(?:\\s|=|>)`, "i").test(String(opening ?? ""));
}

function workLogTaskRows(source) {
  const divRows = nestedElements(source, "div")
    .filter((element) => hasBareAttribute(element.opening, "data-work-log-row"));
  if (divRows.length) return divRows;
  return topLevelElements(source, "tr")
    .filter((element) => topLevelElements(element.text, "td").length >= 2)
    .map((element) => ({
      ...element,
      opening: element.text.match(/^<tr\b[^>]*>/i)?.[0] ?? "<tr>",
    }));
}

function workLogRowCells(row) {
  const divCells = nestedElements(row, "div")
    .filter((element) => (
      hasBareAttribute(element.opening, "data-work-log-task-cell")
      || hasBareAttribute(element.opening, "data-work-log-turn-list")
    ));
  if (divCells.length >= 2) return divCells;
  return topLevelElements(row, "td").map((element) => ({
    ...element,
    opening: element.text.match(/^<td\b[^>]*>/i)?.[0] ?? "<td>",
  }));
}

function layoutContainer(content, { workspaceHierarchy = false } = {}) {
  return [
    "<div data-work-log-table>",
    `<div data-work-log-header><strong>${workspaceHierarchy ? "Workspace" : "Поток"}</strong><strong>Ходы</strong></div>`,
    `<div data-work-log-body>${content}</div>`,
    "</div>",
  ].join("\n");
}

function insertTaskRow(section, row) {
  const body = nestedElements(section, "div")
    .find((element) => hasBareAttribute(element.opening, "data-work-log-body"));
  if (body) {
    const insertion = body.end - "</div>".length;
    return `${section.slice(0, insertion)}${row}\n${section.slice(insertion)}`;
  }
  const tbodyEnd = section.lastIndexOf("</tbody>");
  if (tbodyEnd < 0) throw new Error("WORK_LOG day has no task container");
  return `${section.slice(0, tbodyEnd)}${row}\n${section.slice(tbodyEnd)}`;
}

function appendMarkerToRow(row, workLogId) {
  const cells = workLogRowCells(row);
  if (cells.length < 2) throw new Error("WORK_LOG task row must contain task and turn cells");
  const usage = nestedElements(cells[0].text, "div")
    .find((element) => hasBareAttribute(element.opening, "data-work-log-usage"));
  const usageCell = cells.length >= 3 ? cells[2] : cells[0];
  const marker = `<span data-usage-id="${workLogId}" hidden>${workLogId}</span>`;
  if (usage) {
    const updatedUsage = usage.text.replace(/<\/div>$/i, `\n${marker}</div>`);
    const updatedCell = `${cells[0].text.slice(0, usage.start)}${updatedUsage}${
      cells[0].text.slice(usage.end)
    }`;
    return `${row.slice(0, cells[0].start)}${updatedCell}${row.slice(cells[0].end)}`;
  }
  const closing = /^<div\b/i.test(usageCell.text) ? "</div>" : "</td>";
  const updatedCell = usageCell.text.replace(
    new RegExp(`${closing.replace("/", "\\/")}$`, "i"),
    `\n${marker}${closing}`,
  );
  return `${row.slice(0, usageCell.start)}${updatedCell}${row.slice(usageCell.end)}`;
}

function taskCell({ provider = "codex", threadId, taskTitle }) {
  const normalizedProvider = String(provider).trim().toLowerCase() || "codex";
  const escapedThreadId = escapeHtmlAttribute(threadId);
  const label = `${normalizedProvider === "claude" ? "Claude" : "Codex"} - ${
    escapeHtmlText(String(taskTitle ?? "").trim() || "Без названия")
  }`;
  return `<button type="button" data-open-task data-provider="${
    escapeHtmlAttribute(normalizedProvider)
  }" data-thread-id="${escapedThreadId}">${label}</button>`;
}

function taskRow({ provider = "codex", threadId, taskTitle, workLogId = null }) {
  const normalizedProvider = String(provider).trim().toLowerCase() || "codex";
  const escapedThreadId = escapeHtmlAttribute(threadId);
  const escapedProvider = escapeHtmlAttribute(normalizedProvider);
  const marker = workLogId
    ? `<span data-usage-id="${workLogId}" hidden>${workLogId}</span>`
    : "";
  return [
    `<div data-work-log-row data-work-log-provider="${escapedProvider}" data-work-log-thread-id="${escapedThreadId}">`,
    '<div data-work-log-task-cell>',
    `<div data-work-log-task-content>${taskCell({ provider: normalizedProvider, threadId, taskTitle })}</div>`,
    `<div data-work-log-usage>${marker}</div>`,
    "</div>",
    "<div data-work-log-turn-list></div>",
    "</div>",
  ].join("\n");
}

function workLogDaySection(date, row, open = false) {
  return [
    `<details${open ? " open" : ""}>`,
    `<summary><strong>${date}</strong></summary>`,
    layoutContainer(row),
    "</details>",
  ].join("\n");
}

function attachAutomaticMarker(workLogText, {
  provider = "codex",
  threadId,
  workLogId,
  taskTitle = "Автоматически учтённые ходы",
  completedAt,
}) {
  const text = String(workLogText ?? "");
  const date = formatLocalDate(completedAt);
  const range = daySectionRanges(text).find((item) => item.date === date);
  if (!range) {
    const section = workLogDaySection(
      date,
      taskRow({ provider, threadId, taskTitle, workLogId }),
      date === formatLocalDate(new Date()),
    );
    const first = daySectionRanges(text)[0];
    const insertion = first?.start ?? text.length;
    return {
      text: `${text.slice(0, insertion)}${section}\n\n${text.slice(insertion)}`,
      target: "fallback-new-day",
    };
  }

  const section = text.slice(range.start, range.end);
  const escapedThreadId = escapeHtmlAttribute(threadId);
  const rows = workLogTaskRows(section);
  const linkedRows = rows
    .filter((match) => (
      !/\bdata-work-log-thread-id=/i.test(match.text)
      && match.text.includes(`href="vscode://openai.chatgpt/local/${escapedThreadId}"`)
    ));
  const fallback = rows
    .find((match) => match.text.includes(`data-work-log-thread-id="${escapedThreadId}"`));
  const target = linkedRows.length === 1 ? linkedRows[0] : fallback;

  let updatedSection;
  let targetKind;
  if (target) {
    const updatedRow = appendMarkerToRow(target.text, workLogId);
    updatedSection = `${section.slice(0, target.start)}${updatedRow}${section.slice(target.end)}`;
    targetKind = linkedRows.length === 1 ? "exact-thread-row" : "fallback-existing";
  } else {
    const row = taskRow({ provider, threadId, taskTitle, workLogId });
    updatedSection = insertTaskRow(section, row);
    targetKind = linkedRows.length > 1 ? "fallback-ambiguous" : "fallback-missing";
  }
  return {
    text: `${text.slice(0, range.start)}${updatedSection}${text.slice(range.end)}`,
    target: targetKind,
  };
}

function usageIds(source) {
  return [...source.matchAll(/data-usage-id=["']([^"']+)["']/gi)]
    .map((match) => normalizeWorkLogId(match[1]));
}

function changedFilesContent(source) {
  const text = String(source ?? "");
  return text.match(
    /<div\b[^>]*data-work-log-legacy-files[^>]*>([\s\S]*?)<\/div>/iu,
  )?.[1]?.trim() ?? text.match(
    /<div\b[^>]*data-work-log-migrated-files[^>]*>([\s\S]*?)<\/div>/iu,
  )?.[1]?.trim() ?? text.match(
    /<details\b[^>]*>\s*<summary\b[^>]*>\s*Изменённые файлы\s*<\/summary>([\s\S]*?)<\/details>/iu,
  )?.[1]?.trim() ?? "";
}

function legacyOutcome(source) {
  const projected = String(source ?? "").match(
    /<div\b[^>]*data-work-log-legacy-outcome[^>]*>([\s\S]*?)<\/div>/iu,
  )?.[1]?.trim();
  if (projected?.replace(/<[^>]+>/gu, "").trim()) return projected;
  const explicit = String(source ?? "").match(
    /<tr\b[^>]*data-work-log-legacy-outcome[^>]*>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/iu,
  )?.[1]?.trim();
  if (explicit?.replace(/<[^>]+>/gu, "").trim()) return explicit;
  const restored = String(source ?? "").match(
    /<div\b[^>]*data-work-log-restored-outcome[^>]*>([\s\S]*?)<\/div>/iu,
  )?.[1]?.trim();
  if (restored) return restored;
  if (/<(?:table|div)\b[^>]*data-work-log-turn-table/iu.test(source)) return "";
  const cell = String(source ?? "")
    .replace(/^<td\b[^>]*>/i, "")
    .replace(/<\/td>$/i, "")
    .replace(/<table\b[^>]*data-work-log-turn-table[^>]*>[\s\S]*?<\/table>/giu, "")
    .replace(/<div\b[^>]*data-work-log-turn[^>]*>[\s\S]*?<\/div>/giu, "")
    .replace(/<div\b[^>]*data-work-log-legacy-files[^>]*>[\s\S]*?<\/div>/giu, "")
    .replace(/<details\b[^>]*>\s*<summary\b[^>]*>\s*Изменённые файлы\s*<\/summary>[\s\S]*?<\/details>/giu, "")
    .trim();
  return cell;
}

function taskCellKey(source) {
  return taskCellContent(source)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cellInner(source) {
  return String(source ?? "")
    .replace(/^<(?:td|div)\b[^>]*>/i, "")
    .replace(/<\/(?:td|div)>$/i, "")
    .trim();
}

function taskCellContent(source) {
  const text = String(source ?? "");
  const explicit = text.match(
    /<div\b[^>]*data-work-log-task-content[^>]*>([\s\S]*?)<\/div>/iu,
  )?.[1]?.trim();
  if (explicit) return explicit;
  return cellInner(text)
    .replace(/<div\b[^>]*data-work-log-usage[^>]*>[\s\S]*?<\/div>/giu, "")
    .replace(/<span\b[^>]*data-usage-id[^>]*>[\s\S]*?<\/span>/giu, "")
    .trim();
}

export function restoreLegacyOutcomes(workLogText, previousWorkLogText) {
  const outcomes = new Map();
  for (const range of daySectionRanges(previousWorkLogText)) {
    const section = String(previousWorkLogText).slice(range.start, range.end);
    for (const row of workLogTaskRows(section)) {
      const cells = workLogRowCells(row.text);
      if (cells.length < 2) continue;
      const outcome = cellInner(cells[1].text)
        .replace(/<details\b[^>]*>\s*<summary\b[^>]*>\s*Изменённые файлы\s*<\/summary>[\s\S]*?<\/details>/giu, "")
        .trim();
      if (!outcome) continue;
      outcomes.set(`${range.date}\0${taskCellKey(cells[0].text)}`, outcome);
    }
  }
  let updated = String(workLogText ?? "");
  for (const range of daySectionRanges(updated).reverse()) {
    let section = updated.slice(range.start, range.end);
    for (const row of workLogTaskRows(section).reverse()) {
      const cells = workLogRowCells(row.text);
      if (cells.length < 2 || legacyOutcome(cells[1].text)) continue;
      const outcome = outcomes.get(`${range.date}\0${taskCellKey(cells[0].text)}`);
      if (!outcome) continue;
      const closing = /^<div\b/i.test(cells[1].text) ? "</div>" : "</td>";
      const replacementCell = cells[1].text.replace(
        new RegExp(`${closing.replace("/", "\\/")}$`, "i"),
        `\n<div data-work-log-restored-outcome>${outcome}</div>${closing}`,
      );
      const replacementRow = `${row.text.slice(0, cells[1].start)}${replacementCell}`
        + row.text.slice(cells[1].end);
      section = `${section.slice(0, row.start)}${replacementRow}${section.slice(row.end)}`;
    }
    updated = `${updated.slice(0, range.start)}${section}${updated.slice(range.end)}`;
  }
  return updated;
}

function rowIdentity(row) {
  const opening = String(row).match(/^<(?:tr|div)\b[^>]*>/i)?.[0] ?? "";
  const provider = opening.match(/\bdata-work-log-provider=["']([^"']+)["']/i)?.[1]?.trim().toLowerCase();
  const threadId = opening.match(/\bdata-work-log-thread-id=["']([^"']+)["']/i)?.[1]?.trim();
  return provider && threadId ? { provider, threadId } : null;
}

function linkedThreadId(row) {
  return String(row).match(/href=["']vscode:\/\/openai\.chatgpt\/local\/([^"']+)["']/i)?.[1] ?? "";
}

function withRowIdentity(row, { provider, threadId }) {
  if (rowIdentity(row)) return row;
  return String(row).replace(
    /^<(tr|div)\b([^>]*)>/i,
    `<$1 data-work-log-provider="${escapeHtmlAttribute(provider)}" data-work-log-thread-id="${
      escapeHtmlAttribute(threadId)
    }"$2>`,
  );
}

function turnProjectionIndex(turns) {
  const recordsByDate = new Map();
  const automaticByIdentity = new Map();
  for (const record of Object.values(turns)) {
    if (record?.serviceUsageKind) continue;
    const date = recordLocalDate(record.completedAt);
    if (!date) continue;
    const datedRecords = recordsByDate.get(date) ?? [];
    datedRecords.push(record);
    recordsByDate.set(date, datedRecords);
    const provider = String(record.provider ?? "").trim().toLowerCase();
    const threadId = taskThreadId(record);
    if (!provider || !record.threadId || !threadId) continue;
    const key = `${date}\0${provider}\0${threadId}`;
    const automaticRecords = automaticByIdentity.get(key) ?? [];
    automaticRecords.push(record);
    automaticByIdentity.set(key, automaticRecords);
  }
  return { recordsByDate, automaticByIdentity };
}

function unclaimedAutomaticRecords(records, claimedWorkLogIds) {
  return (records ?? []).filter((record) => (
    !record.workLogId || !claimedWorkLogIds.has(record.workLogId)
  ));
}

function automaticRecordsForDay(index, date, claimedWorkLogIds = new Set()) {
  const records = [];
  const prefix = `${date}\0`;
  for (const [key, values] of index.automaticByIdentity) {
    if (key.startsWith(prefix)) records.push(...values);
  }
  return unclaimedAutomaticRecords(records, claimedWorkLogIds);
}

function automaticRecordsForIdentity(index, date, identity, claimedWorkLogIds = new Set()) {
  const key = `${date}\0${identity.provider}\0${identity.threadId}`;
  return unclaimedAutomaticRecords(index.automaticByIdentity.get(key), claimedWorkLogIds);
}

export function taskThreadId(record) {
  return String(record?.taskThreadId ?? record?.threadId ?? "").trim();
}

/* Workspace/Stream is durable Hub metadata rather than a ledger field.  A
   completed record must remain replayable from rollout alone, therefore the
   projection asks the catalog for the current root Thread binding and never
   persists a copied workspace id into record_json. */
function workspaceResolutionForRecord(record, workspaceResolver) {
  if (typeof workspaceResolver !== "function") return null;
  const provider = String(record?.provider ?? "").trim().toLowerCase();
  const threadId = taskThreadId(record);
  if (!provider || !threadId) return null;
  try {
    const resolved = workspaceResolver({
      provider,
      threadId,
      projectRoot: normalizeProjectRoot(record?.projectRoot),
    });
    if (!resolved?.workspaceId || !resolved?.streamId) return null;
    return {
      workspaceId: String(resolved.workspaceId),
      workspaceName: String(resolved.workspaceName ?? "Other"),
      workspaceKind: String(resolved.workspaceKind ?? "user"),
      streamId: String(resolved.streamId),
      streamName: resolved.streamName == null ? null : String(resolved.streamName),
      streamOrdinal: Math.max(1, Number(resolved.streamOrdinal) || 1),
      streamDisplayName: String(resolved.streamDisplayName ?? ""),
    };
  } catch {
    // A deleted or still-unmigrated Thread must not prevent its historical
    // journal entry from rendering.  It falls back to the legacy Thread row.
    return null;
  }
}

function workspaceResolutionForRecords(records, workspaceResolver) {
  for (const record of records ?? []) {
    const resolved = workspaceResolutionForRecord(record, workspaceResolver);
    if (resolved) return resolved;
  }
  return null;
}

function workspaceGroupKey(resolution, record) {
  if (resolution?.workspaceId) return `workspace\0${resolution.workspaceId}`;
  return `thread\0${String(record?.provider ?? "").toLowerCase()}\0${taskThreadId(record)}`;
}

function streamGroupKey(resolution, record) {
  if (resolution?.streamId) return `stream\0${resolution.streamId}`;
  return `thread\0${String(record?.provider ?? "").toLowerCase()}\0${taskThreadId(record)}`;
}

/* This is also used by usage history and search.  The default is Workspace
   aggregation whenever a WorkspaceCatalogStore resolver is available; stream
   detail remains explicit and does not require parsing rendered HTML. */
export function groupWorkLogUsageByWorkspace(turns = {}, {
  workspaceResolver = null,
  includeClaudeUsage = true,
} = {}) {
  const workspaces = new Map();
  for (const record of Object.values(turns ?? {})) {
    if (!record || typeof record !== "object") continue;
    if (!includeClaudeUsage && String(record.provider).toLowerCase() === "claude") continue;
    const resolution = workspaceResolutionForRecord(record, workspaceResolver);
    const workspaceKey = workspaceGroupKey(resolution, record);
    const streamKey = streamGroupKey(resolution, record);
    const workspace = workspaces.get(workspaceKey) ?? {
      id: resolution?.workspaceId ?? null,
      name: resolution?.workspaceName || String(record.taskTitle ?? "Без названия"),
      kind: resolution?.workspaceKind ?? "legacy",
      streams: new Map(),
      creditBreakdown: emptyCreditBreakdown(),
      latestCompletedAtMs: 0,
    };
    const stream = workspace.streams.get(streamKey) ?? {
      id: resolution?.streamId ?? null,
      name: resolution?.streamName ?? null,
      ordinal: resolution?.streamOrdinal ?? 1,
      displayName: resolution?.streamDisplayName ?? "",
      records: [],
      creditBreakdown: emptyCreditBreakdown(),
      latestCompletedAtMs: 0,
    };
    const breakdown = recordCreditBreakdown(record);
    const completedAtMs = Date.parse(record.completedAt ?? record.startedAt ?? "") || 0;
    stream.records.push(record);
    stream.creditBreakdown = addCreditBreakdown(stream.creditBreakdown, breakdown);
    stream.latestCompletedAtMs = Math.max(stream.latestCompletedAtMs, completedAtMs);
    workspace.streams.set(streamKey, stream);
    workspace.creditBreakdown = addCreditBreakdown(workspace.creditBreakdown, breakdown);
    workspace.latestCompletedAtMs = Math.max(workspace.latestCompletedAtMs, completedAtMs);
    workspaces.set(workspaceKey, workspace);
  }
  return [...workspaces.values()]
    .map((workspace) => ({
      ...workspace,
      credits: workspace.creditBreakdown.total,
      streams: [...workspace.streams.values()]
        .map((stream) => ({ ...stream, credits: stream.creditBreakdown.total }))
        .sort((left, right) => right.latestCompletedAtMs - left.latestCompletedAtMs
          || left.ordinal - right.ordinal),
    }))
    .sort((left, right) => right.latestCompletedAtMs - left.latestCompletedAtMs || left.name.localeCompare(right.name));
}

function normalizedSearchTerm(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("ru-RU")
    .replace(/\s+/gu, " ")
    .trim();
}

function searchDateValues(record) {
  const values = [];
  for (const source of [record?.startedAt, record?.completedAt]) {
    const text = String(source ?? "").trim();
    if (!text) continue;
    values.push(text);
    const date = new Date(text);
    if (Number.isFinite(date.getTime())) {
      values.push(
        date.toLocaleDateString("ru-RU"),
        date.toLocaleString("ru-RU"),
      );
    }
  }
  return values.join(" ");
}

function compactSearchSnippet(value, terms, limit = 180) {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  if (!text || text.length <= limit) return text;
  const normalized = normalizedSearchTerm(text);
  const first = terms
    .map((term) => normalized.indexOf(term))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0] ?? 0;
  const start = Math.max(0, Math.min(first - Math.floor(limit / 3), text.length - limit));
  const end = Math.min(text.length, start + limit);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

export function searchWorkLogRecords(turns = {}, query, {
  limit = 60,
  perTask = 3,
  projectRoots = [],
  workspaceResolver = null,
  isBackgroundThread = () => false,
} = {}) {
  const normalizedQuery = normalizedSearchTerm(query).slice(0, 200);
  const terms = normalizedQuery.split(" ").filter(Boolean);
  if (!terms.length) return [];
  const roots = projectRoots
    .map((root) => normalizeProjectRoot(root))
    .filter(Boolean);
  const groups = new Map();
  for (const record of Object.values(turns ?? {})) {
    if (record?.serviceUsageKind) continue;
    if (!record || typeof record !== "object") continue;
    if (isBackgroundThread(record)) continue;
    if (roots.length && !roots.some((root) => sameProjectRoot(root, record.projectRoot))) continue;
    const fields = [
      ["Поток", record.taskTitle],
      ["Ход", record.title],
      ["Запрос", record.prompt],
      ["Ответ", record.body ?? record.text],
      ["Файлы", Array.isArray(record.changedFiles) ? record.changedFiles.join(" · ") : ""],
      ["Дата", searchDateValues(record)],
    ].map(([label, value]) => ({
      label,
      value: String(value ?? ""),
      normalized: normalizedSearchTerm(value),
    }));
    const haystack = fields.map((field) => field.normalized).join("\n");
    if (!terms.every((term) => haystack.includes(term))) continue;
    const matched = fields.find((field) => terms.some((term) => field.normalized.includes(term)))
      ?? fields[0];
    const rootThreadId = taskThreadId(record);
    if (!rootThreadId) continue;
    const workspace = workspaceResolutionForRecord(record, workspaceResolver);
    const key = `${record.provider}\0${rootThreadId}\0${normalizeProjectRoot(record.projectRoot)}`;
    const completedAtMs = Date.parse(record.completedAt ?? record.startedAt ?? "") || 0;
    const group = groups.get(key) ?? {
      provider: String(record.provider ?? "codex"),
      threadId: rootThreadId,
      projectRoot: normalizeProjectRoot(record.projectRoot),
      taskTitle: String(record.taskTitle ?? "").trim(),
      workspaceId: workspace?.workspaceId ?? null,
      workspaceName: workspace?.workspaceName ?? null,
      streamId: workspace?.streamId ?? null,
      streamName: workspace?.streamName ?? null,
      streamDisplayName: workspace?.streamDisplayName ?? null,
      latestAt: "",
      latestAtMs: 0,
      matches: [],
    };
    if (completedAtMs >= group.latestAtMs) {
      group.latestAtMs = completedAtMs;
      group.latestAt = String(record.completedAt ?? record.startedAt ?? "");
      if (record.taskTitle) group.taskTitle = String(record.taskTitle).trim();
    }
    group.matches.push({
      turnId: String(record.turnId ?? ""),
      turnThreadId: String(record.threadId ?? rootThreadId),
      field: matched.label,
      snippet: compactSearchSnippet(matched.value, terms),
      completedAt: String(record.completedAt ?? ""),
    });
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      matches: group.matches
        .sort((left, right) => (
          (Date.parse(right.completedAt) || 0) - (Date.parse(left.completedAt) || 0)
        ))
        .slice(0, Math.max(1, Math.min(Number(perTask) || 3, 10))),
    }))
    .sort((left, right) => right.latestAtMs - left.latestAtMs)
    .slice(0, Math.max(1, Math.min(Number(limit) || 60, 200)))
    .map(({ latestAtMs: _latestAtMs, ...group }) => group);
}

function ensureCanonicalRows(section, date, turnIndex) {
  let updated = String(section);
  const groups = new Map();
  const claimedWorkLogIds = new Set(usageIds(updated));
  for (const record of automaticRecordsForDay(turnIndex, date, claimedWorkLogIds)) {
    const key = `${record.provider}\0${taskThreadId(record)}`;
    const values = groups.get(key) ?? [];
    values.push(record);
    groups.set(key, values);
  }
  for (const [key, records] of groups) {
    const [provider, threadId] = key.split("\0");
    const rows = workLogTaskRows(updated);
    if (rows.some((row) => {
      const identity = rowIdentity(row.text);
      return identity?.provider === provider && identity.threadId === threadId;
    })) continue;
    const linked = provider === "codex"
      ? rows.filter((row) => linkedThreadId(row.text) === threadId)
      : [];
    if (linked.length === 1) {
      const target = linked[0];
      const replacement = withRowIdentity(target.text, { provider, threadId });
      updated = `${updated.slice(0, target.start)}${replacement}${updated.slice(target.end)}`;
      continue;
    }
    const latest = [...records].sort(
      (left, right) => (Date.parse(left.completedAt) || 0) - (Date.parse(right.completedAt) || 0),
    ).at(-1);
    const row = taskRow({
      provider,
      threadId,
      taskTitle: latest?.taskTitle,
    });
    updated = insertTaskRow(updated, row);
  }
  const rows = workLogTaskRows(updated);
  const linkedRows = new Map();
  for (const row of rows) {
    if (rowIdentity(row.text)) continue;
    const threadId = linkedThreadId(row.text);
    if (!threadId) continue;
    const values = linkedRows.get(threadId) ?? [];
    values.push(row);
    linkedRows.set(threadId, values);
  }
  const datedTurns = turnIndex.recordsByDate.get(date) ?? [];
  const identityTargets = [];
  for (const [threadId, matches] of linkedRows) {
    if (matches.length !== 1) continue;
    if (!datedTurns.some((record) => (
      record.provider === "codex" && taskThreadId(record) === threadId
    ))) {
      continue;
    }
    identityTargets.push({ target: matches[0], threadId });
  }
  for (const { target, threadId } of identityTargets.sort(
    (left, right) => right.target.start - left.target.start,
  )) {
    const replacement = withRowIdentity(target.text, { provider: "codex", threadId });
    updated = `${updated.slice(0, target.start)}${replacement}${updated.slice(target.end)}`;
  }
  return updated;
}

function replaceProjectedCells(
  row,
  usageContent,
  records,
  workspace = null,
  taskContentOverride = null,
) {
  const cells = workLogRowCells(row);
  if (cells.length < 2) return row;
  const turnCell = cells.find(
    (cell) => hasBareAttribute(cell.opening, "data-work-log-turn-list"),
  ) ?? cells[1];
  const changedFiles = changedFilesContent(turnCell.text);
  const outcome = legacyOutcome(turnCell.text);
  const turnTable = records.length || outcome
    ? formatTurnTable(records, outcome, changedFiles)
    : "";
  const turnList = turnTable || (
    changedFiles ? `<div data-work-log-legacy-files>${changedFiles}</div>` : ""
  );
  const identity = rowIdentity(row);
  const latest = [...records].sort(
    (left, right) => (Date.parse(left.completedAt) || 0) - (Date.parse(right.completedAt) || 0),
  ).at(-1);
  const task = taskContentOverride ?? (
    identity && latest?.taskTitle
      ? taskCell({ ...identity, taskTitle: latest.taskTitle })
      : taskCellContent(cells[0].text)
  );
  const attributes = identity
    ? ` data-work-log-provider="${escapeHtmlAttribute(identity.provider)}"`
      + ` data-work-log-thread-id="${escapeHtmlAttribute(identity.threadId)}"`
    : "";
  const hierarchyAttributes = workspace
    ? ` data-work-log-workspace-id="${escapeHtmlAttribute(workspace.workspaceId)}"`
      + (workspace.streamId
        ? ` data-work-log-stream-id="${escapeHtmlAttribute(workspace.streamId)}"`
        : "")
    : "";
  return `<div data-work-log-row${attributes}${hierarchyAttributes}>\n`
    + '<div data-work-log-task-cell>'
    + `<div data-work-log-task-content>${task}</div>`
    + `<div data-work-log-usage>${usageContent}</div></div>\n`
    + `<div data-work-log-turn-list>${turnList}</div>\n</div>`;
}

function formatWorkspaceRows(rows, dayCredits, dayElapsedSeconds, workspaceResolver) {
  if (typeof workspaceResolver !== "function") return rows.map((row) => row.html).join("\n");
  const groups = new Map();
  for (const row of rows) {
    const workspace = row.workspace ?? null;
    const key = workspace?.workspaceId ?? `legacy:${row.sourceIndex}`;
    const group = groups.get(key) ?? {
      workspace,
      rows: [],
      creditBreakdown: emptyCreditBreakdown(),
      quota: sumRecordQuota([]),
      elapsedSeconds: 0,
      latestCompletedAt: 0,
    };
    group.rows.push(row);
    group.creditBreakdown = addCreditBreakdown(group.creditBreakdown, row.creditBreakdown);
    for (const field of ["input", "cache", "cacheWrite", "output", "total", "apiEstimateCredits", "uncalibratedCount"]) {
      group.quota[field] += row.quota[field];
    }
    group.elapsedSeconds += row.elapsedSeconds;
    group.latestCompletedAt = Math.max(group.latestCompletedAt, row.latestCompletedAt);
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort((left, right) => right.latestCompletedAt - left.latestCompletedAt)
    .map((group) => {
      if (!group.workspace) return group.rows.map((row) => row.html).join("\n");
      const streams = new Map();
      for (const row of group.rows) {
        const streamKey = row.workspace.streamId;
        const stream = streams.get(streamKey) ?? { workspace: row.workspace, rows: [] };
        stream.rows.push(row);
        streams.set(streamKey, stream);
      }
      const orderedStreams = [...streams.values()].sort((left, right) => (
        Math.max(...right.rows.map((row) => row.latestCompletedAt))
          - Math.max(...left.rows.map((row) => row.latestCompletedAt))
        || left.workspace.streamOrdinal - right.workspace.streamOrdinal
      ));
      const streamHtml = orderedStreams.map((stream) => {
        const label = stream.workspace.streamDisplayName
          || `Stream ${stream.workspace.streamOrdinal}`;
        const rowsByRecency = [...stream.rows].sort(
          (left, right) => right.latestCompletedAt - left.latestCompletedAt,
        );
        const representative = rowsByRecency[0];
        const identity = representative.identity;
        const taskContent = identity
          ? `<button type="button" data-open-task data-provider="${
            escapeHtmlAttribute(identity.provider)
          }" data-thread-id="${escapeHtmlAttribute(identity.threadId)}">${
            escapeHtmlText(label)
          }</button>`
          : escapeHtmlText(label);
        const groupedTaskLabel = taskDisplayTitle(stream.workspace, label);
        const groupedTaskContent = identity
          ? `<button type="button" data-open-task data-provider="${
            escapeHtmlAttribute(identity.provider)
          }" data-thread-id="${escapeHtmlAttribute(identity.threadId)}">${
            escapeHtmlText(groupedTaskLabel)
          }</button>`
          : escapeHtmlText(groupedTaskLabel);
        const records = [];
        const seenRecords = new Set();
        for (const row of rowsByRecency) {
          for (const record of row.recorded) {
            const key = `${record.provider}\0${record.threadId}\0${record.turnId}`;
            if (seenRecords.has(key)) continue;
            seenRecords.add(key);
            records.push({ ...record, workLogStreamDisplayName: label });
          }
        }
        records.sort(
          (left, right) => (Date.parse(right.completedAt) || 0) - (Date.parse(left.completedAt) || 0),
        );
        const breakdown = stream.rows.reduce(
          (total, row) => addCreditBreakdown(total, row.creditBreakdown),
          emptyCreditBreakdown(),
        );
        const streamQuota = sumRecordQuota(records);
        const markers = [...new Set(stream.rows.flatMap((row) => row.ids))]
          .map((id) => `<span data-usage-id="${id}" hidden></span>`)
          .join("\n");
        const streamElapsedSeconds = stream.rows.reduce(
          (total, row) => total + (Number(row.elapsedSeconds) || 0),
          0,
        );
        const streamUsage = breakdown.total > 0 || streamElapsedSeconds > 0
          ? formatStreamUsage(breakdown, dayCredits, streamElapsedSeconds, dayElapsedSeconds, streamQuota)
          : "";
        const rowHtml = replaceProjectedCells(
          representative.match.text,
          markers,
          records,
          stream.workspace,
          groupedTaskContent,
        );
        return `<details data-work-log-stream data-work-log-stream-id="${
          escapeHtmlAttribute(stream.workspace.streamId)
        }"${identity ? ` data-work-log-provider="${escapeHtmlAttribute(identity.provider)}"` : ""}`
          + ` open><summary data-work-log-stream-summary><span data-work-log-stream-title>${
            taskContent
          }</span>${streamUsage}</summary>`
          + `<div data-work-log-stream-turns>${rowHtml}</div></details>`;
      }).join("\n");
      const usage = group.creditBreakdown.total > 0
        ? formatWorkspaceUsage(group.creditBreakdown, dayCredits, group.quota)
        : "";
      const workspaceUsage = usage
        ? `<span data-work-log-workspace-usage>${usage}</span>`
        : "";
      const collapsedWorkspaceUsage = group.creditBreakdown.total > 0 || group.elapsedSeconds > 0
        ? `<div data-work-log-collapsed-workspace-usage hidden>${
          formatCollapsedWorkspaceUsage(
            group.creditBreakdown,
            dayCredits,
            group.elapsedSeconds,
            dayElapsedSeconds,
            group.quota,
          )
        }</div>`
        : "";
      return `<details data-work-log-workspace data-work-log-workspace-id="${
        escapeHtmlAttribute(group.workspace.workspaceId)
      }" data-work-log-workspace-kind="${escapeHtmlAttribute(group.workspace.workspaceKind)}"`
        + ` data-work-log-stream-count="${orderedStreams.length}" open>`
        + `<summary data-work-log-workspace-header><strong>${
          escapeHtmlText(group.workspace.workspaceName)
        }</strong>${workspaceUsage}</summary>`
        + `${collapsedWorkspaceUsage}`
        + `<div data-work-log-workspace-streams>${streamHtml}</div></details>`;
    }).join("\n");
}

function projectDaySection(
  section,
  date,
  turnIndex,
  recordsById,
  open,
  includeClaudeUsage,
  workspaceResolver,
  isBackgroundThread,
) {
  const hiddenRows = workLogTaskRows(section).filter(({ text }) => {
    const linked = linkedThreadId(text);
    const identity = rowIdentity(text) ?? (linked && { provider: "codex", threadId: linked });
    const records = usageIds(text).map(id => recordsById.get(id)).filter(Boolean);
    return Boolean(identity && isBackgroundThread(identity))
      || (records.length > 0 && records.every(isBackgroundThread));
  });
  let visibleSection = section;
  for (const row of hiddenRows.reverse()) {
    visibleSection = visibleSection.slice(0, row.start) + visibleSection.slice(row.end);
  }
  const canonicalSection = ensureCanonicalRows(visibleSection, date, turnIndex);
  const claimedWorkLogIds = new Set(usageIds(canonicalSection));
  const rows = workLogTaskRows(canonicalSection)
    .map((match, sourceIndex) => {
      const ids = [...new Set(usageIds(match.text))];
      const identity = rowIdentity(match.text);
      const legacyRecords = ids.map((id) => recordsById.get(id)).filter(record => record && !isBackgroundThread(record));
      const automaticRecords = identity
        ? automaticRecordsForIdentity(turnIndex, date, identity, claimedWorkLogIds)
        : [];
      const seen = new Set();
      const recorded = [...legacyRecords, ...automaticRecords].filter((record) => {
        const key = `${record.provider}\0${record.threadId}\0${record.turnId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const usageRecords = includeClaudeUsage
        ? recorded
        : recorded.filter((record) => record.provider !== "claude");
      const creditBreakdown = usageRecords.reduce(
        (total, record) => addCreditBreakdown(total, recordCreditBreakdown(record)),
        emptyCreditBreakdown(),
      );
      const quota = sumRecordQuota(usageRecords);
      const cells = workLogRowCells(match.text);
      const turnCell = cells.find(
        (cell) => hasBareAttribute(cell.opening, "data-work-log-turn-list"),
      ) ?? cells[1];
      return {
        match,
        sourceIndex,
        ids,
        recorded,
        creditBreakdown,
        quota,
        credits: creditBreakdown.total,
        elapsedSeconds: recordsDurationSeconds(recorded),
        latestCompletedAt: recorded.reduce(
          (latest, record) => Math.max(latest, Date.parse(record.completedAt) || 0),
          0,
        ),
        identity,
        workspace: workspaceResolutionForRecords(recorded, workspaceResolver),
        hasLegacyOutcome: Boolean(legacyOutcome(turnCell?.text)),
      };
    });
  const trackedRows = rows.filter(
    (row) => row.ids.length || row.recorded.length || row.hasLegacyOutcome,
  );
  const dayBreakdown = trackedRows.reduce(
    (total, row) => addCreditBreakdown(total, row.creditBreakdown),
    emptyCreditBreakdown(),
  );
  const dayCredits = dayBreakdown.total;
  const dayQuota = trackedRows.reduce((sum, row) => {
    for (const field of ["input", "cache", "cacheWrite", "output", "total", "apiEstimateCredits", "uncalibratedCount"]) {
      sum[field] += row.quota[field];
    }
    return sum;
  }, sumRecordQuota([]));
  const dayElapsedSeconds = trackedRows.reduce(
    (total, row) => total + row.elapsedSeconds,
    0,
  );

  const renderedRows = [...rows]
    .sort((left, right) => (
      right.latestCompletedAt - left.latestCompletedAt
      || left.sourceIndex - right.sourceIndex
    ))
    .map((row) => {
      const visible = row.credits > 0
        ? formatTaskUsageDetails(row.creditBreakdown, dayCredits, row.quota)
        : "";
      const markers = row.ids.map((id) => (
        `<span data-usage-id="${id}" hidden>${recordsById.has(id) ? "" : id}</span>`
      )).join("\n");
      const turnsContent = [...row.recorded]
        .sort(
          (left, right) => (Date.parse(right.completedAt) || 0) - (Date.parse(left.completedAt) || 0),
        );
      const collapseTurns = turnsContent.length > 1
        ? '<button type="button" data-work-log-collapse-turns>Свернуть ходы</button>'
        : "";
      return {
        ...row,
        html: replaceProjectedCells(
          row.match.text,
          `${visible}${markers}${collapseTurns}`,
          turnsContent,
          row.workspace,
        ),
      };
    });
  const dayDuration = dayElapsedSeconds > 0
    ? `<span data-work-log-day-duration data-work-log-duration-seconds="${
      dayElapsedSeconds
    }">${dayCredits > 0 ? "· " : ""}${formatSummaryDuration(dayElapsedSeconds)}</span>`
    : "";
  const summary = dayCredits > 0 || dayElapsedSeconds > 0
    ? `<summary data-work-log-day><strong>${date}</strong> <span data-day-usage-table>`
      + `<span data-day-usage><span data-usage-label>Итого</span> ${
        dayCredits > 0 ? highlightUsageUnits(formatCredits(dayCredits), dayCredits, dayQuota.total, dayQuota.uncalibratedCount > 0) : ""
      }${dayDuration ? ` ${dayDuration}` : ""
      }</span>`
      + `${dayCredits > 0 ? formatDayUsageBreakdown(dayBreakdown, dayQuota) : ""}</span></summary>`
    : `<summary data-work-log-day><strong>${date}</strong></summary>`;
  return [
    `<details data-work-log-day-section${open ? " open" : ""}>`,
    summary,
    layoutContainer(formatWorkspaceRows(
      renderedRows,
      dayCredits,
      dayElapsedSeconds,
      workspaceResolver,
    ), {
      workspaceHierarchy: typeof workspaceResolver === "function",
    }),
    "</details>",
    "",
    "",
  ].join("\n");
}

export function projectWorkLogUsage(workLogText, turns, options) {
  const days = projectWorkLogUsageByDay(workLogText, turns, options);
  let step = days.next();
  while (!step.done) step = days.next();
  return step.value;
}

export function* projectWorkLogUsageByDay(workLogText, turns = {}, {
  includeAccountPanel = true,
  collectDay = null,
  preferredOpenDate = null,
  includeClaudeUsage = true,
  workspaceResolver = null,
  isBackgroundThread = () => false,
  accountCatalog = [],
  syncedUsageEvents = [],
  preparedSyncedUsageRecords,
  localDeviceId = "",
  localDeviceLabel = "",
  now = Date.now(),
} = {}) {
  let text = removeAccountUsagePanel(String(workLogText ?? ""));
  const normalizedTurns = normalizedLedger({ version: 8, turns }).ledger.turns;
  const accountPanel = includeAccountPanel ? formatAccountUsagePanel(buildWorkLogAccountUsageSummary(normalizedTurns, {
    accountCatalog,
    syncedUsageEvents,
    preparedSyncedUsageRecords,
    localDeviceId,
    localDeviceLabel,
    now,
  })) : "";
  const records = ledgerByWorkLogId(normalizedTurns);
  const turnIndex = turnProjectionIndex(Object.values(normalizedTurns).filter(record => !isBackgroundThread(record)));
  const existingDates = new Set(daySectionRanges(text).map((range) => range.date));
  const requiredDates = [...turnIndex.recordsByDate.keys()]
    .filter((date) => !existingDates.has(date))
    .sort((left, right) => {
      const [ld, lm, ly] = left.split(".").map(Number);
      const [rd, rm, ry] = right.split(".").map(Number);
      return Date.UTC(ry, rm - 1, rd) - Date.UTC(ly, lm - 1, ld);
    });
  for (const date of requiredDates.reverse()) {
    const section = workLogDaySection(date, "", date === formatLocalDate(new Date()));
    const first = daySectionRanges(text)[0];
    const insertion = first?.start ?? text.length;
    text = `${text.slice(0, insertion)}${section}\n\n${text.slice(insertion)}`;
  }
  const dayStarts = [...text.matchAll(
    /<details\b[^>]*>\s*<summary[^>]*><strong>(\d{2}\.\d{2}\.\d{4})<\/strong>[\s\S]*?<\/summary>/gi,
  )];
  const currentDate = formatLocalDate(new Date());
  const defaultOpenDate = preferredOpenDate ?? (dayStarts.some((match) => match[1] === currentDate)
    ? currentDate
    : dayStarts[0]?.[1]);
  const projected = [text.slice(0, dayStarts[0]?.index ?? text.length)];
  for (let index = 0; index < dayStarts.length; index += 1) {
    const start = dayStarts[index].index;
    const end = index + 1 < dayStarts.length ? dayStarts[index + 1].index : text.length;
    const section = text.slice(start, end);
    const replacement = projectDaySection(
      section,
      dayStarts[index][1],
      turnIndex,
      records,
      dayStarts[index][1] === defaultOpenDate,
      includeClaudeUsage,
      workspaceResolver,
      isBackgroundThread,
    );
    if (collectDay) collectDay(replacement);
    else projected.push(replacement);
    yield index + 1;
  }
  return insertAccountUsagePanel(projected.join(""), accountPanel);
}

export function projectWorkLogAccountUsage(workLogText, turns = {}, {
  usageByRecord,
  normalized = false,
  accountCatalog = [],
  syncedUsageEvents = [],
  preparedSyncedUsageRecords,
  localDeviceId = "",
  localDeviceLabel = "",
  now = Date.now(),
} = {}) {
  const normalizedTurns = normalized ? turns : normalizedLedger({ version: 9, turns }).ledger.turns;
  return insertAccountUsagePanel(
    String(workLogText ?? ""),
    formatAccountUsagePanel(buildWorkLogAccountUsageSummary(normalizedTurns, {
      usageByRecord,
      normalized,
      accountCatalog,
      syncedUsageEvents,
      preparedSyncedUsageRecords,
      localDeviceId,
      localDeviceLabel,
      now,
    })),
  );
}

/* Строка одной меры внутри общего облака лимитов. */
function rateLimitChip(line) {
  // срок сброса необязателен: Codex не всегда возвращает окно
  const parts = /^(.+?)\s+-\s+([\d.,]+\s*%)(?:\s+-\s+(.+))?$/u.exec(line);
  if (!parts) {
    return `<span data-rate-limit data-rate-limit-plain>${escapeHtmlText(line)}</span>`;
  }
  const reset = parts[3]
    ? `<span data-rate-limit-reset>${escapeHtmlText(parts[3])}</span>`
    : "";
  return `<span data-rate-limit><span data-rate-limit-name>${
    escapeHtmlText(parts[1])
  }</span><span data-rate-limit-value>${escapeHtmlText(parts[2])}</span>${reset}</span>`;
}

function rateLimitClouds(lines) {
  const limitLines = [];
  let resetCount = "";
  let resetDeadline = "";
  for (const line of lines) {
    const count = /^(?:Доступно\s+)?сбросов\s*:?\s*(.+)$/iu.exec(line);
    if (count) {
      resetCount = `Сбросов ${count[1].trim()}`;
      continue;
    }
    const deadline = /^До\s+(.+)$/iu.exec(line);
    if (deadline) {
      resetDeadline = `До ${deadline[1].trim()}`;
      continue;
    }
    limitLines.push(line);
  }
  const limits = limitLines.length
    ? `<span data-rate-limit-group>${limitLines.map(rateLimitChip).join("")}</span>`
    : "";
  const reset = resetCount || resetDeadline
    ? `<span data-rate-limit-credit>${
      resetCount ? `<span data-rate-limit-credit-count>${escapeHtmlText(resetCount)}</span>` : ""
    }${
      resetDeadline ? `<span data-rate-limit-credit-deadline>${escapeHtmlText(resetDeadline)}</span>` : ""
    }</span>`
    : "";
  return `${limits}${reset}`;
}

export function projectWorkLogRateLimits(workLogText, summary, sampledAt = "") {
  const text = String(workLogText ?? "");
  const lines = String(summary ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const clean = lines.join(" · ");
  const existing = /\n?<div data-work-log-rate-limits\b[^>]*>[\s\S]*?<\/div>\n?/iu;
  if (!clean) return text.replace(existing, "\n");
  const timestamp = String(sampledAt ?? "").trim();
  const block = `<div data-work-log-rate-limits${
    timestamp ? ` data-sampled-at="${escapeHtmlAttribute(timestamp)}"` : ""
  }><span data-rate-limit-caption>Лимиты</span>${rateLimitClouds(lines)}</div>`;
  if (existing.test(text)) return text.replace(existing, `\n${block}\n`);
  const heading = /^# [^\r\n]+(?:\r?\n)?/u.exec(text);
  if (!heading) return `# Глобальный журнал работ\n\n${block}\n\n${text}`;
  return `${text.slice(0, heading[0].length)}\n${block}\n${text.slice(heading[0].length)}`;
}

export function applyWorkLogUsage(workLogText, workLogId, usage) {
  const id = normalizeWorkLogId(workLogId);
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(<span\\s+data-usage-id=["']${escapedId}["']\\s*>)[\\s\\S]*?(<\\/span>)`,
    "gi",
  );
  const matches = [...String(workLogText ?? "").matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(`WORK_LOG must contain exactly one usage placeholder for ${id}; found ${matches.length}`);
  }
  return String(workLogText).replace(
    pattern,
    (_match, opening, closing) => `${opening}${formatWorkLogUsage(turnCreditBreakdown(usage, {
      model: "gpt-5.6-sol",
    }))}${closing}`,
  );
}

function normalizedLedgerAccounting({ usage, usageReported, estimatedCredits, estimateKind, imageGenerationCount, model }) {
  const credits = normalizeEstimatedCredits(estimatedCredits);
  const kind = String(estimateKind ?? "").trim();
  return {
    usage: normalizeTokenUsage(isGpt62UsageModel(model) ? normalizeJournalTokenUsage(usage, model) : usage),
    usageReported: usageReported === true,
    estimatedCredits: credits,
    estimateKind: kind,
    imageGenerationCount: normalizeImageGenerationCount(imageGenerationCount, {
      estimatedCredits: credits, estimateKind: kind,
    }),
  };
}

export function incomingLedgerRecord({
  provider = "codex",
  threadId,
  turnId,
  runId,
  projectRoot,
  workLogId = null,
  usage: providerUsage,
  usageReported,
  estimatedCredits,
  estimateKind,
  imageGenerationCount,
  model,
  serviceTier,
  taskTitle,
  taskThreadId,
  parentThreadId,
  parentTurnId,
  aggregateOnly,
  serviceUsageKind,
  provisional,
  title,
  body,
  text,
  prompt,
  clientUserMessageId,
  messageOrigin,
  changedFiles,
  diff,
  skillsUsed,
  mcpCalls,
  toolMetricsKnown,
  limitSamples,
  account,
  accountKey,
  accountAttribution,
  startedAt,
  completedAt,
  observedAt,
  status,
}) {
  const normalizedServiceUsageKind = ["context-probe", "context-compaction"].includes(serviceUsageKind)
    ? serviceUsageKind : "";
  const accountFields = normalizedAccountFields(normalizedServiceUsageKind ? {
    accountKey: "", accountLabel: "", accountType: "", accountPlan: "",
    accountAttribution: "unknown",
  } : { account, accountKey, accountAttribution });
  const normalizedClientUserMessageId = normalizeInterstreamClientUserMessageId(clientUserMessageId);
  const suppliedMessageOrigin = normalizeInterstreamOrigin(messageOrigin);
  const normalizedMessageOrigin = suppliedMessageOrigin?.requestId
    && normalizedClientUserMessageId !== `mcp:${suppliedMessageOrigin.requestId}`
    ? null
    : suppliedMessageOrigin;
  return {
    workLogId,
    projectRoot: normalizeProjectRoot(projectRoot),
    ...normalizedLedgerAccounting({ usage: providerUsage, usageReported, estimatedCredits, estimateKind, imageGenerationCount, model }),
    model: String(model ?? "").trim().toLowerCase(),
    serviceTier: serviceTier == null ? "" : normalizeServiceTier(serviceTier),
    pricingMetadataResolved: Boolean(String(model ?? "").trim() && serviceTier != null),
    provider: String(provider).trim().toLowerCase(),
    threadId: String(threadId).trim(),
    taskThreadId: String(taskThreadId ?? threadId).trim(),
    parentThreadId: String(parentThreadId ?? "").trim(),
    parentTurnId: String(parentTurnId ?? "").trim(),
    aggregateOnly: aggregateOnly === true,
    serviceUsageKind: normalizedServiceUsageKind,
    provisional: provisional === true,
    turnId: String(turnId).trim(),
    runId: String(runId ?? "").trim() || null,
    taskTitle: String(taskTitle ?? "").trim(),
    title: String(title ?? "").trim(),
    body: String(body ?? text ?? "").trim(),
    prompt: displayUserPrompt(prompt),
    clientUserMessageId: normalizedClientUserMessageId,
    ...(normalizedMessageOrigin ? { messageOrigin: normalizedMessageOrigin } : {}),
    changedFiles: Array.isArray(changedFiles)
      ? changedFiles.map((file) => String(file).trim()).filter(Boolean)
      : [],
    diff: String(diff ?? ""),
    skillsUsed: normalizedSkillsUsed(skillsUsed),
    mcpCalls: normalizedMcpCalls(mcpCalls),
    toolMetricsKnown: toolMetricsKnown === true,
    limitSamples: mergeUsageLimitSamples(limitSamples),
    ...accountFields,
    startedAt: String(startedAt ?? ""),
    completedAt: String(completedAt ?? new Date().toISOString()),
    observedAt: String(observedAt ?? new Date().toISOString()),
    status: String(status ?? "completed").trim() || "completed",
  };
}

function usageSyncContent(record) {
  const event = usageSyncEventFromLedgerRecord(record, {
    deviceId: "ledger-content",
    runtimeHomeId: "ledger-content-home",
  });
  if (!event) return "";
  const {
    deviceId: _deviceId,
    deviceLabel: _deviceLabel,
    observedAt: _observedAt,
    source: _source,
    ...content
  } = event;
  return JSON.stringify(content);
}

export function mergeLedgerRecord(existing, incoming) {
  if (!existing) return incoming;
  const previousSyncContent = usageSyncContent(existing);
  const previousObservedAt = String(existing.observedAt ?? "");
  if (incoming.workLogId) existing.workLogId = incoming.workLogId;
  mergeLedgerAccounting(existing, incoming);
  existing.limitSamples = mergeUsageLimitSamples(existing.limitSamples, incoming.limitSamples);
  if (incoming.serviceUsageKind) {
    existing.accountKey = "";
    existing.accountLabel = "";
    existing.accountType = "";
    existing.accountPlan = "";
    existing.accountAttribution = "unknown";
  } else if (incoming.accountKey) {
    existing.accountKey = incoming.accountKey;
    if (incoming.accountLabel) existing.accountLabel = incoming.accountLabel;
    if (incoming.accountType) existing.accountType = incoming.accountType;
    if (incoming.accountPlan) existing.accountPlan = incoming.accountPlan;
    existing.accountAttribution = incoming.accountAttribution;
  }
  const existingClientUserMessageId = normalizeInterstreamClientUserMessageId(existing.clientUserMessageId);
  const incomingClientUserMessageId = normalizeInterstreamClientUserMessageId(incoming.clientUserMessageId);
  if (existing.clientUserMessageId && !existingClientUserMessageId) {
    existing.clientUserMessageId = null;
    delete existing.messageOrigin;
  }
  if (!existingClientUserMessageId && incomingClientUserMessageId) {
    existing.clientUserMessageId = incomingClientUserMessageId;
  }
  const effectiveClientUserMessageId = normalizeInterstreamClientUserMessageId(existing.clientUserMessageId);
  if (
    incoming.messageOrigin
    && incomingClientUserMessageId
    && incomingClientUserMessageId === effectiveClientUserMessageId
    && (!existing.messageOrigin || sameInterstreamOrigin(existing.messageOrigin, incoming.messageOrigin))
  ) existing.messageOrigin = incoming.messageOrigin;
  for (const field of [
    "projectRoot",
    "provider",
    "threadId",
    "taskThreadId",
    "parentThreadId",
    "parentTurnId",
    "turnId",
    "runId",
    "taskTitle",
    "title",
    "body",
    "prompt",
    "changedFiles",
    "diff",
    "skillsUsed",
    "mcpCalls",
    "startedAt",
    "completedAt",
    "model",
    "serviceTier",
  ]) {
    if (field === "changedFiles") {
      if (incoming.changedFiles.length) existing.changedFiles = incoming.changedFiles;
    } else if (field === "skillsUsed" || field === "mcpCalls") {
      if (incoming.toolMetricsKnown) existing[field] = incoming[field];
    } else if (field === "diff") {
      if (incoming.diff) existing.diff = incoming.diff;
    } else if (incoming[field]) {
      existing[field] = incoming[field];
    }
  }
  if (incoming.pricingMetadataResolved) existing.pricingMetadataResolved = true;
  if (incoming.aggregateOnly) existing.aggregateOnly = true;
  if (incoming.serviceUsageKind) existing.serviceUsageKind = incoming.serviceUsageKind;
  if (incoming.toolMetricsKnown) existing.toolMetricsKnown = true;
  existing.provisional = incoming.provisional === true;
  if (incoming.status && (incoming.status !== "unknown" || !existing.status || existing.status === "unknown")) {
    existing.status = incoming.status;
  }
  existing.observedAt = usageSyncContent(existing) === previousSyncContent
    ? previousObservedAt
    : String(incoming.observedAt ?? new Date().toISOString());
  return existing;
}

/* Сутки считаются календарными, а не «последними 24 часами»: иначе итог дня
   обрывался посреди ночи, а на графике день начинался в произвольный час. */
const USAGE_HISTORY_RANGES = Object.freeze({
  "6h": { spanMs: 6 * 60 * 60 * 1_000, bucketMs: 15 * 60 * 1_000 },
  "24h": { calendarDays: 1, bucketMs: 30 * 60 * 1_000, wholeDay: true },
  "7d": { calendarDays: 7, bucketMs: 24 * 60 * 60 * 1_000, dayBuckets: true },
  "15d": { calendarDays: 15, bucketMs: 24 * 60 * 60 * 1_000, dayBuckets: true },
  "30d": { calendarDays: 30, bucketMs: 24 * 60 * 60 * 1_000, dayBuckets: true },
});

function normalizedTurnTimeMode(value) {
  return ["start", "middle", "end"].includes(String(value)) ? String(value) : "end";
}

export function usageHistoryWindow(range, now, turnTimeMode) {
  const toMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const normalizedRange = range === "all" || Object.hasOwn(USAGE_HISTORY_RANGES, range)
    ? range : "24h";
  const configured = USAGE_HISTORY_RANGES[normalizedRange];
  const calendarDays = Number(configured?.calendarDays) || 0;
  const fromMs = calendarDays ? localDayStart(toMs, 1 - calendarDays)
    : configured ? toMs - configured.spanMs : null;
  return { normalizedRange, toMs, fromMs, configured, calendarDays,
    normalizedTimeMode: normalizedTurnTimeMode(turnTimeMode) };
}

export function turnUsageTimeMs(record, mode) {
  const completedMs = Date.parse(record?.completedAt ?? "");
  const startedMs = Date.parse(durationStartForRecord(record) ?? "");
  if (!Number.isFinite(completedMs)) return Number.NaN;
  if (mode === "start" && Number.isFinite(startedMs)) return Math.min(startedMs, completedMs);
  if (mode === "middle" && Number.isFinite(startedMs)) {
    return Math.round((Math.min(startedMs, completedMs) + completedMs) / 2);
  }
  return completedMs;
}

function usageHistoryBucket(value = {}) {
  return {
    quotaUnits: Math.max(0, Number(value?.quotaUnits) || 0),
    timedQuotaUnits: Math.max(0, Number(value?.timedQuotaUnits) || 0),
    apiEstimateCredits: Math.max(0, Number(value?.apiEstimateCredits) || 0),
    uncalibratedCount: Math.max(0, Number(value?.uncalibratedCount) || 0),
    credits: Math.max(0, Number(value?.credits) || 0),
    tokenCredits: Math.max(0, Number(value?.tokenCredits) || 0),
    timedCredits: Math.max(0, Number(value?.timedCredits) || 0),
    durationSeconds: Math.max(0, Number(value?.durationSeconds) || 0),
    localCredits: Math.max(0, Number(value?.localCredits) || 0),
    localQuotaUnits: Math.max(0, Number(value?.localQuotaUnits) || 0),
    localTimedCredits: Math.max(0, Number(value?.localTimedCredits) || 0),
    localDurationSeconds: Math.max(0, Number(value?.localDurationSeconds) || 0),
    otherDeviceCredits: Math.max(0, Number(value?.otherDeviceCredits) || 0),
    otherDeviceQuotaUnits: Math.max(0, Number(value?.otherDeviceQuotaUnits) || 0),
    otherDeviceTimedCredits: Math.max(0, Number(value?.otherDeviceTimedCredits) || 0),
    otherDeviceDurationSeconds: Math.max(0, Number(value?.otherDeviceDurationSeconds) || 0),
    devices: (Array.isArray(value?.devices) ? value.devices : []).map((device) => ({
      deviceId: String(device?.deviceId ?? "").trim(),
      label: String(device?.label ?? "").trim(),
      source: device?.source === "local" ? "local" : "sync",
      quotaUnits: Math.max(0, Number(device?.quotaUnits) || 0),
      timedQuotaUnits: Math.max(0, Number(device?.timedQuotaUnits) || 0),
      credits: Math.max(0, Number(device?.credits) || 0),
      timedCredits: Math.max(0, Number(device?.timedCredits) || 0),
      durationSeconds: Math.max(0, Number(device?.durationSeconds) || 0),
    })).filter((device) => device.deviceId),
  };
}

function usageHistoryPoint(at, value) {
  return { at: new Date(at).toISOString(), ...usageHistoryBucket(value) };
}

function localDayStart(value, dayOffset = 0) {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  if (dayOffset) date.setDate(date.getDate() + dayOffset);
  return date.getTime();
}

function calendarDayPoints(fromMs, toMs, buckets) {
  if (!buckets.size) return [];
  const points = [];
  for (let cursor = fromMs; cursor <= toMs;) {
    points.push(usageHistoryPoint(cursor, buckets.get(cursor)));
    const next = new Date(cursor);
    next.setDate(next.getDate() + 1);
    cursor = next.getTime();
  }
  return points;
}

function allHistoryBucketMs(spanMs, maxPoints) {
  const day = 24 * 60 * 60 * 1_000;
  const candidates = [60 * 60 * 1_000, day, 7 * day, 30 * day, 90 * day, 365 * day];
  return candidates.find((bucket) => Math.ceil(spanMs / bucket) <= maxPoints)
    ?? Math.ceil(spanMs / maxPoints / day) * day;
}

function reconstructionBucketMs(spanMs, maxPoints) {
  const halfHour = 30 * 60 * 1_000;
  const minimum = 60 * 60 * 1_000;
  return Math.max(minimum, Math.ceil(spanMs / maxPoints / halfHour) * halfHour);
}

function localDayOrdinal(value) {
  const date = new Date(value);
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / (24 * 60 * 60 * 1_000));
}

function localMsFromDayOrdinal(ordinal) {
  const utc = new Date(ordinal * 24 * 60 * 60 * 1_000);
  return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate()).getTime();
}

export function buildWorkLogUsageHistory(turns = {}, {
  range = "24h",
  now = Date.now(),
  maxPoints = 600,
  includeClaudeUsage = true,
  provider = null,
  workspaceResolver = null,
  workspaceId = null,
  streamId = null,
  activeIntervals = null,
  turnTimeMode = "end",
  syncedUsageEvents = [],
  duplicateLocalUsageEventIds = [],
  localDeviceId = "",
  localDeviceLabel = "",
  accountKey = "",
  accountActivity = null,
} = {}) {
  const { normalizedRange, toMs, fromMs: requestedFromMs, configured, calendarDays, normalizedTimeMode } =
    usageHistoryWindow(range, now, turnTimeMode);
  const requestedWorkspaceId = String(workspaceId ?? "").trim();
  const requestedStreamId = String(streamId ?? "").trim();
  const requestedProvider = String(provider ?? "").trim().toLowerCase();
  const requestedAccountKey = String(accountKey ?? "").trim();
  const filterSyncedByAccountActivity = Array.isArray(accountActivity);
  const accountActivityIntervals = new Map((Array.isArray(accountActivity) ? accountActivity : [])
    .map((entry) => [
      String(entry?.accountKey ?? "").trim(),
      (Array.isArray(entry?.intervals) ? entry.intervals : []).map((interval) => ({
        from: Date.parse(interval?.from ?? ""),
        to: Date.parse(interval?.to ?? ""),
      })).filter((interval) => (
        Number.isFinite(interval.from) && Number.isFinite(interval.to) && interval.to > interval.from
      )),
    ])
    .filter(([key]) => key));
  const filterByActiveIntervals = Array.isArray(activeIntervals);
  const intervals = (filterByActiveIntervals ? activeIntervals : [])
    .map((interval) => ({
      from: Date.parse(interval?.from ?? ""),
      to: Date.parse(interval?.to ?? ""),
    }))
    .filter((interval) => Number.isFinite(interval.from) && Number.isFinite(interval.to) && interval.to > interval.from)
    .sort((left, right) => left.from - right.from);
  const insideActiveInterval = (pointMs) => !filterByActiveIntervals || intervals.some((interval) => (
    pointMs >= interval.from && pointMs < interval.to
  ));
  const localTurns = Object.values(turns ?? {});
  const localUsageEventIds = new Set(duplicateLocalUsageEventIds);
  for (const turn of localTurns) localUsageEventIds.add(usageSyncEventIdentity(turn));
  const normalizedLocalDeviceId = String(localDeviceId ?? "").trim();
  const normalizedLocalDeviceLabel = String(localDeviceLabel ?? "").trim();
  const allSyncedTurns = syncedUsageRecords(syncedUsageEvents)
    .filter((record) => {
      if (!record || record.syncDeviceId === normalizedLocalDeviceId) return false;
      if (localUsageEventIds.has(record.syncEventId)) return false;
      return true;
    });
  const syncDeviceLabels = preferredSyncDeviceLabels(allSyncedTurns);
  const syncedTurns = allSyncedTurns
    .filter((record) => {
      const recordAccountKey = String(record.accountKey ?? "").trim();
      if (!recordAccountKey) return false;
      if (requestedAccountKey && recordAccountKey !== requestedAccountKey) return false;
      if (!filterSyncedByAccountActivity) return true;
      const activity = accountActivityIntervals.get(recordAccountKey);
      if (!activity) return false;
      const pointMs = turnUsageTimeMs(record, normalizedTimeMode);
      return activity.some((interval) => pointMs >= interval.from && pointMs < interval.to);
    });
  const undatedUsage = { turnCount: 0, credits: 0, quotaUnits: 0, unpricedCount: 0 };
  const records = [
    ...localTurns.map((record) => ({ record, source: "local" })),
    ...syncedTurns.map((record) => ({ record, source: "other-device" })),
  ]
    .filter((entry) => (
      requestedProvider
        ? String(entry.record?.provider ?? "").trim().toLowerCase() === requestedProvider
        : includeClaudeUsage || String(entry.record?.provider ?? "").toLowerCase() !== "claude"
    ))
    .filter((entry) => (
      !requestedAccountKey
      || String(entry.record?.accountKey ?? "").trim() === requestedAccountKey
    ))
    .map(({ record, source }) => {
      const workspace = source === "local"
        ? workspaceResolutionForRecord(record, workspaceResolver)
        : null;
      if (source !== "local" && (requestedWorkspaceId || requestedStreamId)) return null;
      if (requestedWorkspaceId && workspace?.workspaceId !== requestedWorkspaceId) return null;
      if (requestedStreamId && workspace?.streamId !== requestedStreamId) return null;
      const pointMs = turnUsageTimeMs(record, normalizedTimeMode);
      if (Number.isFinite(pointMs)
        ? pointMs > toMs || (requestedFromMs !== null && pointMs < requestedFromMs) || !insideActiveInterval(pointMs)
        : normalizedRange !== "all" || filterByActiveIntervals || source !== "local"
          || record.provider !== "codex" || record.completedAt !== "") return null;
      const breakdown = recordCreditBreakdown(record);
      const quota = recordQuotaBreakdown(record);
      const priced = !(
        (record?.usageReported === false && breakdown.total <= 0)
        || (!breakdown.priced && breakdown.total <= 0)
      );
      if (!Number.isFinite(pointMs)) {
        undatedUsage.turnCount += 1;
        undatedUsage.credits += Math.max(0, Number(breakdown.total) || 0);
        undatedUsage.quotaUnits += quota.total;
        if (!priced) undatedUsage.unpricedCount += 1;
        return null;
      }
      return {
        pointMs,
        credits: Math.max(0, Number(breakdown.total) || 0),
        quotaUnits: quota.total,
        apiEstimateCredits: quota.apiEstimateCredits,
        quotaUncalibrated: quota.uncalibrated,
        tokenCredits: Math.max(0, Number(breakdown.total - breakdown.estimate) || 0),
        priced,
        durationSeconds: durationSeconds(durationStartForRecord(record), record?.completedAt),
        source,
        deviceId: source === "local"
          ? normalizedLocalDeviceId || "local"
          : String(record?.syncDeviceId ?? "").trim(),
        deviceLabel: source === "local"
          ? normalizedLocalDeviceLabel || "Это устройство"
          : `${preferredSyncDeviceLabel(record, syncDeviceLabels) || "Другое устройство"}`
            + ` · ${shortDeviceKey(record?.syncDeviceId)}`,
      };
    }).filter(Boolean);
  const rawFromMs = requestedFromMs ?? records.reduce((earliest, record) => Math.min(earliest, record.pointMs), toMs);
  const pointLimit = Math.min(Math.max(Number(maxPoints) || 600, 10), 2_000);
  const spanMs = Math.max(1, toMs - rawFromMs);
  const bucketMs = configured?.bucketMs ?? allHistoryBucketMs(spanMs, pointLimit);
  /* «Всё время» на длинной истории тоже считается по календарным суткам:
     сетка от эпохи давала день, начинающийся в 5 утра по местному времени. */
  const dayBuckets = Boolean(configured?.dayBuckets);
  const groupedCalendarDays = !configured && bucketMs >= 24 * 60 * 60 * 1_000;
  const fromMs = calendarDays
    ? rawFromMs
    : dayBuckets || groupedCalendarDays
      ? localDayStart(rawFromMs)
      : Math.floor(rawFromMs / bucketMs) * bucketMs;
  // ось суток доходит до полуночи, даже если день ещё не прожит
  const axisToMs = configured?.wholeDay ? localDayStart(toMs, 1) : toMs;
  const buckets = new Map();
  const reconstructionStepMs = requestedProvider && (dayBuckets || groupedCalendarDays)
    ? reconstructionBucketMs(spanMs, pointLimit)
    : 0;
  const reconstructionBuckets = new Map();
  let totalCredits = 0;
  let totalQuotaUnits = 0;
  let totalTimedQuotaUnits = 0;
  let totalApiEstimateCredits = 0;
  let uncalibratedCount = 0;
  let totalTokenCredits = 0;
  let totalTimedCredits = 0;
  let totalDurationSeconds = 0;
  let localCredits = 0;
  let localQuotaUnits = 0;
  let localTimedQuotaUnits = 0;
  let localTimedCredits = 0;
  let localDurationSeconds = 0;
  let otherDeviceCredits = 0;
  let otherDeviceQuotaUnits = 0;
  let otherDeviceTimedQuotaUnits = 0;
  let otherDeviceTimedCredits = 0;
  let otherDeviceDurationSeconds = 0;
  const deviceTotals = new Map();
  let untimedCreditCount = 0;
  let unknownDurationCount = 0;
  let unpricedCount = 0;
  for (const record of records) {
    if (record.durationSeconds === null) unknownDurationCount += 1;
    const bucket = dayBuckets
      ? localDayStart(record.pointMs)
      : groupedCalendarDays
        ? (() => {
          const firstOrdinal = localDayOrdinal(fromMs);
          const lastOrdinal = localDayOrdinal(toMs);
          const groupDays = Math.max(1, Math.ceil((lastOrdinal - firstOrdinal + 1) / pointLimit));
          const ordinal = localDayOrdinal(record.pointMs);
          return localMsFromDayOrdinal(
            firstOrdinal + Math.floor((ordinal - firstOrdinal) / groupDays) * groupDays,
          );
        })()
        : Math.floor(record.pointMs / bucketMs) * bucketMs;
    const bucketValue = usageHistoryBucket(buckets.get(bucket));
    totalQuotaUnits += record.quotaUnits;
    totalApiEstimateCredits += record.apiEstimateCredits;
    bucketValue.quotaUnits += record.quotaUnits;
    bucketValue.apiEstimateCredits += record.apiEstimateCredits;
    if (record.quotaUncalibrated) {
      uncalibratedCount += 1;
      bucketValue.uncalibratedCount += 1;
    }
    if (!record.priced) {
      unpricedCount += 1;
    } else {
      totalCredits += record.credits;
      totalTokenCredits += record.tokenCredits;
      bucketValue.credits += record.credits;
      bucketValue.tokenCredits += record.tokenCredits;
      if (reconstructionStepMs > 0 && record.credits > 0) {
        const reconstructionBucket = Math.floor(record.pointMs / reconstructionStepMs) * reconstructionStepMs;
        const reconstructionValue = reconstructionBuckets.get(reconstructionBucket)
          ?? { credits: 0, tokenCredits: 0, quotaUnits: 0 };
        reconstructionValue.credits += record.credits;
        reconstructionValue.tokenCredits += record.tokenCredits;
        reconstructionValue.quotaUnits += record.quotaUnits;
        reconstructionBuckets.set(reconstructionBucket, reconstructionValue);
      }
      const otherDevice = record.source === "other-device";
      const device = deviceTotals.get(record.deviceId) ?? {
        deviceId: record.deviceId,
        label: record.deviceLabel,
        source: otherDevice ? "sync" : "local",
        credits: 0,
        quotaUnits: 0,
        timedQuotaUnits: 0,
        timedCredits: 0,
        durationSeconds: 0,
      };
      const bucketDevice = bucketValue.devices.find((entry) => entry.deviceId === record.deviceId) ?? {
        deviceId: record.deviceId,
        label: record.deviceLabel,
        source: otherDevice ? "sync" : "local",
        credits: 0,
        quotaUnits: 0,
        timedQuotaUnits: 0,
        timedCredits: 0,
        durationSeconds: 0,
      };
      if (!bucketValue.devices.some((entry) => entry.deviceId === record.deviceId)) {
        bucketValue.devices.push(bucketDevice);
      }
      device.credits += record.credits;
      device.quotaUnits += record.quotaUnits;
      bucketDevice.credits += record.credits;
      bucketDevice.quotaUnits += record.quotaUnits;
      if (otherDevice) {
        otherDeviceCredits += record.credits;
        otherDeviceQuotaUnits += record.quotaUnits;
        bucketValue.otherDeviceCredits += record.credits;
        bucketValue.otherDeviceQuotaUnits = (bucketValue.otherDeviceQuotaUnits ?? 0) + record.quotaUnits;
      } else {
        localCredits += record.credits;
        localQuotaUnits += record.quotaUnits;
        bucketValue.localCredits += record.credits;
        bucketValue.localQuotaUnits = (bucketValue.localQuotaUnits ?? 0) + record.quotaUnits;
      }
      if (record.credits > 0) {
        if (Number.isFinite(record.durationSeconds) && record.durationSeconds > 0) {
          totalTimedCredits += record.credits;
          totalTimedQuotaUnits += record.quotaUnits;
          bucketValue.timedCredits += record.credits;
          bucketValue.timedQuotaUnits += record.quotaUnits;
          totalDurationSeconds += record.durationSeconds;
          bucketValue.durationSeconds += record.durationSeconds;
          if (otherDevice) {
            otherDeviceTimedCredits += record.credits;
            otherDeviceTimedQuotaUnits += record.quotaUnits;
            otherDeviceDurationSeconds += record.durationSeconds;
            bucketValue.otherDeviceTimedCredits += record.credits;
            bucketValue.otherDeviceDurationSeconds += record.durationSeconds;
          } else {
            localTimedCredits += record.credits;
            localTimedQuotaUnits += record.quotaUnits;
            localDurationSeconds += record.durationSeconds;
            bucketValue.localTimedCredits += record.credits;
            bucketValue.localDurationSeconds += record.durationSeconds;
          }
          device.timedCredits += record.credits;
          device.timedQuotaUnits += record.quotaUnits;
          device.durationSeconds += record.durationSeconds;
          bucketDevice.timedCredits += record.credits;
          bucketDevice.timedQuotaUnits += record.quotaUnits;
          bucketDevice.durationSeconds += record.durationSeconds;
        } else {
          untimedCreditCount += 1;
        }
      }
      deviceTotals.set(record.deviceId, device);
    }
    buckets.set(bucket, bucketValue);
  }
  /* Внутри суток точки идут сплошной сеткой, включая пустые: линия расхода
     не должна перепрыгивать через часы, когда ничего не считалось. */
  const points = dayBuckets
    ? calendarDayPoints(fromMs, toMs, buckets)
    : groupedCalendarDays
      ? (() => {
        const firstOrdinal = localDayOrdinal(fromMs);
        const lastOrdinal = localDayOrdinal(toMs);
        const groupDays = Math.max(1, Math.ceil((lastOrdinal - firstOrdinal + 1) / pointLimit));
        const filled = [];
        for (let ordinal = firstOrdinal; ordinal <= lastOrdinal; ordinal += groupDays) {
          const at = localMsFromDayOrdinal(ordinal);
          filled.push(usageHistoryPoint(at, buckets.get(at)));
        }
        return filled;
      })()
    : (() => {
      const filled = [];
      for (let cursor = fromMs; cursor <= Math.min(toMs, axisToMs); cursor += bucketMs) {
        filled.push(usageHistoryPoint(cursor, buckets.get(cursor)));
      }
      return filled.slice(-pointLimit);
    })();
  return {
    range: normalizedRange,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    axisTo: new Date(axisToMs).toISOString(),
    bucketMs,
    bucket: dayBuckets || groupedCalendarDays ? "day" : "fixed",
    turnTimeMode: normalizedTimeMode,
    accountKey: requestedAccountKey,
    ...(requestedProvider ? { provider: requestedProvider } : {}),
    ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
    ...(requestedStreamId ? { streamId: requestedStreamId } : {}),
    totalCredits,
    totalQuotaUnits,
    ...(undatedUsage.turnCount ? { undatedUsage } : {}),
    quotaCalibrationVersion: QUOTA_CALIBRATION_VERSION,
    totalTimedQuotaUnits,
    totalApiEstimateCredits,
    uncalibratedCount,
    totalTokenCredits,
    totalTimedCredits,
    totalDurationSeconds,
    localCredits,
    localQuotaUnits,
    localTimedQuotaUnits,
    localTimedCredits,
    localDurationSeconds,
    otherDeviceCredits,
    otherDeviceQuotaUnits,
    otherDeviceTimedQuotaUnits,
    otherDeviceTimedCredits,
    otherDeviceDurationSeconds,
    devices: [...deviceTotals.values()].sort((left, right) => (
      Number(right.source === "local") - Number(left.source === "local")
      || left.label.localeCompare(right.label, "ru")
      || left.deviceId.localeCompare(right.deviceId)
    )),
    untimedCreditCount,
    unknownDurationCount,
    // Compatibility aliases used by the selectable hourly-rate basis.
    timedCredits: totalTimedCredits,
    taskDurationSeconds: totalDurationSeconds,
    unpricedCount,
    untimedCount: untimedCreditCount,
    ...(reconstructionStepMs > 0 ? {
      reconstruction: {
        bucketMs: reconstructionStepMs,
        points: [...reconstructionBuckets.entries()]
          .sort(([left], [right]) => left - right)
          .map(([at, value]) => ({ at: new Date(at).toISOString(), ...value })),
      },
    } : {}),
    points: points.map((point) => ({
      ...point,
      taskDurationSeconds: point.durationSeconds,
    })),
  };
}
