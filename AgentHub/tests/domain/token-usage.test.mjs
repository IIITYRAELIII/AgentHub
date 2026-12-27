import assert from "node:assert/strict";
import test from "node:test";
import {
  addCreditBreakdown,
  addTokenUsage,
  creditsFromUsd,
  emptyCreditBreakdown,
  emptyTokenUsage,
  fastModeCreditMultiplier,
  formatCredits,
  formatTaskTokenUsage,
  formatTaskCreditBreakdown,
  formatTurnTokenUsage,
  MODEL_PRICE_CHANGE_EFFECTIVE_FROM,
  modelCreditRates,
  modelPriceRates,
  normalizeServiceTier,
  normalizeTokenUsage,
  tokenUsageDelta,
  turnCreditBreakdown,
  turnCredits,
} from "../../src/domain/token-usage.mjs";

const SOL = "gpt-5.6-sol";
const ASTRA = "gpt-6-astra";
const SOL_6 = "gpt-6-sol";
const SOL_61 = "gpt-6.1-sol";
const LUNA_6 = "gpt-6-luna";
const ASTRA_63 = "gpt-6.3-astra";
const ASTRA_63_LAUNCH = "2026-12-11T00:00:00.000Z";
const BEFORE_PRICE_CHANGE = "2026-09-07T23:59:59.999Z";
const AFTER_PRICE_CHANGE = "2026-09-08T00:00:00.001Z";

test("model rates and Fast multipliers are explicit", () => {
  assert.deepEqual(modelCreditRates(SOL_6), {
    input: 50, cachedInput: 5, output: 250,
  });
  assert.deepEqual(modelCreditRates(SOL_61), {
    input: 50, cachedInput: 2.5, cacheWriteInput: 62.5, output: 250,
  });
  assert.deepEqual(modelCreditRates(LUNA_6), {
    input: 2.5, cachedInput: 0.25, output: 12.5,
  });
  assert.deepEqual(modelCreditRates(ASTRA_63), {
    input: 200, cachedInput: 10, cacheWriteInput: 250, output: 1_000,
  });
  assert.deepEqual(modelCreditRates(SOL), {
    input: 125,
    cachedInput: 12.5,
    output: 750,
  });
  assert.deepEqual(modelCreditRates(ASTRA), {
    input: 250,
    cachedInput: 25,
    output: 1_250,
  });
  assert.deepEqual(modelCreditRates("gpt-5.6-terra"), {
    input: 62.5,
    cachedInput: 6.25,
    output: 375,
  });
  assert.deepEqual(modelCreditRates("codex-auto-review"), {
    input: 62.5,
    cachedInput: 6.25,
    output: 375,
  });
  assert.deepEqual(modelCreditRates("gpt-5.6-luna"), {
    input: 25,
    cachedInput: 2.5,
    output: 150,
  });
  assert.deepEqual(modelCreditRates("gpt-5.3-codex-spark"), {
    input: 0,
    cachedInput: 0,
    output: 0,
  });
  assert.deepEqual(modelCreditRates("gpt-5.5-codex"), modelCreditRates(SOL));
  assert.deepEqual(modelCreditRates("gpt-5.4-codex"), modelCreditRates("gpt-5.6-terra"));
  assert.equal(fastModeCreditMultiplier(SOL, "fast"), 2.5);
  assert.equal(normalizeServiceTier("priority"), "fast");
  assert.equal(fastModeCreditMultiplier(SOL, "priority"), 2.5);
  assert.equal(fastModeCreditMultiplier("gpt-5.5", "fast"), 2.5);
  assert.equal(fastModeCreditMultiplier("gpt-5.4", "fast"), 2);
  assert.equal(fastModeCreditMultiplier(SOL, "default"), 1);
  assert.equal(fastModeCreditMultiplier(SOL_6, "fast"), 2);
  assert.equal(fastModeCreditMultiplier(SOL_61, "fast"), 2);
  assert.equal(fastModeCreditMultiplier(LUNA_6, "fast"), 2);
  assert.equal(fastModeCreditMultiplier(ASTRA_63, "fast"), 2);
  assert.equal(fastModeCreditMultiplier(ASTRA_63, "ultrafast"), 1);
});

