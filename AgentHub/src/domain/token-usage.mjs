export const TOKEN_USAGE_FIELDS = [
  "inputTokens",
  "cachedInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
  "totalTokens",
];
// A legacy zero may be padding. Only the exact provider turn can confirm it.
export function needsMeasuredPricingUsage(record) {
  if (record?.provider !== "codex" || !record.usageReported
    || !isGpt62UsageModel(record.model)) return false;
  const usage = record.usage;
  if (!usage || !TOKEN_USAGE_FIELDS.every(field => Number.isSafeInteger(usage[field]) && usage[field] >= 0)) return false;
  const observed = new Set(typeof usage.measuredTokenFields === "string" ? usage.measuredTokenFields.split(",") : []);
  return ["inputTokens", "cachedInputTokens", "outputTokens", "totalTokens"]
    .some(field => usage[field] === 0 && !observed.has(field));
}

export function restoreMeasuredPricingUsage(record, exact) {
  if (!exact || !needsMeasuredPricingUsage(record)) return null;
  if (!TOKEN_USAGE_FIELDS.every(field => exact[field] === record.usage[field])
    || (exact.cacheWriteInputTokens ?? 0) !== (record.usage.cacheWriteInputTokens ?? 0)
    || exact.inputTokens + exact.outputTokens !== exact.totalTokens
    || exact.cachedInputTokens + (exact.cacheWriteInputTokens ?? 0) > exact.inputTokens
    || exact.reasoningOutputTokens > exact.outputTokens) return null;
  return { ...record.usage, measuredTokenFields: TOKEN_USAGE_FIELDS.join(",") };
}

export const PRICING_USAGE_FIELDS = [
  "cacheWriteInputTokens",
  "longContextInputTokens",
  "longContextCachedInputTokens",
  "longContextCacheWriteInputTokens",
  "longContextOutputTokens",
  "longContextReasoningOutputTokens",
];

export const MODEL_PRICE_CHANGE_EFFECTIVE_FROM = "2026-09-08T00:00:00.000Z";
export const CREDITS_PER_USD = 25;
// Advance when a shipped price changes the derived journal projection.
export const WORK_LOG_PRICING_PROJECTION_VERSION = "2026.12.12.1";

function priceVersion(effectiveFrom, usdPerMillion) {
  return Object.freeze({
    effectiveFromMs: effectiveFrom == null ? null : Date.parse(effectiveFrom),
    usdPerMillion: Object.freeze({ ...usdPerMillion }),
    creditsPerMillion: Object.freeze(Object.fromEntries(Object.entries(usdPerMillion).map(([category, usd]) => [
      category,
      Number((usd * CREDITS_PER_USD).toFixed(12)),
    ]))),
  });
}

function priceHistory(...versions) {
  return Object.freeze(versions);
}