test("exact-usage models use the published rates for their own model and speed", () => {
  const usage = { inputTokens: 2_000_000, cachedInputTokens: 1_000_000,
    cacheWriteInputTokens: 100_000, outputTokens: 1_000_000, reasoningOutputTokens: 200_000 };
  const rows = [
    ["gpt-6.2-sol", { input: 2, cachedInput: 0.1, cacheWriteInput: 2.5, output: 10 }, 303.75],
    ["gpt-6.2-astra", { input: 8, cachedInput: 0.4, cacheWriteInput: 10, output: 40 }, 1215],
    [ASTRA_63, { input: 8, cachedInput: 0.4, cacheWriteInput: 10, output: 40 }, 1215],
  ];
  for (const [model, dollars, total] of rows) {
    const completedAt = "2026-12-12T12:00:00.000Z";
    assert.deepEqual(modelPriceRates(model, { completedAt }), dollars);
    assert.equal(turnCredits(usage, { model, completedAt }), total);
    assert.equal(turnCredits(usage, { model, completedAt, serviceTier: "priority" }), total * 2);
    const incomplete = turnCreditBreakdown({ totalTokens: 25 }, { model, completedAt });
    assert.equal(incomplete.priced, false);
    assert.equal(incomplete.missingTokenBreakdown, true);
  }
  assert.equal(modelPriceRates("gpt-6.2-unknown"), null);
});

test("GPT-6.3 Astra distinguishes an observed cache zero and prices paid modes", () => {
  const completedAt = "2026-12-11T12:00:00.000Z";
  const measured = { inputTokens: 100_000, cachedInputTokens: 0,
    outputTokens: 10_000, totalTokens: 110_000 };
  const missingCache = { inputTokens: 100_000, outputTokens: 10_000, totalTokens: 110_000 };
  assert.deepEqual(turnCreditBreakdown(missingCache, { model: ASTRA_63, completedAt }), {
    ...emptyCreditBreakdown(), priced: false, missingTokenBreakdown: true,
  });
  assert.equal(turnCredits(measured, { model: ASTRA_63, completedAt }), 30);
  assert.equal(turnCredits(measured, { model: ASTRA_63, completedAt, serviceTier: "fast" }), 60);
  assert.equal(turnCredits(measured, { model: ASTRA_63, completedAt, serviceTier: "priority" }), 60);
  assert.equal(turnCredits(measured, { model: ASTRA_63, completedAt, serviceTier: "ultrafast" }), 30);
  const cacheWrite = turnCreditBreakdown({ ...measured, outputTokens: 0, totalTokens: 100_000,
    cacheWriteInputTokens: 20_000 }, { model: ASTRA_63, completedAt });
  assert.equal(cacheWrite.input, 16);
  assert.equal(cacheWrite.cacheWrite, 5);
  assert.equal(cacheWrite.total, 21);
});

test("GPT-6.3 Astra prices launch-day usage and retains its first-known fallback", () => {
  const expected = { input: 8, cachedInput: 0.4, cacheWriteInput: 10, output: 40 };
  assert.deepEqual(modelPriceRates(ASTRA_63, { completedAt: ASTRA_63_LAUNCH }), expected);
  assert.deepEqual(modelPriceRates(ASTRA_63, {
    completedAt: "2026-12-10T23:59:59.999Z",
  }), expected);
  assert.deepEqual(modelPriceRates(ASTRA_63, { completedAt: "not-a-date" }), expected);
});

test("GPT-6 Sol and Luna API estimates retain exact tokens and exclude cached input from full input", () => {
  const usage = { inputTokens: 2_000_000, cachedInputTokens: 1_000_000,
    outputTokens: 1_000_000, reasoningOutputTokens: 200_000 };
  assert.equal(turnCreditBreakdown(usage, { model: SOL_6 }).total, 305);
  assert.equal(turnCreditBreakdown(usage, { model: SOL_61 }).total, 302.5);
  assert.equal(turnCreditBreakdown(usage, { model: LUNA_6 }).total, 15.25);
  assert.deepEqual(usage, { inputTokens: 2_000_000, cachedInputTokens: 1_000_000,
    outputTokens: 1_000_000, reasoningOutputTokens: 200_000 });
});

test("GPT-6.1 Sol prices cache writes separately and applies long-context rates per request", () => {
  const usage = {
    inputTokens: 300_000,
    cachedInputTokens: 100_000,
    cacheWriteInputTokens: 50_000,
    outputTokens: 20_000,
    reasoningOutputTokens: 5_000,
    longContextInputTokens: 300_000,
    longContextCachedInputTokens: 100_000,
    longContextCacheWriteInputTokens: 50_000,
    longContextOutputTokens: 20_000,
    longContextReasoningOutputTokens: 5_000,
  };
  const breakdown = turnCreditBreakdown(usage, { model: SOL_61 });
  assert.deepEqual(breakdown, {
    input: 15,
    cache: 0.5,
    cacheWrite: 6.25,
    output: 5.625,
    reasoning: 1.875,
    estimate: 0,
    total: 29.25,
    priced: true,
  });
  assert.equal(turnCredits(usage, { model: SOL_61, serviceTier: "fast" }), 58.5);
  const formatted = formatTaskTokenUsage(usage, { model: SOL_61 });
  assert.match(formatted, /Запись кэша: 6,3 cr/u);
  assert.equal(
    turnCreditBreakdown({ inputTokens: 400_000 }, { model: SOL_61 }).total,
    20,
    "the sum of two short requests must not trigger a long-context premium",
  );
  assert.equal(turnCreditBreakdown({
    inputTokens: 1_000_000, cacheWriteInputTokens: 1_000_000,
  }, { model: SOL_61 }).total, 62.5, "cache-write input is not billed twice");
  assert.equal(turnCreditBreakdown({
    inputTokens: 1_000_000, cacheWriteInputTokens: 1_000_000,
  }, { model: SOL_6 }).cacheWrite, 62.5);
  const mixed = turnCreditBreakdown({
    inputTokens: 480_001, cachedInputTokens: 200_000, cacheWriteInputTokens: 50_000,
    outputTokens: 25_000, reasoningOutputTokens: 6_000,
    longContextInputTokens: 280_001, longContextCachedInputTokens: 100_000,
    longContextCacheWriteInputTokens: 50_000, longContextOutputTokens: 20_000,
    longContextReasoningOutputTokens: 5_000,
  }, { model: SOL_61 });
  assert.equal(mixed.reasoning, 2.125, "only long-request reasoning gets the premium");
  assert.equal(mixed.output, 6.625, "short-request output retains its ordinary rate");
  const shortReasoningOnly = turnCreditBreakdown({
    inputTokens: 480_001, outputTokens: 25_000, reasoningOutputTokens: 5_000,
    longContextInputTokens: 280_001, longContextOutputTokens: 20_000,
  }, { model: SOL_61 });
  assert.equal(shortReasoningOnly.output, 7.5);
  assert.equal(shortReasoningOnly.reasoning, 1.25);
  const longReasoningOnly = turnCreditBreakdown({
    inputTokens: 480_001, outputTokens: 25_000, reasoningOutputTokens: 5_000,
    longContextInputTokens: 280_001, longContextOutputTokens: 20_000,
    longContextReasoningOutputTokens: 5_000,
  }, { model: SOL_61 });
  assert.equal(longReasoningOnly.output, 6.875);
  assert.equal(longReasoningOnly.reasoning, 1.875);
  assert.equal(turnCreditBreakdown({
    inputTokens: 1_000_000, cacheWriteInputTokens: 1_000_000,
  }, { model: SOL, completedAt: "2026-09-29T00:00:00Z" }).cacheWrite, 125);
});