// USD per 1M tokens at the Standard short-context rate. Historical versions
// remain immutable so rebuilding an old turn never applies today's price.
// Astra has one verified price; no earlier official tariff is known. The
// per-turn aggregate cannot identify long-context requests within that turn.
const MODEL_PRICE_REGISTRY = new Map([
  // Standard API short-context rates (USD per 1M), including 30-minute
  // cache writes. https://developers.openai.com/api/docs/pricing
  ["gpt-6.3-astra", priceHistory(
    priceVersion("2026-12-11T00:00:00.000Z", {
      input: 8, cachedInput: 0.4, cacheWriteInput: 10, output: 40,
    }),
  )],
  ["gpt-6.2-astra", priceHistory(
    priceVersion("2026-11-17T00:00:00.000Z", {
      input: 8, cachedInput: 0.4, cacheWriteInput: 10, output: 40,
    }),
  )],
  ["gpt-6.2-sol", priceHistory(
    priceVersion("2026-11-17T00:00:00.000Z", {
      input: 2, cachedInput: 0.1, cacheWriteInput: 2.5, output: 10,
    }),
  )],
  ["gpt-6-astra", priceHistory(
    priceVersion(null, { input: 10, cachedInput: 1, output: 50 }),
  )],
  ["gpt-6-sol", priceHistory(
    priceVersion(null, { input: 2, cachedInput: 0.2, output: 10 }),
  )],
  ["gpt-6.1-sol", priceHistory(
    priceVersion("2026-09-29T00:00:00.000Z", {
      input: 2, cachedInput: 0.1, cacheWriteInput: 2.5, output: 10,
    }),
  )],
  ["gpt-6-luna", priceHistory(
    priceVersion(null, { input: 0.1, cachedInput: 0.01, output: 0.5 }),
  )],
  ["gpt-5.6-sol", priceHistory(
    priceVersion(null, { input: 5, cachedInput: 0.5, output: 30 }),
    priceVersion(MODEL_PRICE_CHANGE_EFFECTIVE_FROM, { input: 4, cachedInput: 0.4, output: 20 }),
  )],
  ["gpt-5.6-terra", priceHistory(
    priceVersion(null, { input: 2.5, cachedInput: 0.25, output: 15 }),
    priceVersion(MODEL_PRICE_CHANGE_EFFECTIVE_FROM, { input: 2, cachedInput: 0.2, output: 12 }),
  )],
  ["gpt-5.6-luna", priceHistory(
    priceVersion(null, { input: 1, cachedInput: 0.1, output: 6 }),
    priceVersion(MODEL_PRICE_CHANGE_EFFECTIVE_FROM, { input: 0.2, cachedInput: 0.02, output: 1.2 }),
  )],
  ["gpt-5.5", priceHistory(
    priceVersion(null, { input: 5, cachedInput: 0.5, output: 30 }),
  )],
  ["gpt-5.4", priceHistory(
    priceVersion(null, { input: 2.5, cachedInput: 0.25, output: 15 }),
  )],
  ["gpt-5.4-mini", priceHistory(
    priceVersion(null, { input: 0.75, cachedInput: 0.075, output: 4.52 }),
  )],
  ["gpt-5.3-codex-spark", priceHistory(
    priceVersion(null, { input: 0, cachedInput: 0, output: 0 }),
  )],
]);