test("versioned model prices switch exactly at the verified boundary", () => {
  const current = { completedAt: MODEL_PRICE_CHANGE_EFFECTIVE_FROM };
  assert.deepEqual(modelPriceRates(ASTRA, current), {
    input: 10,
    cachedInput: 1,
    output: 50,
  });
  assert.deepEqual(modelPriceRates(SOL, current), {
    input: 4,
    cachedInput: 0.4,
    output: 20,
  });
  assert.deepEqual(modelCreditRates(SOL, { completedAt: BEFORE_PRICE_CHANGE }), {
    input: 125,
    cachedInput: 12.5,
    output: 750,
  });
  assert.deepEqual(modelCreditRates(SOL, current), {
    input: 100,
    cachedInput: 10,
    output: 500,
  });
  assert.deepEqual(modelCreditRates(SOL, { completedAt: AFTER_PRICE_CHANGE }), {
    input: 100,
    cachedInput: 10,
    output: 500,
  });
  assert.deepEqual(modelCreditRates("gpt-5.6-terra", current), {
    input: 50,
    cachedInput: 5,
    output: 300,
  });
  assert.deepEqual(modelCreditRates("codex-auto-review", current), {
    input: 50,
    cachedInput: 5,
    output: 300,
  });
  assert.deepEqual(modelCreditRates("gpt-5.6-luna", current), {
    input: 5,
    cachedInput: 0.5,
    output: 30,
  });
});

test("missing or malformed completion time keeps the oldest retained tariff", () => {
  const oldest = { input: 125, cachedInput: 12.5, output: 750 };
  assert.deepEqual(modelCreditRates(SOL), oldest);
  assert.deepEqual(modelCreditRates(SOL, { completedAt: "not-a-date" }), oldest);

  const returned = modelCreditRates(SOL);
  returned.input = 0;
  assert.deepEqual(modelCreditRates(SOL), oldest);
});

test("returned tariff objects cannot alter accounting at the historical boundary", () => {
  const before = { model: SOL, completedAt: BEFORE_PRICE_CHANGE };
  const after = { model: SOL, completedAt: "2026-09-08T05:00:00+05:00" };
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 };
  const dollars = modelPriceRates(SOL, after);
  const credits = modelCreditRates(SOL, after);
  dollars.input = 0;
  credits.input = 0;

  assert.equal(modelPriceRates(SOL, after).input, 4);
  assert.equal(modelCreditRates(SOL, after).input, 100);
  assert.equal(turnCreditBreakdown(usage, after).input, 100);
  assert.equal(turnCreditBreakdown(usage, before).input, 125);
});

test("current Astra usage is calculated from its exact category prices", () => {
  const usage = {
    inputTokens: 2_000_000,
    cachedInputTokens: 1_000_000,
    outputTokens: 1_000_000,
  };
  const completedAt = MODEL_PRICE_CHANGE_EFFECTIVE_FROM;
  assert.deepEqual(turnCreditBreakdown(usage, { model: ASTRA, completedAt }), {
    input: 250,
    cache: 25,
    cacheWrite: 0,
    output: 1_250,
    reasoning: 0,
    estimate: 0,
    total: 1_525,
    priced: true,
  });
});

test("credit calculation separates uncached input, cache, output and reasoning", () => {
  const breakdown = turnCreditBreakdown({
    inputTokens: 740_110,
    cachedInputTokens: 722_432,
    outputTokens: 3_059,
    reasoningOutputTokens: 974,
  }, { model: SOL });

  assert.deepEqual(breakdown, {
    input: 2.20975,
    cache: 9.0304,
    cacheWrite: 0,
    output: 1.56375,
    reasoning: 0.7305,
    estimate: 0,
    total: 13.5344,
    priced: true,
  });
  const formatted = formatTaskTokenUsage({
    inputTokens: 740_110,
    cachedInputTokens: 722_432,
    outputTokens: 3_059,
    reasoningOutputTokens: 974,
  }, { model: SOL });
  assert.match(formatted, /За поток: 13,5 cr/);
  assert.match(formatted, /Вход: 2,2 cr \(16,3%\)/);
  assert.match(formatted, /Кэш: 9,0 cr \(66,7%\)/);
  assert.match(formatted, /Запись кэша: 0 cr \(0%\)/);
  assert.match(formatted, /Выход: 1,6 cr \(11,6%\)/);
  assert.match(formatted, /Думы: 0,7 cr \(5,4%\)/);
  assert.equal(formatted.split("\n").length, 6);
});

test("credits use SI scales with one decimal", () => {
  assert.equal(formatCredits(999), "999 cr");
  assert.equal(formatCredits(1_000), "1,0 kcr");
  assert.equal(formatCredits(1_756_500), "1,8 Mcr");
  assert.equal(formatCredits(1_000_000_000), "1,0 Gcr");
  assert.equal(creditsFromUsd(4.5783), 114.4575);
  assert.equal(creditsFromUsd("0.04"), 1);
  assert.equal(creditsFromUsd(null), null);
  assert.equal(creditsFromUsd(-1), null);
});

test("Fast mode multiplies all priced token categories", () => {
  const usage = {
    inputTokens: 100_000,
    cachedInputTokens: 80_000,
    outputTokens: 10_000,
    reasoningOutputTokens: 4_000,
  };
  assert.equal(
    turnCredits(usage, { model: SOL, serviceTier: "fast" }),
    turnCredits(usage, { model: SOL }) * 2.5,
  );
  assert.equal(
    turnCredits(usage, { model: "gpt-5.4", serviceTier: "fast" }),
    turnCredits(usage, { model: "gpt-5.4" }) * 2,
  );
});

test("Spark is accounted as zero credits and unknown models stay unpriced", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  assert.deepEqual(turnCreditBreakdown(usage, {
    model: "gpt-5.3-codex-spark",
  }), {
    input: 0,
    cache: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    estimate: 0,
    total: 0,
    priced: true,
  });
  assert.match(
    formatTaskTokenUsage(usage, { model: "future-model" }),
    /нет тарифа для future-model/,
  );
  assert.deepEqual(turnCreditBreakdown(emptyTokenUsage(), {
    model: "<synthetic>",
  }), {
    input: 0,
    cache: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    estimate: 0,
    total: 0,
    priced: true,
  });
});

test("credit breakdowns and token counters add without losing fields", () => {
  assert.deepEqual(addCreditBreakdown(
    { ...emptyCreditBreakdown(), input: 1, total: 1 },
    { ...emptyCreditBreakdown(), cache: 2, total: 2 },
  ), {
    input: 1,
    cache: 2,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    estimate: 0,
    total: 3,
    priced: true,
  });
  assert.deepEqual(emptyTokenUsage(), {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
  });
  assert.deepEqual(normalizeTokenUsage({ inputTokens: 12.9, outputTokens: -1 }), {
    inputTokens: 12,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
  });
  assert.equal(tokenUsageDelta(
    normalizeTokenUsage({ inputTokens: 5 }),
    normalizeTokenUsage({ inputTokens: 10 }),
    { inputTokens: 3 },
  ).inputTokens, 3);
  assert.equal(addTokenUsage(
    normalizeTokenUsage({ inputTokens: 2 }),
    normalizeTokenUsage({ inputTokens: 4 }),
  ).inputTokens, 6);
});

test("credit details preserve Russian percentages across all journal rows", () => {
  const details = formatTaskCreditBreakdown({
    input: 1, cache: 2, cacheWrite: 0, output: 3, reasoning: 0, estimate: 1, total: 7,
  });
  assert.equal(details, [
    "📊 За поток: 7 cr",
    "Вход: 1 cr (14,3%)",
    "Кэш: 2 cr (28,6%)",
    "Запись кэша: 0 cr (0%)",
    "Выход: 3 cr (42,8%)",
    "Думы: 0 cr (0%)",
    "ImageGen: 1 cr (14,3%)",
  ].join("\n"));
});

test("turn formatting includes a fixed image generation credit estimate", () => {
  const estimateOnly = formatTurnTokenUsage({
    reported: false,
    usage: emptyTokenUsage(),
    estimatedCredits: 90,
  });
  assert.match(estimateOnly, /За поток: 90 cr/);
  assert.match(estimateOnly, /ImageGen: 90 cr \(100%\)/);
  assert.doesNotMatch(estimateOnly, /нет данных/);

  const combined = formatTurnTokenUsage({
    reported: true,
    model: SOL,
    usage: normalizeTokenUsage({
      inputTokens: 100_000,
      outputTokens: 10_000,
      reasoningOutputTokens: 4_000,
    }),
    estimatedCredits: 90,
  });
  assert.match(combined, /За поток: 110 cr/);
  assert.match(combined, /ImageGen: 90 cr \(81,8%\)/);
  assert.equal(formatTurnTokenUsage(null), "📊 Кредиты за поток: нет данных.");
});