const CREDIT_FIELDS = ["input", "cache", "cacheWrite", "output", "reasoning", "estimate", "total"];
const SCALED_CREDIT_FORMATTER = new Intl.NumberFormat("ru-RU", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const INTEGER_CREDIT_FORMATTER = new Intl.NumberFormat("ru-RU", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});
const FRACTIONAL_CREDIT_FORMATTER = new Intl.NumberFormat("ru-RU", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

function normalizedModel(value) {
  return String(value ?? "").trim().toLowerCase();
}

// Kept under its shipped export name for compatibility; this predicate now
// identifies every model whose pricing requires field-presence evidence.
export function isGpt62UsageModel(model) {
  const id = normalizedModel(model);
  return ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"].includes(id);
}

function isReportedTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function hasCompleteGpt62Usage(usage, normalized) {
  const { inputTokens, cachedInputTokens, outputTokens, totalTokens } = measuredGpt62TokenUsage(usage);
  if (totalTokens === 0 && !Object.values(normalized).some(value => value > 0)) return true;
  return isReportedTokenCount(inputTokens) && isReportedTokenCount(outputTokens)
    && (isReportedTokenCount(cachedInputTokens) || (inputTokens === 0 && cachedInputTokens === undefined))
    && normalized.cachedInputTokens + (normalized.cacheWriteInputTokens ?? 0) <= inputTokens
    && normalized.reasoningOutputTokens <= outputTokens
    && (totalTokens === undefined || totalTokens === inputTokens + outputTokens);
}

export function normalizeServiceTier(value) {
  const tier = String(value ?? "").trim().toLowerCase();
  return ["fast", "priority"].includes(tier) ? "fast" : "default";
}

function canonicalPricedModel(model) {
  const id = normalizedModel(model);
  return MODEL_PRICE_REGISTRY.has(id)
    ? id
    : id === "codex-auto-review"
      ? "gpt-5.6-terra"
      : id.includes("spark")
        ? "gpt-5.3-codex-spark"
        : id.startsWith("gpt-5.6")
          ? "gpt-5.6-sol"
          : id.startsWith("gpt-5.5")
            ? "gpt-5.5"
            : id.startsWith("gpt-5.4-mini")
              ? "gpt-5.4-mini"
              : id.startsWith("gpt-5.4")
                ? "gpt-5.4"
                : id;
}

function completedAtMilliseconds(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  const text = String(value ?? "").trim();
  if (!text) return null;
  const time = Date.parse(text);
  return Number.isFinite(time) ? time : null;
}

function retainedPriceVersion(pricedModel, completedAt) {
  const versions = MODEL_PRICE_REGISTRY.get(pricedModel);
  if (!versions?.length) return null;
  const completedAtMs = completedAtMilliseconds(completedAt);
  // Missing or malformed legacy timestamps deliberately select the oldest
  // retained version. That is the only fail-safe choice that cannot reprice
  // historical data merely because it was reopened by newer software.
  return completedAtMs == null
    ? versions[0]
    : versions.reduce((match, version) => {
      if (version.effectiveFromMs == null) return version;
      return version.effectiveFromMs <= completedAtMs ? version : match;
    }, versions[0]);
}

export function modelPriceRates(model, { completedAt } = {}) {
  const version = retainedPriceVersion(canonicalPricedModel(model), completedAt);
  return version ? { ...version.usdPerMillion } : null;
}

export function modelCreditRates(model, { completedAt } = {}) {
  const version = retainedPriceVersion(canonicalPricedModel(model), completedAt);
  return version ? { ...version.creditsPerMillion } : null;
}

export function fastModeCreditMultiplier(model, serviceTier) {
  if (normalizeServiceTier(serviceTier) !== "fast") return 1;
  const id = normalizedModel(model);
  if (id.startsWith("gpt-5.5") || id.startsWith("gpt-5.6")) return 2.5;
  if (id.startsWith("gpt-5.4") && !id.startsWith("gpt-5.4-mini")) return 2;
  if (["gpt-6-sol", "gpt-6.1-sol", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"].includes(id)) return 2;
  return 1;
}

function percentagesAddingUpToHundred(values) {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return values.map(() => 0);

  const exactTenths = values.map((value) => value / total * 1000);
  const tenths = exactTenths.map(Math.floor);
  let undistributed = 1000 - tenths.reduce((sum, value) => sum + value, 0);
  const indicesByRemainder = exactTenths
    .map((value, index) => ({ index, remainder: value - tenths[index] }))
    .sort((left, right) => right.remainder - left.remainder || left.index - right.index);

  for (let index = 0; index < undistributed; index += 1) {
    tenths[indicesByRemainder[index].index] += 1;
  }
  return tenths.map((value) => value / 10);
}

export function formatCredits(value) {
  const credits = Number(value ?? 0);
  const normalized = Number.isFinite(credits) ? credits : 0;
  const scales = [
    [1e9, "Gcr"],
    [1e6, "Mcr"],
    [1e3, "kcr"],
  ];
  const scale = scales.find(([divisor]) => Math.abs(normalized) >= divisor);
  if (scale) {
    return `${SCALED_CREDIT_FORMATTER.format(normalized / scale[0])} ${scale[1]}`;
  }
  const formatter = Number.isInteger(normalized) ? INTEGER_CREDIT_FORMATTER : FRACTIONAL_CREDIT_FORMATTER;
  return `${formatter.format(normalized)} cr`;
}

export function creditsFromUsd(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const usd = Number(value);
  return Number.isFinite(usd) && usd >= 0 ? usd * CREDITS_PER_USD : null;
}

export function emptyCreditBreakdown() {
  return {
    input: 0,
    cache: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    estimate: 0,
    total: 0,
    priced: true,
  };
}

export function addCreditBreakdown(total, addition) {
  const result = emptyCreditBreakdown();
  for (const field of CREDIT_FIELDS) {
    result[field] = Number(total?.[field] ?? 0) + Number(addition?.[field] ?? 0);
  }
  result.priced = total?.priced !== false && addition?.priced !== false;
  return result;
}

export function turnCreditBreakdown(usage, {
  model,
  serviceTier = "default",
  estimatedCredits = 0,
  completedAt,
} = {}) {
  const normalized = normalizeTokenUsage(usage);
  const pricedModel = canonicalPricedModel(model);
  const rates = retainedPriceVersion(pricedModel, completedAt)?.creditsPerMillion;
  const estimate = Math.max(0, Number(estimatedCredits) || 0);
  if (!rates) {
    const hasTokenUsage = TOKEN_USAGE_FIELDS.some((field) => normalized[field] > 0);
    return {
      ...emptyCreditBreakdown(),
      estimate,
      total: estimate,
      // Claude emits local <synthetic> turns for authentication failures,
      // limits and no-response continuations. Reported zero tokens mean a
      // known zero charge even though that synthetic model has no tariff.
      priced: !hasTokenUsage,
    };
  }
  if (isGpt62UsageModel(pricedModel) && usage != null && !hasCompleteGpt62Usage(usage, normalized)) {
    return { ...emptyCreditBreakdown(), estimate, total: estimate, priced: false, missingTokenBreakdown: true };
  }
  const multiplier = fastModeCreditMultiplier(model, serviceTier);
  const cacheReadTokens = Math.min(normalized.inputTokens, normalized.cachedInputTokens);
  const cacheWriteTokens = Math.min(
    Math.max(0, normalized.inputTokens - cacheReadTokens),
    normalized.cacheWriteInputTokens ?? 0,
  );
  const uncachedInput = normalized.inputTokens - cacheReadTokens - cacheWriteTokens;
  const reasoningTokens = Math.min(normalized.outputTokens, normalized.reasoningOutputTokens);
  const outputTokens = normalized.outputTokens - reasoningTokens;
  const perMillion = 1_000_000;
  // OpenAI charges cache writes at 1.25x uncached input for GPT-5.6 and later.
  // Older models keep their prior uncached estimate when no write tariff exists.
  const cacheWriteRate = rates.cacheWriteInput ?? (
    /^(?:gpt-5\.6|gpt-6(?:\.|-))/u.test(pricedModel) ? rates.input * 1.25 : rates.input
  );
  // The published >272K tier applies to an individual request, never to the
  // aggregate of several requests in one Codex turn. The rollout scanner
  // supplies these counters only from per-request last_token_usage events.
  const longContext = normalizedModel(model) === "gpt-6.1-sol";
  const longInput = longContext
    ? Math.min(normalized.longContextInputTokens ?? 0, normalized.inputTokens) : 0;
  const longCacheRead = Math.min(
    longInput, cacheReadTokens, normalized.longContextCachedInputTokens ?? 0,
  );
  const longCacheWrite = Math.min(
    Math.max(0, longInput - longCacheRead),
    cacheWriteTokens,
    normalized.longContextCacheWriteInputTokens ?? 0,
  );
  const longUncached = Math.min(
    uncachedInput, Math.max(0, longInput - longCacheRead - longCacheWrite),
  );
  const longOutput = longContext
    ? Math.min(normalized.outputTokens, normalized.longContextOutputTokens ?? 0) : 0;
  const longReasoning = Math.min(
    reasoningTokens, longOutput, normalized.longContextReasoningOutputTokens ?? 0,
  );
  const input = (uncachedInput + longUncached) * rates.input / perMillion * multiplier;
  const cache = (cacheReadTokens + longCacheRead) * rates.cachedInput / perMillion * multiplier;
  const cacheWrite = (cacheWriteTokens + longCacheWrite) * cacheWriteRate / perMillion * multiplier;
  const output = (outputTokens + (longOutput - longReasoning) / 2)
    * rates.output / perMillion * multiplier;
  const reasoning = (reasoningTokens + longReasoning / 2)
    * rates.output / perMillion * multiplier;
  return {
    input,
    cache,
    cacheWrite,
    output,
    reasoning,
    estimate,
    total: input + cache + cacheWrite + output + reasoning + estimate,
    priced: true,
  };
}

export function turnCredits(usage, options = {}) {
  return turnCreditBreakdown(usage, options).total;
}

function formatCreditBreakdown(breakdown) {
  const number = (value) => value.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
  const [
    inputPercent,
    cachePercent,
    cacheWritePercent,
    outputPercent,
    reasoningPercent,
    estimatePercent,
  ] = percentagesAddingUpToHundred([
    breakdown.input,
    breakdown.cache,
    breakdown.cacheWrite,
    breakdown.output,
    breakdown.reasoning,
    breakdown.estimate,
  ]);
  const creditWithPercent = (value, percent) => `${formatCredits(value)} (${number(percent)}%)`;
  const lines = [
    `📊 За поток: ${formatCredits(breakdown.total)}`,
    `Вход: ${creditWithPercent(breakdown.input, inputPercent)}`,
    `Кэш: ${creditWithPercent(breakdown.cache, cachePercent)}`,
    `Запись кэша: ${creditWithPercent(breakdown.cacheWrite, cacheWritePercent)}`,
    `Выход: ${creditWithPercent(breakdown.output, outputPercent)}`,
    `Думы: ${creditWithPercent(breakdown.reasoning, reasoningPercent)}`,
  ];
  if (breakdown.estimate > 0) {
    lines.push(`ImageGen: ${creditWithPercent(breakdown.estimate, estimatePercent)}`);
  }
  return lines.join("\n");
}

export function formatTaskTokenUsage(usage, options = {}) {
  const breakdown = turnCreditBreakdown(usage, options);
  if (!breakdown.priced && breakdown.estimate <= 0) {
    const model = String(options?.model ?? "").trim();
    return `📊 Кредиты за поток: нет тарифа${model ? ` для ${model}` : ""}.`;
  }
  return formatCreditBreakdown(breakdown);
}

export function formatTaskCreditBreakdown(breakdown) {
  return formatCreditBreakdown(addCreditBreakdown(emptyCreditBreakdown(), breakdown));
}

export function emptyTokenUsage() {
  return Object.fromEntries(TOKEN_USAGE_FIELDS.map((field) => [field, 0]));
}

export function normalizeTokenUsage(usage) {
  const normalized = emptyTokenUsage();
  for (const field of [...TOKEN_USAGE_FIELDS, ...PRICING_USAGE_FIELDS]) {
    const value = Number(usage?.[field]);
    if (Number.isFinite(value) && value >= 0
      && (TOKEN_USAGE_FIELDS.includes(field) || Math.trunc(value) > 0)) {
      normalized[field] = Math.trunc(value);
    }
  }
  if (typeof usage?.measuredTokenFields === "string") {
    const names = new Set(usage.measuredTokenFields.split(","));
    normalized.measuredTokenFields = TOKEN_USAGE_FIELDS.filter(field => names.has(field)
      && isReportedTokenCount(usage[field])).join(",");
  }
  return normalized;
}

export function captureMeasuredTokenUsage(usage) {
  return normalizeTokenUsage({
    ...usage,
    measuredTokenFields: TOKEN_USAGE_FIELDS.filter(field => isReportedTokenCount(usage?.[field])).join(","),
  });
}

function legacyDenseTokenUsage(usage) {
  return TOKEN_USAGE_FIELDS.every(field => isReportedTokenCount(usage?.[field]));
}

function measuredTokenFields(usage) {
  if (typeof usage?.measuredTokenFields === "string") return usage.measuredTokenFields.split(",");
  const legacyDense = legacyDenseTokenUsage(usage);
  return TOKEN_USAGE_FIELDS.filter(field => isReportedTokenCount(usage?.[field])
    && (!legacyDense || usage[field] > 0));
}

export function normalizeJournalTokenUsage(usage, model) {
  if (!isGpt62UsageModel(model) || typeof usage?.measuredTokenFields === "string"
    || legacyDenseTokenUsage(usage)) return normalizeTokenUsage(usage);
  return captureMeasuredTokenUsage(usage);
}

// Older dense records have no provenance for padded zeros. Keep their raw
// counters and restrict pricing and display to the fields with evidence.
export function measuredGpt62TokenUsage(usage) {
  const fields = new Set(measuredTokenFields(usage));
  return Object.fromEntries(Object.entries(usage ?? {}).filter(([field, count]) =>
    isReportedTokenCount(count) && (fields.has(field) || PRICING_USAGE_FIELDS.includes(field))));
}

function combinedMeasuredTokenFields(left, right) {
  if (typeof left?.measuredTokenFields !== "string" && typeof right?.measuredTokenFields !== "string") return {};
  const shared = new Set(measuredTokenFields(left));
  return { measuredTokenFields: measuredTokenFields(right).filter(field => shared.has(field)).join(",") };
}

export function tokenUsageDelta(current, previous, fallback, { recoverMeasuredFields = false } = {}) {
  if (!previous || [...TOKEN_USAGE_FIELDS, ...PRICING_USAGE_FIELDS].some(
    (field) => (current[field] ?? 0) < (previous[field] ?? 0),
  )) {
    return normalizeTokenUsage(fallback);
  }
  const fields = [...TOKEN_USAGE_FIELDS, ...PRICING_USAGE_FIELDS];
  const delta = normalizeTokenUsage({
    ...Object.fromEntries(fields.map(field => [field, (current[field] ?? 0) - (previous[field] ?? 0)])),
    ...combinedMeasuredTokenFields(current, previous),
  });
  if (recoverMeasuredFields && typeof previous.measuredTokenFields !== "string") {
    // On the first event of a new turn, an exact last request can supply the
    // evidence absent from a pre-upgrade thread total. Never widen a running sum.
    const required = ["inputTokens", "cachedInputTokens", "outputTokens", "totalTokens"];
    const currentFields = measuredTokenFields(current);
    const lastFields = measuredTokenFields(fallback);
    if (required.every(field => currentFields.includes(field) && lastFields.includes(field))
      && hasCompleteGpt62Usage(fallback, fallback)
      && fields.every(field => (fallback[field] ?? 0) === (delta[field] ?? 0))) {
      return { ...delta, measuredTokenFields: fallback.measuredTokenFields };
    }
  }
  return delta;
}

export function addTokenUsage(total, addition) {
  return normalizeTokenUsage({
    ...Object.fromEntries([...TOKEN_USAGE_FIELDS, ...PRICING_USAGE_FIELDS].map((field) => [
      field, (total?.[field] ?? 0) + (addition?.[field] ?? 0),
    ])),
    ...combinedMeasuredTokenFields(total, addition),
  });
}

export function formatTurnTokenUsage(tracker) {
  const estimatedCredits = Math.max(0, Number(tracker?.estimatedCredits) || 0);
  if (!tracker?.reported && estimatedCredits <= 0) return "📊 Кредиты за поток: нет данных.";
  return formatTaskTokenUsage(tracker?.usage, {
    model: tracker?.model,
    serviceTier: tracker?.serviceTier,
    estimatedCredits,
    completedAt: tracker?.completedAt,
  });
}
