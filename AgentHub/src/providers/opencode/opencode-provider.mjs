import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { attachmentContentType, attachmentDescriptor, imageMatchesContentType, nativeAttachmentInput } from "../../domain/attachment-files.mjs";
import { appendRunActivity, replaceRunActivityGroups } from "../../domain/run-activity.mjs";
import { normalizedResponseAnnotationTarget, responseAnnotationTargetForMessages } from "../../domain/codex-response-annotation.mjs";
import { responseAnnotationFields } from "../../domain/response-annotation-prompt.mjs";
import { deferredInputText } from "../../domain/deferred-input.mjs";
import { openCodeBillingCycle, openCodeBudgetBalance, openCodeUsagePeriod } from "../../domain/opencode-billing-cycle.mjs";
import { markProviderFirstEvent, markProviderTurnAccepted, markProviderTurnContent,
  markProviderTurnRequested, taskRunIsActive } from "../../domain/task-runs.mjs";
import { providerReceiptTraceInput } from "../../domain/command-trace-span.mjs";
import { providerRetryReason, setProviderConnection } from "../../domain/provider-turn-connection.mjs";
import { unsupportedProviderSteer } from "../provider-turn-services.mjs";
import { OPEN_CODE_MODEL, OPEN_CODE_MODEL_LABEL } from "./opencode-server.mjs";
import { openCodeTerminalFailureFields, openCodeV2Final, openCodeV2Input, openCodeV2Response, openCodeV2Route, readOpenCodeV2Compaction,
  readOpenCodeV2Message, readOpenCodeV2Turn } from "./opencode-v2-session.mjs";
import {
  DOCX_MIME, PDF_MIME, ZIP_MIME, openCodeArchiveText, openCodePdfText, requireOpenCodePdf, validateNativeOpenCodePdf,
} from "./opencode-document-input.mjs";

const COMPACTION_ID_PREFIX = "msg_hub_compact_";

function turnIdFor(run, newest) {
  // OpenCode sorts message IDs. The prefix is time-ordered and the suffix
  // binds retries and readback to this exact Hub input.
  const mask = (1n << 48n) - 1n;
  const wallClock = (BigInt(Date.now()) << 12n) & mask;
  const retainedPrefix = /^msg_([a-f0-9]{12})/u.exec(newest)?.[1];
  const retained = retainedPrefix ? BigInt(`0x${retainedPrefix}`) : 0n;
  const time = (wallClock > retained ? wallClock : retained + 1n).toString(16).padStart(12, "0");
  const original = String(run.clientUserMessageId ?? run.id);
  const suffix = createHash("sha256").update(original).digest("hex").slice(0, 24);
  return `msg_${time}${suffix}`;
}

function v2MessageId(scope, owner, clientUserMessageId) {
  const digest = createHash("sha256").update(scope).update("\0").update(owner)
    .update("\0").update(clientUserMessageId).digest("hex");
  return `msg_${digest.slice(0, 36)}`;
}

const OPEN_CODE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const OPEN_CODE_TEXT_TYPES = new Set(["text/plain", "text/markdown", "text/csv", "application/json", "application/xml"]);
const OPEN_CODE_ATTACHMENT_FORMATS = "OpenCode принимает PDF, DOCX, ZIP с текстом UTF-8, PNG, JPEG, GIF, WebP и текстовые файлы UTF-8 (.txt, .md, .csv, .json, .xml).";
const PDF_DATA_PREFIX = "data:application/pdf;base64,";

function unsentTurn(error) {
  return Object.assign(new Error(error?.message ?? String(error), { cause: error }), {
    code: error?.code,
    deliveryOutcome: "not-sent",
  });
}

function attachmentError(code, message) {
  return Object.assign(new Error(message), { code });
}

function filePart(bytes, mime, filename) {
  return { type: "file", mime, filename, url: `data:${mime};base64,${bytes.toString("base64")}` };
}

async function messageParts(input) {
  if (typeof input === "string") return [{ type: "text", text: input }];
  if (!Array.isArray(input)) throw new TypeError("Invalid OpenCode message input");
  const parts = [];
  for (const item of nativeAttachmentInput(input)) {
    if (item?.type === "text") {
      parts.push({ type: "text", text: String(item.text ?? "") });
      continue;
    }
    const file = item?.path;
    const mime = typeof file === "string" ? attachmentContentType(file) : "";
    const image = item?.type === "localImage" && OPEN_CODE_IMAGE_TYPES.has(mime);
    const text = item?.type === "localFile" && OPEN_CODE_TEXT_TYPES.has(mime);
    const pdf = item?.type === "localFile" && mime === PDF_MIME;
    const archive = item?.type === "localFile" && (mime === DOCX_MIME || mime === ZIP_MIME);
    if (!image && !text && !pdf && !archive) throw attachmentError("ERR_OPENCODE_ATTACHMENT_TYPE", OPEN_CODE_ATTACHMENT_FORMATS);
    const bytes = await readFile(file).catch(() => null);
    if (image && (!bytes || !imageMatchesContentType(bytes, mime))) {
      throw attachmentError("ERR_OPENCODE_IMAGE_READ", "OpenCode не удалось прочитать изображение.");
    }
    if (text && (!bytes || !isUtf8(bytes) || bytes.includes(0))) {
      throw attachmentError("ERR_OPENCODE_TEXT_READ", "OpenCode не удалось прочитать файл как текст UTF-8.");
    }
    // The pinned OpenCode version expands text/plain data URLs directly into
    // the model input without opening a filesystem path or requesting tool access.
    if (pdf) requireOpenCodePdf(bytes);
    const filename = attachmentDescriptor(file)?.name ?? path.basename(file);
    parts.push(filePart(archive ? await openCodeArchiveText(bytes, mime) : bytes, text || archive ? "text/plain" : mime, filename));
  }
  return parts;
}

async function prepareOpenCodePdfParts(parts, native) {
  const converted = [];
  for (const part of parts) {
    if (part.type !== "file" || part.mime !== PDF_MIME) converted.push(part);
    else {
      const bytes = Buffer.from(part.url.slice(PDF_DATA_PREFIX.length), "base64");
      if (native) {
        await validateNativeOpenCodePdf(bytes);
        converted.push(part);
      } else {
        converted.push(filePart(await openCodePdfText(bytes), "text/plain", part.filename));
      }
    }
  }
  return converted;
}

async function prepareAttachmentCapabilities(parts, model) {
  if (parts.some(part => part.type === "file" && OPEN_CODE_IMAGE_TYPES.has(part.mime)) && model.acceptsImages !== true) {
    throw attachmentError("ERR_OPENCODE_MODEL_NO_IMAGE", "Выбранная модель OpenCode не принимает изображения.");
  }
  return parts.some(part => part.type === "file" && part.mime === PDF_MIME)
    ? prepareOpenCodePdfParts(parts, model.acceptsPdf === true) : parts;
}

async function observeEvents(response, observe) {
  const stream = response.body.pipeThrough(new TextDecoderStream());
  let pending = "";
  for await (const chunk of stream) {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newline).trimEnd();
      pending = pending.slice(newline + 1);
      if (line.startsWith("data: ")) observe(JSON.parse(line.slice(6)));
    }
    if (pending.length > 2_000_000) throw new Error("OpenCode event exceeds the pilot limit");
  }
}

function endpoint(threadId) {
  if (!/^ses_[\w-]+$/u.test(threadId)) throw new Error("Invalid OpenCode session identity");
  return `/session/${encodeURIComponent(threadId)}`;
}

function isAssistantForTurn(info, threadId, turnId) {
  return info?.role === "assistant" && info.sessionID === threadId && info.parentID === turnId;
}

function nativeStepTime(part, assistantStartedAt, upperBound) {
  // OpenCode 1.17.13 creates a step-finish PartID at the end of each model call.
  // Its 48-bit prefix contains milliseconds * 4096 plus a counter, modulo 2^48.
  const timestampPeriod = 2 ** 36;
  const encoded = /^prt_([a-f0-9]{12})[0-9A-Za-z]{14}$/u.exec(part?.id ?? "")?.[1];
  if (!encoded || !Number.isSafeInteger(assistantStartedAt) || assistantStartedAt <= 0
    || !Number.isSafeInteger(upperBound) || upperBound < assistantStartedAt
    || upperBound - assistantStartedAt >= timestampPeriod) return null;
  const withinPeriod = Math.floor(Number.parseInt(encoded, 16) / 4096);
  const inStartPeriod = assistantStartedAt - assistantStartedAt % timestampPeriod + withinPeriod;
  const timestamp = inStartPeriod < assistantStartedAt ? inStartPeriod + timestampPeriod : inStartPeriod;
  return timestamp <= upperBound ? timestamp : null;
}

function finishFromMessage(message, threadId, turnId) {
  const info = message?.info;
  const parts = message?.parts ?? [];
  if (!isAssistantForTurn(info, threadId, turnId) || !Array.isArray(parts)) return null;
  const error = info.error?.name;
  const status = error === "MessageAbortedError" ? "aborted" : error ? "failed" : "completed";
  return {
    status,
    ...openCodeTerminalFailureFields(info.error, status),
    answer: parts.filter(part => part?.type === "text").map(part => part.text).join("\n"),
    responseItemId: info.id,
  };
}

export function createOpenCodeProvider({ server, creationTarget, saveState, reindexRun, complete, compactions, worktreeRecovery,
  progress = () => {}, warn = () => {}, measure = async (_run, _stage, operation) => operation(),
  commandTrace,
  observeTerminal = () => {},
  pendingManualSteers = () => [],
  wakeManualSteer = () => {},
  runForSteer = () => null,
  traceSteer = () => {},
  measureAccount = (_trace, _stage, operation) => operation(),
  resolveSystemInstructions = async () => undefined,
  resolveSpendScope = () => undefined,
  listHubTools, callHubTool, readClaimedProjectRoot, readTaskStartProjectRoot, assertTaskStartOwner,
  resolveModel = async () => ({ providerID: "openai", modelID: OPEN_CODE_MODEL, label: OPEN_CODE_MODEL_LABEL }) }) {
  const active = new Map();
  const transientCompactionBilling = new Map();
  // The terminal writer can still be delivering its outbox after the exact
  // durable lifecycle has given up admission. Keep its write ownership separate
  // from availability, which still requires a fresh native activity read.
  const admissionReleased = state => Boolean(state?.confirmedTerminal
    && state.run.completionPrepared === true && state.run.admissionSlotReleased === true);
  const reservesAdmission = state => state != null && !admissionReleased(state);
  const hasAdmissionReservations = () => [...active.values()].some(reservesAdmission);
  const hasNativeCompaction = () => Boolean(compactions?.snapshot().some(([, record]) =>
    record.status === "running" && record.id.startsWith(COMPACTION_ID_PREFIX)));
  let feed;
  let afterAbort;
  let creating = 0;
  const canConfigureServer = () => !creating && ![...active.values()].some(state => !state.settling)
    && !hasNativeCompaction();

  if (readClaimedProjectRoot || readTaskStartProjectRoot) server.mayUseClaimedWorktree = (sessionID, resources) => {
    const state = active.get(sessionID);
    if (!state?.posting || state.settling || !server.ownsConnection(state.connection)) return false;
    let root = readClaimedProjectRoot?.(state.run);
    if (!root && state.taskStartRoot) {
      try { assertTaskStartOwner?.(state.run); } catch { return false; }
      root = state.taskStartRoot;
    }
    return Boolean(root && resources.length && resources.every(resource => {
      // OpenCode requests a directory as "absolute/path/*".
      const directory = resource.endsWith("/*") ? resource.slice(0, -2) : resource;
      if (!path.isAbsolute(directory)) return false;
      const relative = path.relative(root, directory);
      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    }));
  };

  if (listHubTools && callHubTool) {
    server.listHubTools = listHubTools;
    server.callHubTool = async ({ tool, arguments: args, sessionID, messageID, callID }) => {
      const state = active.get(sessionID);
      if (!callID || !state?.posting || state.settling || !server.ownsConnection(state.connection)) return null;
      const dispatch = () => {
        const calls = state.hubToolCalls ??= new Map();
        const key = JSON.stringify([messageID, callID]);
        if (!calls.has(key)) {
          calls.set(key, Promise.resolve().then(() => {
            if (active.get(sessionID) !== state || state.settling || !server.ownsConnection(state.connection)) return null;
            return callHubTool(state.run, tool, args, callID);
          }));
        }
        return calls.get(key);
      };
      if (state.connection.v2) {
        const view = await readV2Turn(state);
        if (active.get(sessionID) !== state || state.settling || view?.terminal
          || !server.ownsConnection(state.connection)) return null;
        const message = view?.steps.find(item => item.id === messageID);
        const matching = message?.content?.some(part => {
          if (part.type !== "tool" || part.id !== callID || part.name !== tool || part.state?.status !== "running") return false;
          return isDeepStrictEqual(part.state.input, args);
        });
        return matching ? dispatch() : null;
      }
      const route = endpoint(sessionID) + "/message/" + encodeURIComponent(messageID);
      const message = await state.connection.request(route, {
        directory: state.directory, signal: AbortSignal.timeout(6000),
      });
      if (active.get(sessionID) !== state || state.settling || !server.ownsConnection(state.connection)
        || message?.info?.id !== messageID || !isAssistantForTurn(message.info, sessionID, state.turnId)) return null;
      const parts = Array.isArray(message.parts) ? message.parts : [];
      const matching = parts.find(part => {
        if (part.type !== "tool" || part.callID !== callID || part.tool !== tool || part.sessionID !== sessionID
          || part.messageID !== messageID || part.state?.status !== "running") return false;
        return isDeepStrictEqual(part.state.input, args);
      });
      return matching ? dispatch() : null;
    };
  }

  function openAISpendState(connection, target) {
    const spendGeneration = connection.credentialGenerations?.get("openai");
    if (!spendGeneration) return {};
    let spendScope;
    try { spendScope = resolveSpendScope(target); }
    catch { warn("OpenCode spend scope could not be resolved"); }
    return { spendGeneration, spendScope };
  }

  function recordSpend(state, part, assistantStartedAt, upperBound) {
    if (!state.spendGeneration || part?.type !== "step-finish") return;
    const write = server.spend?.record(
      state.spendGeneration, part, nativeStepTime(part, assistantStartedAt, upperBound), state.spendScope,
    );
    write?.catch(() => warn("OpenCode observed spend could not be saved"));
  }

  function readMessageSpend(state, message) {
    const info = message?.info;
    if (!isAssistantForTurn(info, state.run.threadId, state.turnId) || info.providerID !== "openai") return;
    for (const part of Array.isArray(message.parts) ? message.parts : []) {
      if (part.sessionID === info.sessionID && part.messageID === info.id) {
        recordSpend(state, part, info.time?.created, info.time?.completed);
      }
    }
  }

  async function accountBudgetCycle(monthlyBudget, generation, timed = (_stage, operation) => operation()) {
    if (!monthlyBudget) return null;
    const cycle = openCodeBillingCycle(server.spend.now(), monthlyBudget.resetDay);
    const usage = generation ? await timed("opencode-account-spend-cycle", () => server.spend.usage(generation, cycle))
      .catch(() => null) : null;
    return { ...cycle, usage, balance: openCodeBudgetBalance(monthlyBudget.cents, usage?.usd) };
  }

  async function currentOpenCodeLimit() {
    const account = await server.readOpenAIBudgetIdentity();
    if (!account) return null;
    const [budget] = await server.budgets.withBudgets([{ id: "openai", saved: true }]);
    const cycle = await accountBudgetCycle(budget.monthlyBudget, account.generation);
    const current = await server.readOpenAIBudgetIdentity();
    if (!current || current.generation !== account.generation) return null;
    const remainingPercent = cycle?.balance?.remainingPercent ?? null;
    const status = budget.monthlyBudgetUnavailable ? "budget-unavailable"
      : !budget.monthlyBudget ? "budget-not-set" : remainingPercent === null ? "spend-unknown" : "";
    return { remainingPercent, resetsAt: cycle?.to ?? null, status };
  }

  async function accountDetails(providers, generation, timed) {
    const configured = await timed("opencode-account-budget", () => server.budgets.withBudgets(providers));
    const account = configured.find(provider => provider.id === "openai" && provider.saved);
    const estimate = generation && await timed("opencode-account-spend-month", () => server.spend.estimate(generation)).catch(() => {
      warn("OpenCode observed spend could not be read");
      return null;
    });
    const budgetCycle = await accountBudgetCycle(account?.monthlyBudget, generation, timed);
    return configured.map(provider => {
      return { ...provider, monthlySpend: provider.id === "openai" ? estimate ?? null : null,
        ...(provider === account && budgetCycle ? { budgetCycle } : {}),
      };
    });
  }

  async function connectedAccountDetails(connection, providers, timed) {
    const details = await accountDetails(providers, connection.credentialGenerations?.get("openai"), timed);
    if (!server.ownsConnection(connection)) throw new Error("Подключение OpenCode изменилось. Повторите операцию.");
    return { providers: details };
  }

  async function savedAccountDetails(timed, accounts) {
    const saved = accounts ?? await timed("opencode-account-vault", () => server.readSavedAccounts());
    const providers = [...saved.keys()].map(id => ({
      id, name: id === "openai" ? "OpenAI" : id === "anthropic" ? "Anthropic" : id, saved: true, models: [],
    }));
    const details = await accountDetails(providers, saved.get("openai"), timed);
    const current = await timed("opencode-account-vault-confirm", () => server.readSavedAccounts());
    if (saved.size !== current.size || [...saved].some(([id, generation]) => current.get(id) !== generation)) {
      throw new Error("Подключение OpenCode изменилось. Повторите операцию.");
    }
    return { providers: details };
  }

  let catalogRead = null;
  function readCatalog(commandId, section) {
    const timed = (stage, work, requestTraceId) => commandId
      ? measureAccount({ commandId, section, requestTraceId }, stage, work) : work();
    if (catalogRead) {
      const pending = catalogRead;
      return timed("opencode-account-catalog-join", () => pending.promise, pending.commandId);
    }
    const pending = { commandId };
    pending.promise = (async () => {
      const connection = await timed("opencode-account-connect", () => server.connect());
      const providers = await timed("opencode-account-catalog",
        () => server.refreshProviders(connection, canConfigureServer, timed));
      const current = await timed("opencode-account-recheck", () => server.connect());
      const catalog = current === connection ? providers : await timed("opencode-account-catalog",
        () => server.providers(current, { measure: timed }));
      if (!server.ownsConnection(current)) throw new Error("Подключение OpenCode изменилось. Повторите операцию.");
      return { connection: current, providers: catalog };
    })().finally(() => {
      if (catalogRead === pending) catalogRead = null;
    });
    catalogRead = pending;
    return pending.promise;
  }

  async function readBeforeDispatch(read) {
    const connection = await server.connect();
    const canReconnect = () => !hasAdmissionReservations() && !creating && !hasNativeCompaction();
    const signal = afterAbort === connection && canReconnect() ? AbortSignal.timeout(2_000) : undefined;
    try {
      const value = await read(connection, signal);
      const current = await server.connect();
      return current === connection ? { connection, value }
        : { connection: current, value: await read(current) };
    } catch (error) {
      if (!signal?.aborted || !canReconnect()) throw error;
      // The previous turn has an exact terminal. An unanswered idle read can
      // recover the private server before any provider input is dispatched.
      const replacement = await server.reconnect(connection);
      if (afterAbort === connection) {
        afterAbort = null;
        warn("OpenCode reconnected after an unanswered idle read");
      }
      return { connection: replacement, value: await read(replacement) };
    }
  }

  // The global feed serves all directories. Only the exact active owner consumes an event.
  function ensureEventFeed(connection) {
    if (feed?.connection === connection) return feed.ready;
    const current = { connection };
    feed = current;
    const forget = () => {
      if (feed === current) feed = null;
    };
    current.ready = (async () => {
      const controller = new AbortController();
      const handshake = setTimeout(() => controller.abort(), 15_000);
      try {
        const route = connection.v2 ? "/api/event?types=session.retry.scheduled" : "/global/event";
        const response = await connection.request(route, { open: true, signal: controller.signal })
          .finally(() => clearTimeout(handshake));
        if (connection.v2 && !response.headers?.get("content-type")?.startsWith("text/event-stream")) {
          await response.body?.cancel();
          return forget();
        }
        void observeEvents(response, envelope => {
          if (connection.v2) return onV2RetryEvent(connection, envelope);
          const event = envelope?.payload;
          const props = event?.properties;
          const session = props?.info?.sessionID ?? props?.part?.sessionID ?? props?.sessionID;
          const state = active.get(session);
          if (state?.connection === connection && !state.settling && typeof envelope.directory === "string"
            && path.relative(state.directory, envelope.directory) === "") onEvent(state, event);
        }).catch(() => {
          if (!connection.lifetime.aborted) warn("OpenCode event stream closed");
        }).finally(() => {
          if (feed !== current) return;
          forget();
          for (const state of active.values()) {
            if (state.connection === connection && state.accepted) {
              updateConnection(state, { state: "lost" });
            }
          }
        });
      } catch (error) {
        forget();
        throw error;
      }
    })();
    return current.ready;
  }

  async function assertSessionDirectory(session, directory) {
    const actual = await server.assertDirectory(session?.directory);
    if (path.relative(directory, actual) !== "") {
      throw new Error("Рабочая папка сессии OpenCode не совпадает с папкой потока");
    }
  }

  async function readSession({ request, v2 }, threadId, directory, signal) {
    const result = await request(v2 ? openCodeV2Route(threadId) : endpoint(threadId), { directory, signal });
    const session = v2 ? { ...result.data, directory: result.data?.location?.directory } : result;
    if (session?.id !== threadId) throw new Error("OpenCode session identity changed");
    await assertSessionDirectory(session, directory);
  }

  function supportsActiveClaim(run) {
    const state = active.get(run.threadId);
    return Boolean(readClaimedProjectRoot && state?.run === run && state.connection.v2);
  }

  async function createTask(target = creationTarget()) {
    const directory = await server.assertDirectory(target.projectRoot);
    creating += 1;
    try {
      const connection = await server.connect();
      if (!server.ownsConnection(connection)) throw new Error("OpenCode connection is stopping");
      const title = target.title || "OpenCode";
      const result = await connection.request(connection.v2 ? "/api/session" : "/session", {
        directory, method: "POST", body: connection.v2 ? { title, location: { directory } } : { title },
      });
      const session = connection.v2 ? { ...result.data, directory: result.data?.location?.directory } : result;
      endpoint(session.id);
      await assertSessionDirectory(session, directory);
      return { provider: "opencode", threadId: session.id, projectRoot: directory, title: session.title };
    } finally {
      creating -= 1;
    }
  }

  function onEvent(state, event) {
    const { run, turnId, assistantIds, parts } = state;
    const props = event?.properties;
    const info = props?.info;
    if (event?.type === "session.status" && props?.sessionID === run.threadId
      && state.accepted && props.status?.type === "retry") {
      const next = props.status.next;
      if (Number.isSafeInteger(next)) {
        if (next <= (state.v1RetryNext ?? 0)) return;
        state.v1RetryNext = next;
      }
      if (state.v1RetryAmbiguous) return;
      updateConnection(state, {
        state: "retrying", providerId: state.model.providerID, attempt: props.status.attempt,
        reason: providerRetryReason({ message: props.status.message }),
      });
      return;
    }
    if (event?.type === "message.updated" && info?.sessionID === run.threadId) {
      if (info.id === turnId && info.role === "user") state.accept(info.time?.created);
      const exactAssistant = isAssistantForTurn(info, run.threadId, turnId);
      const foreignAssistant = info.role === "assistant" && Boolean(info.parentID) && !exactAssistant;
      if (foreignAssistant) assistantIds.delete(info.id);
      if (state.accepted && ((info.role === "user" && info.id !== turnId) || foreignAssistant)) {
        state.v1RetryAmbiguous = true;
        if (run.providerStart?.connection?.state === "retrying") updateConnection(state, null);
      }
      if (exactAssistant) assistantIds.add(info.id);
      if (exactAssistant && info.providerID === "openai") {
        state.spendAssistantStarts?.set(info.id, info.time?.created);
      }
      if (state.posting && exactAssistant && info.error && info.time?.completed && info.finish !== "tool-calls") {
        state.accept();
        const terminal = finishFromMessage({ info }, run.threadId, turnId);
        void settleTurn(state, terminal).catch(() => warn("OpenCode terminal persistence failed"));
      }
      return;
    }
    const part = props?.part ?? props;
    if (part?.sessionID !== run.threadId || !assistantIds.has(part.messageID)) return;
    if (event.type === "message.part.updated" && state.spendAssistantStarts?.has(part.messageID)) {
      recordSpend(state, part, state.spendAssistantStarts.get(part.messageID), props.time);
    }
    if (!state.accepted) state.accept();
    const text = event.type === "message.part.delta" && part.field === "text" ? part.delta
      : event.type === "message.part.updated" && part.type === "text" ? part.text : null;
    observeModelProgress(run, turnId, event.type, text);
    if (event.type === "message.part.delta" && part.field === "text" && part.delta) {
      parts.set(part.partID, (parts.get(part.partID) ?? "") + part.delta);
      run.responseText = [...parts.values()].join("\n");
      continueV1Turn(state);
      progress(run);
    } else if (event.type === "message.part.updated" && part.type === "text") {
      if (part.text && parts.get(part.id) !== part.text) continueV1Turn(state);
      parts.set(part.id, part.text ?? "");
      run.responseText = [...parts.values()].join("\n");
      progress(run);
    } else if (event.type === "message.part.updated" && part.type === "tool") {
      const nativeStatus = part.state?.status;
      const status = nativeStatus === "completed" ? "completed" : nativeStatus === "error" ? "failed" : "running";
      if (run.activities?.find(activity => activity.id === part.id)?.status !== status) continueV1Turn(state);
      appendRunActivity(run, {
        id: part.id, type: "tool", label: part.tool,
        status,
      });
      progress(run);
    }
  }

  function continueV1Turn(state) {
    state.v1RetryAmbiguous = false;
    updateConnection(state, null);
  }

  function updateConnection(state, observation) {
    const { run } = state;
    if (active.get(run.threadId) !== state || state.settling || run.turnId !== state.turnId) return;
    if (setProviderConnection(run, observation)) progress(run);
  }

  function observeModelProgress(run, turnId, method, text) {
    const occurredAt = Date.now();
    const traced = commandTrace?.recordBestEffort
      ? stage => {
        const span = providerReceiptTraceInput(run, turnId, stage, occurredAt, "hub-received");
        if (span) commandTrace.recordBestEffort(span);
      } : () => {};
    if (markProviderFirstEvent(run, { turnId, method, occurredAt, observedAtHub: true })) traced("first-event");
    if (typeof text !== "string" || !text.trim()) return;
    const first = !run.providerStart?.firstVisibleAtMs;
    if (markProviderTurnContent(run, { turnId, occurredAt, kind: "answer", visible: true, observedAtHub: true }) && first) {
      traced("first-content");
      traced("first-visible");
    }
  }

  function onV2RetryEvent(connection, event) {
    if (event?.type !== "session.retry.scheduled") return;
    const { data, durable, location } = event;
    const state = active.get(data?.sessionID);
    if (!state?.posting || state.connection !== connection || state.settling
      || durable?.aggregateID !== state.run.threadId || durable.version !== 1
      || !Number.isSafeInteger(durable.seq) || durable.seq <= (state.v2RetryEvent?.seq ?? -1)
      || typeof data.assistantMessageID !== "string" || data.assistantMessageID.length > 256
      || (typeof location?.directory === "string" && path.relative(state.directory, location.directory) !== "")) return;
    // Keep only bounded fields. The exact message-group read below binds
    // this assistant to the admitted input and rejects stale observations.
    state.v2RetryEvent = {
      seq: durable.seq, assistantId: data.assistantMessageID, attempt: data.attempt, at: data.at,
      reason: providerRetryReason({ status: data.error?.status, code: data.error?.type, message: data.error?.message }),
    };
    const step = state.v2ProgressStep;
    if (state.accepted && step?.id === data.assistantMessageID && Number.isSafeInteger(event.created)
      && Math.max(step.time?.firstToken ?? 0, step.time?.streamed ?? 0, step.time?.completed ?? 0) < event.created) {
      updateConnection(state, { state: "retrying", providerId: step.providerId,
        attempt: state.v2RetryEvent.attempt, reason: state.v2RetryEvent.reason });
    }
  }

  async function readNativeActivity(connection, threadId, directory, signal) {
    const status = await connection.request(connection.v2 ? "/api/session/active" : "/session/status", { directory, signal });
    const sessions = connection.v2 ? status?.data : status;
    if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) {
      throw new Error("Invalid OpenCode session activity");
    }
    return sessions[threadId] ? sessions[threadId].type || "unknown" : undefined;
  }

  async function v2SessionBusy(connection, threadId, directory, signal) {
    const route = openCodeV2Route(threadId);
    const [activity, inbox] = await Promise.all([
      readNativeActivity(connection, threadId, directory, signal),
      connection.request(`${route}/inbox`, { directory, signal }),
    ]);
    return Boolean((activity && activity !== "idle") || !Array.isArray(inbox.data) || inbox.data.length);
  }

  async function relocateClosedWorktree({ threadId, from, to }, { authorize, admitted, trace, ownsReservation }, mayRecoverWorktree) {
    const directory = await server.assertDirectory(to);
    if (path.relative(to, directory) !== "") return "refused";
    const connection = await trace("opencode-worktree-connect", () => server.connect());
    if (!connection.v2) return "refused";
    const route = openCodeV2Route(threadId);
    const signal = AbortSignal.timeout(10_000);
    const readLocation = () => trace("opencode-worktree-read", async () => {
      const { data } = await connection.request(route, { directory, signal });
      return data?.id === threadId && path.isAbsolute(data.location?.directory ?? "") ? data.location.directory : null;
    });
    try {
      const location = await readLocation();
      if (!server.ownsConnection(connection)) return "waiting";
      if (!location) return "refused";
      if (path.relative(location, directory) === "") return admitted ? "confirmed" : "refused";
      if (path.relative(location, from) !== "") return "refused";
      if (reservesAdmission(active.get(threadId))) return "waiting";
      const busy = await trace("opencode-worktree-idle", () => v2SessionBusy(connection, threadId, directory, signal));
      // A queued move can take effect as the inbox drains. Read its actual
      // location again; an empty inbox has no authority to clear a lost POST.
      const latest = await readLocation();
      if (!server.ownsConnection(connection)) return "waiting";
      if (latest && path.relative(latest, directory) === "") return admitted ? "confirmed" : "refused";
      if (!latest || path.relative(latest, from) !== "") return "refused";
      // The native move API does not take an idempotency key. With a durable
      // reservation, recovery can observe the original effect but cannot send it.
      if (admitted || busy || reservesAdmission(active.get(threadId))) return "waiting";
      if (!await authorize()) return "refused";
      const dispatch = await trace("opencode-worktree-move", async () => {
        if (!mayRecoverWorktree() || !server.ownsConnection(connection) || reservesAdmission(active.get(threadId))) return "waiting";
        // The last Git read can yield to a catalog mutation. Check the exact
        // binding again in the same synchronous step that invokes native POST.
        if (!ownsReservation()) return "refused";
        await connection.request(`${route}/move`, {
          method: "POST", directory, body: { directory, delivery: "queue" }, signal,
        });
        return "sent";
      }, state => ({ state }));
      if (dispatch !== "sent") return dispatch;
      const moved = await readLocation();
      if (!server.ownsConnection(connection)) return "waiting";
      if (moved && path.relative(moved, directory) === "") return "confirmed";
      return moved && path.relative(moved, from) === "" ? "waiting" : "refused";
    } catch (error) {
      if ([400, 403, 404, 405, 501].includes(error.status)) return "refused";
      throw error;
    }
  }

  async function storeCompactionOutcome(threadId, id, result) {
    await compactions.mutate(threadId, async () => {
      const current = compactions.get(threadId);
      if (current?.id !== id || !["running", "unknown"].includes(current.status)) return;
      const transient = transientCompactionBilling.get(threadId);
      const spend = compactions.operationStore?.get(id)?.metadata?.openCodeSpend
        ?? (transient?.id === id ? transient.spend : null);
      if (spend?.spendGeneration && result?.providerID === "openai" && result.completedAt) {
        try {
          await server.spend?.record(spend.spendGeneration, {
            type: "step-finish", id: `prt_${id}`, cost: result.cost, tokens: result.tokens,
          }, result.completedAt, spend.spendScope);
        } catch (error) {
          // Keep the original operation and attribution eligible for readback
          // until the idempotent accounting write succeeds.
          compactions.markUnknown(threadId, id);
          throw error;
        }
      }
      if (result?.status === "completed") {
        compactions.complete(threadId, { operationId: id, completedAt: result.completedAt });
      } else if (result?.status === "failed") {
        compactions.fail(threadId, id);
      } else {
        compactions.markUnknown(threadId, id);
      }
      if (result && transient?.id === id) transientCompactionBilling.delete(threadId);
    });
  }

  async function settleV2Compaction(connection, threadId, directory, id) {
    const signal = AbortSignal.timeout(compactions.timeoutMs);
    const proof = () => readOpenCodeV2Compaction(connection.request, threadId, directory, id, signal);
    let result;
    try {
      result = await proof();
      if (!result) {
        await connection.request(`/api/experimental/session/${encodeURIComponent(threadId)}/wait`, {
          method: "POST", directory, open: true, signal,
        });
        result = await proof();
      }
    } catch (error) {
      warn(`Unable to read OpenCode compaction result: ${error.message}`);
    }
    await storeCompactionOutcome(threadId, id, result);
  }

  async function settleV1Compaction(connection, threadId, directory, id, { anchor, model }, spendState) {
    const route = endpoint(threadId);
    const signal = AbortSignal.timeout(compactions.timeoutMs);
    let result;
    let admitted = false;
    try {
      const response = await connection.request(`${route}/summarize`, {
        method: "POST", directory, open: true, signal,
        body: { providerID: model.providerID, modelID: model.modelID, auto: false },
      });
      admitted = await response.json() === true;
      if (admitted) {
        const messages = await connection.request(`${route}/message?limit=8`, { directory, signal });
        const after = anchor === undefined ? -1 : messages.findIndex(message => message.info?.id === anchor);
        const recent = anchor === undefined || after >= 0 ? messages.slice(after + 1) : [];
        const requests = recent.filter(message => message.info?.sessionID === threadId && message.info.role === "user"
          && message.parts?.some(part => part.type === "compaction" && part.auto === false));
        if (requests.length === 1) {
          const summaries = recent.filter(message => message.info?.summary === true
            && isAssistantForTurn(message.info, threadId, requests[0].info.id));
          if (summaries.length === 1) {
            const { info, parts } = summaries[0];
            readMessageSpend({ ...spendState, run: { threadId }, turnId: requests[0].info.id }, summaries[0]);
            if (info.error) result = { status: "failed" };
            else if (info.finish && info.time?.completed && parts?.some(part => part.type === "text" && part.text?.trim())) {
              result = { status: "completed", completedAt: info.time.completed };
            }
          }
        }
      }
    } catch (error) {
      if (!admitted && [400, 401, 403, 404, 409].includes(error.status)) result = { status: "failed" };
      else warn(`Unable to read OpenCode compaction result: ${error.message}`);
    }
    await storeCompactionOutcome(threadId, id, result);
  }

  async function startManualCompaction(target, { beforePercent } = {}) {
    const { threadId, streamId } = target;
    const directory = await server.assertDirectory(target.projectRoot);
    const { connection, value: preparation } = await readBeforeDispatch(async (connection, signal) => {
      await readSession(connection, threadId, directory, signal);
      if (connection.v2) return { busy: await v2SessionBusy(connection, threadId, directory, signal) };
      const activity = await readNativeActivity(connection, threadId, directory, signal);
      if (activity && activity !== "idle") return { busy: true };
      const model = await resolveModel(connection, target);
      const recent = await connection.request(`${endpoint(threadId)}/message?limit=1`, { directory, signal });
      if (!Array.isArray(recent) || (recent.length && recent[0]?.info?.sessionID !== threadId)) {
        throw new Error("Не удалось подтвердить историю сессии OpenCode");
      }
      return { model, anchor: recent.at(-1)?.info?.id };
    });
    if (preparation.busy || reservesAdmission(active.get(threadId))) {
      return { accepted: false, message: "Поток занят: дождись завершения текущего хода" };
    }
    const id = `${COMPACTION_ID_PREFIX}${randomUUID().replaceAll("-", "")}`;
    const spendState = openAISpendState(connection, target);
    const record = await compactions.mutate(threadId, () => {
      if (compactions.isRunning(threadId)) return null;
      return compactions.begin(threadId, {
        streamId, itemId: id, origin: "manual", beforePercent,
        ...(connection.v2 && spendState.spendGeneration && { operationMetadata: { openCodeSpend: spendState } }),
      });
    });
    if (!record) return { accepted: false, message: "Контекст OpenCode уже сворачивается" };
    if (!server.ownsConnection(connection) || reservesAdmission(active.get(threadId))) {
      await storeCompactionOutcome(threadId, id, { status: "failed" });
      return { accepted: false, message: "Сессия OpenCode изменилась: повтори свёртку" };
    }
    const reportWriteFailure = error => warn(`Unable to store OpenCode compaction result: ${error.message}`);
    if (!connection.v2) {
      void settleV1Compaction(connection, threadId, directory, id, preparation, spendState).catch(reportWriteFailure);
      return { accepted: true, compactionId: id };
    }
    if (!compactions.operationStore && spendState.spendGeneration) {
      transientCompactionBilling.set(threadId, { id, spend: spendState });
    }
    let admitted = false;
    try {
      const { data } = await connection.request(`${openCodeV2Route(threadId)}/compact`, {
        method: "POST", directory, body: { id },
      });
      admitted = data?.id === id && data.sessionID === threadId && data.type === "compaction";
    } catch (error) {
      if ([400, 401, 403, 404, 409].includes(error.status)) {
        await storeCompactionOutcome(threadId, id, { status: "failed" });
        throw error;
      }
    }
    void settleV2Compaction(connection, threadId, directory, id).catch(reportWriteFailure);
    return { accepted: true, compactionId: id,
      ...(!admitted ? { message: "Hub проверяет, принял ли OpenCode запрос свёртки" } : {}) };
  }

  async function prepareV2Turn(state, model, system, route) {
    const { directory, connection, run } = state;
    const { request } = connection;
    if (await v2SessionBusy(connection, run.threadId, directory)) {
      throw new Error("В сессии OpenCode уже выполняется или ожидает ввод.");
    }
    const instruction = `${route.replace("/api/session/", "/api/experimental/session/")}/instructions/entries/agent-hub`;
    await request(instruction, { directory, method: "PUT", body: { value: system ?? "" } });
    await request(`${route}/model`, { directory, method: "POST", body: { model: {
      id: model.modelID, providerID: model.providerID, variant: model.variant ?? "default",
    } } });
    await request(`${route}/agent`, { directory, method: "POST", body: { agent: model.agent ?? "build" } });
    await measure(run, "opencode-hub-plugin", () => connection.assertHubPlugin(directory));
  }

  function readV2Turn(state, signal) {
    const { run, connection, directory, turnId } = state;
    return readOpenCodeV2Turn(connection.request, openCodeV2Route(run.threadId), directory, turnId, signal);
  }

  function v2Exchanges(run, view) {
    const messages = (run.userMessages ?? []).filter(message => message.role === "user");
    const original = messages.find(message => message.itemId === run.turnId
      || (run.clientUserMessageId && message.clientUserMessageId === run.clientUserMessageId))
      ?? { role: "user", itemId: run.turnId, clientUserMessageId: run.clientUserMessageId, text: run.rawPrompt };
    const steersById = new Map(messages.filter(message => message.clientUserMessageId)
      .map(message => [v2MessageId("steer", run.turnId, message.clientUserMessageId), message]));
    if (view.steers.size) {
      // Use the reserved Hub input for display; the native occurrence proves
      // delivery and order even if its idle wins the race with queue readback.
      let added = false;
      for (const item of pendingManualSteers(run)) {
        const id = v2MessageId("steer", run.turnId, item.clientUserMessageId);
        const native = view.steers.get(id);
        if (!native || steersById.has(id)) continue;
        steersById.set(id, {
          role: "user", itemId: id, clientUserMessageId: item.clientUserMessageId, turnUserSlot: "steer",
          text: deferredInputText(item.input),
          time: Number.isFinite(native.time?.created) ? new Date(native.time.created).toISOString() : null,
          ...(item.persistentFiles ? { attachments: (item.temporaryFiles ?? []).map(attachmentDescriptor) } : {}),
        });
        if (item.dispatchingAt) wakeManualSteer(item);
        added = true;
      }
      if (added) {
        const previous = run.userMessages ?? [];
        const addedMessages = [...view.steers.keys()].map(id => steersById.get(id))
          .filter(message => message && !messages.includes(message));
        run.userMessages = [...previous, ...addedMessages];
        progress(run);
        for (const message of addedMessages) {
          traceSteer({ clientUserMessageId: message.clientUserMessageId, runId: run.id, threadId: run.threadId,
            turnId: run.turnId, nativeMessageId: message.itemId,
            nativeAcceptedAtMs: view.steers.get(message.itemId)?.time?.created }, "succeeded", "opencode-steer-projected");
        }
      }
    }
    const inputs = [original, ...Array.from(view.steers.keys(), id => steersById.get(id))].map(message =>
      message && { ...message, ...responseAnnotationFields(message) });
    return count => ({
      annotationTarget: responseAnnotationTargetForMessages(inputs.slice(0, count + 1)),
      afterUser: normalizedResponseAnnotationTarget(inputs[count]),
    });
  }

  function applyV2Response(run, response) {
    if (!response.activityGroups) return;
    run.responseText = response.answer;
    run.responseItemId = response.responseItemId;
    run.responseAnnotationReferences = response.responseAnnotationReferences;
    const groups = replaceRunActivityGroups(run, response.activityGroups);
    for (const group of groups) {
      for (const activity of group.activities) appendRunActivity(run, activity);
    }
  }

  function updateV2Progress(state, view, terminal = null) {
    if (!view?.steps.length || state.settling) return;
    const { run, turnId } = state;
    const step = view.steps.at(-1);
    const reported = state.v2RetryEvent;
    const retry = step.retry;
    const matchingEvent = retry && reported?.assistantId === step.id && reported.at === retry.at
      && reported.attempt === retry.attempt ? reported : null;
    if (!terminal && retry) {
      updateConnection(state, {
        state: "retrying", providerId: step.model?.providerID ?? state.model.providerID,
        attempt: retry.attempt,
        reason: matchingEvent?.reason ?? providerRetryReason({
          status: retry.error?.status, code: retry.error?.type, message: retry.error?.message,
        }),
      });
    } else if (terminal || ((step.time?.firstToken || step.time?.streamed || step.time?.completed)
      && (step.id !== state.v2ProgressStep?.id || !isDeepStrictEqual(step.time, state.v2ProgressStep.time)))) {
      updateConnection(state, null);
    }
    const exchange = v2Exchanges(run, view);
    const response = terminal ?? openCodeV2Final(view, exchange) ?? openCodeV2Response(view, { exchange });
    if (!isDeepStrictEqual(response, state.v2Progress) || retry) {
      observeModelProgress(run, turnId, "opencode-v2-message", retry ? null : response.answer);
    }
    state.v2ProgressStep = { id: step.id, time: step.time, providerId: step.model?.providerID ?? state.model.providerID };
    if (!retry && !isDeepStrictEqual(response, state.v2Progress)) {
      state.v2Progress = response;
      applyV2Response(run, response);
      progress(run);
    }
  }

  function readV2Final(state, view) {
    const terminal = view?.terminal && openCodeV2Final(view, v2Exchanges(state.run, view));
    if (!terminal) return null;
    updateV2Progress(state, view, terminal);
    for (const step of view.steps) {
      if (step.model?.providerID !== "openai" || !step.time?.completed) continue;
      server.spend?.record(state.spendGeneration, {
        type: "step-finish", id: `prt_${step.id}`, cost: step.cost, tokens: step.tokens,
      }, step.time.streamed, state.spendScope)?.catch(() => warn("OpenCode observed spend could not be saved"));
    }
    return terminal;
  }

  async function observeV2Turn(state, route) {
    const { connection, directory } = state;
    const watcher = new AbortController();
    const observations = (async () => {
      while (!watcher.signal.aborted && server.ownsConnection(connection)) {
        const view = await readV2Turn(state, watcher.signal).catch(() => null);
        if (watcher.signal.aborted) break;
        updateV2Progress(state, view);
        const awaitingSteer = pendingManualSteers(state.run).some(item => item.waitReason === "provider-steer-inbox"
          && !view?.steers.has(item.nativeSteerMessageId));
        await delay(awaitingSteer ? 350 : 750, undefined, { signal: watcher.signal }).catch(() => {});
      }
    })();
    try {
      await connection.request(`${route.replace("/api/session/", "/api/experimental/session/")}/wait`, {
        directory, method: "POST", open: true,
      });
      await state.steering?.catch(() => {});
      return readV2Final(state, await readV2Turn(state));
    } finally {
      watcher.abort();
      void observations.catch(() => warn("OpenCode V2 progress could not be read"));
    }
  }

  function settleTurn(state, terminal) {
    if (state.terminalWrite) return state.terminalWrite;
    const { run, connection } = state;
    if (!state.confirmedTerminal) {
      updateConnection(state, null);
      state.confirmedTerminal = Object.freeze({
        ...terminal,
        ...(terminal.status !== "completed" && !terminal.answer?.trim() && run.responseText?.trim()
          ? { answer: run.responseText, responseItemId: run.responseItemId ?? terminal.responseItemId } : {}),
      });
      state.settling = true;
      observeTerminal(run, state.confirmedTerminal);
      if (state.confirmedTerminal.status === "aborted") afterAbort = connection;
      else if (afterAbort === connection) afterAbort = null;
    }
    const attempt = (async () => {
      await state.acceptance?.catch(() => {});
      applyV2Response(run, state.confirmedTerminal);
      await complete(run, state.confirmedTerminal);
      state.uncertain = false;
      if (active.get(run.threadId) === state) active.delete(run.threadId);
    })();
    state.terminalWrite = attempt;
    void attempt.catch(() => {
      if (state.terminalWrite === attempt) state.terminalWrite = null;
    });
    return attempt;
  }

  async function reconcileV2Terminal(state) {
    const { connection, run } = state;
    let pause = 250;
    // Keep the original in-process owner after a missing response. Read only
    // this input and its terminal, with no replay and no inference from idle.
    while (!server.shuttingDown && (active.get(run.threadId) === state || admissionReleased(state))) {
      let terminal = state.confirmedTerminal;
      if (!terminal) {
        if (!server.ownsConnection(connection)) return;
        const view = await readV2Turn(state).catch(() => null);
        if (active.get(run.threadId) !== state || !server.ownsConnection(connection)) return;
        if (view?.original) {
          state.accept(view.original.time?.created);
          updateV2Progress(state, view);
        }
        terminal = readV2Final(state, view);
      }
      if (terminal) {
        try {
          await settleTurn(state, terminal);
          return;
        } catch { warn("OpenCode terminal persistence will retry"); }
      }
      // After exact native evidence, only the Hub terminal writer is needed.
      // Credential replacement retires the native connection, not this run.
      const signal = state.confirmedTerminal ? undefined : connection.lifetime;
      await delay(pause, undefined, { signal, ref: false }).catch(() => {});
      pause = Math.min(8_000, pause * 2);
    }
  }

  function recoveredV2Original(run) {
    return run.observer !== true && taskRunIsActive(run) && !active.has(run.threadId)
      && typeof run.clientUserMessageId === "string" && run.clientUserMessageId.length > 0
      && run.turnId === v2MessageId("turn", run.threadId, run.clientUserMessageId);
  }

  async function launchTurn(run, input) {
    let parts;
    let route;
    let directory;
    let prepared;
    let model;
    let system;
    let taskStartRoot;
    try {
      const originalParts = await messageParts(input);
      const hasPdf = originalParts.some(part => part.type === "file" && part.mime === PDF_MIME);
      let nativeParts;
      let textParts;
      route = endpoint(run.threadId);
      if (reservesAdmission(active.get(run.threadId))) throw new Error("OpenCode session already has a managed turn");
      try {
        directory = await server.assertDirectory(run.projectRoot);
      } catch (error) {
        if (worktreeRecovery && error.code === "ENOENT") error.code = "ERR_OPENCODE_DIRECTORY_MISSING";
        throw error;
      }
      system = await resolveSystemInstructions(run);
      if (run.openCodeTaskStart) {
        taskStartRoot = await readTaskStartProjectRoot?.(run);
        if (!taskStartRoot) throw new Error("Рабочая копия задачи OpenCode больше недоступна");
        const instruction = "For this Task turn, use the Task checkout "
          + JSON.stringify(taskStartRoot) + " for file paths and shell workdir.";
        system = system ? system + "\n\n" + instruction : instruction;
      }
      do {
        prepared = await measure(run, "opencode-connect", () => readBeforeDispatch(
          async (connection, signal) => {
            await readSession(connection, run.threadId, directory, signal);
            if (connection.v2) return [];
            return connection.request(`${route}/message?limit=1`, { directory, signal });
          },
        ));
        try {
          model = await resolveModel(prepared.connection, run);
          if (!server.ownsConnection(prepared.connection)) continue;
          if (!hasPdf) parts = originalParts;
          else if (model.acceptsPdf === true) parts = nativeParts ??= await prepareOpenCodePdfParts(originalParts, true);
          else parts = textParts ??= await prepareOpenCodePdfParts(originalParts, false);
        } catch (error) {
          if (server.ownsConnection(prepared.connection)) throw error;
          continue;
        }
        if (server.ownsConnection(prepared.connection)) break;
      } while (true);
      if (taskStartRoot && !prepared.connection.v2) {
        throw new Error("Для запуска задачи с отдельной рабочей копией нужен OpenCode 2.4.5");
      }
      if (parts.some(part => part.type === "file" && OPEN_CODE_IMAGE_TYPES.has(part.mime)) && model.acceptsImages !== true) {
        throw attachmentError("ERR_OPENCODE_MODEL_NO_IMAGE", "Выбранная модель OpenCode не принимает изображения.");
      }
      if (reservesAdmission(active.get(run.threadId))) throw new Error("OpenCode session already has a managed turn");
    } catch (error) {
      throw unsentTurn(error);
    }
    // Recovery and reservation examine the same active map. No await from the
    // generation check through the reservation, so recovery cannot overtake it.
    const { connection, value: previous } = prepared;
    const { request } = connection;
    const turnId = connection.v2
      ? v2MessageId("turn", run.threadId, String(run.clientUserMessageId ?? run.id))
      : turnIdFor(run, previous.at(-1)?.info?.id);
    const previousTurnId = run.turnId;
    markProviderTurnRequested(run);
    run.turnId = turnId;
    run.model = model.label;
    run.modelId = model.modelID;
    if (model.variant) run.reasoning = model.variant;
    reindexRun(run, { turnId: previousTurnId });
    const admission = Promise.withResolvers();
    // The settle path owns every failure, even when launch returns early
    // after the provider confirms its exact persisted user message.
    void admission.promise.catch(() => {});
    const { spendGeneration, spendScope } = model.providerID === "openai" ? openAISpendState(connection, run) : {};
    const state = {
      run, turnId, connection, directory, taskStartRoot, accepted: false, assistantIds: new Set(), parts: new Map(),
      spendGeneration, spendScope, spendAssistantStarts: spendGeneration ? new Map() : null, model,
      accept(at) {
        if (this.accepted) return;
        this.accepted = true;
        if (connection.v2) {
          run.activeSteerAvailable = true;
          run.activityUnknown = false;
        }
        markProviderTurnAccepted(run, { turnId, acceptedAt: at });
        progress(run);
        this.acceptance = measure(run, "opencode-accept", () => saveState());
        void this.acceptance.then(admission.resolve, admission.reject);
      },
    };
    active.set(run.threadId, state);
    try {
      await saveState();
      if (!connection.v2) await ensureEventFeed(connection);
      else void ensureEventFeed(connection).catch(() => warn("OpenCode V2 event stream unavailable"));
      const work = async () => {
        let terminal;
        let dispatched = false;
        try {
          if (connection.v2) {
            const v2Route = openCodeV2Route(run.threadId);
            const retained = await readOpenCodeV2Message(request, v2Route, directory, turnId);
            if (retained) {
              dispatched = true;
              state.posting = true;
              state.accept(retained.time?.created);
            } else {
              await prepareV2Turn(state, model, system, v2Route);
              if (state.taskStartRoot) assertTaskStartOwner?.(run);
              if (!server.ownsConnection(connection)) throw new Error("OpenCode connection is stopping");
              dispatched = true;
              state.posting = true;
              const admitted = await measure(run, "opencode-message", () => request(`${v2Route}/prompt`, {
                directory, method: "POST", body: openCodeV2Input(turnId, parts, { delivery: "queue" }),
              }));
              if (admitted?.data?.id !== turnId || admitted.data.sessionID !== run.threadId) {
                throw new Error("OpenCode V2 did not confirm the original input");
              }
              state.accept(admitted.data.time?.created);
            }
            terminal = await observeV2Turn(state, v2Route);
            if (!terminal) throw new Error("OpenCode V2 terminal could not be confirmed");
          } else {
            const result = await measure(run, "opencode-message", async () => {
              // Shutdown can fence a reserved turn while save or feed setup waits.
              if (!server.ownsConnection(connection)) throw new Error("OpenCode connection is stopping");
              dispatched = true;
              state.posting = true;
              const response = await request(`${route}/message`, {
                directory,
                method: "POST",
                body: { messageID: turnId, system, parts, model: { providerID: model.providerID, modelID: model.modelID },
                  agent: model.agent, variant: model.variant },
                open: true,
              });
              return response.json();
            });
            terminal = finishFromMessage(result, run.threadId, turnId);
            if (!terminal) throw new Error("OpenCode terminal message does not match the original turn");
            readMessageSpend(state, result);
            state.accept();
          }
        } catch (error) {
          if (!dispatched) {
            admission.reject(unsentTurn(error));
            return;
          }
          // An exact read can prove completion after the terminal reply was lost.
          if (!(error.status >= 400 && error.status < 500 && !state.accepted)) {
            updateConnection(state, { state: "lost" });
          }
          if (connection.v2) {
            const v2Route = openCodeV2Route(run.threadId);
            const view = await readV2Turn(state).catch(() => null);
            terminal = readV2Final(state, view);
            if (terminal) state.accept(view.original.time?.created);
            if (!terminal && !state.accepted) {
              const evidence = await readOpenCodeV2Message(request, v2Route, directory, turnId).catch(() => null);
              if (evidence) {
                state.accept(evidence.time?.created);
                terminal = await observeV2Turn(state, v2Route).catch(() => null);
              }
            }
          } else {
            const history = await request(`${route}/message?limit=32`, { directory }).catch(() => []);
            if (Array.isArray(history)) for (const message of history) readMessageSpend(state, message);
            const settled = Array.isArray(history) && history.findLast(item =>
              isAssistantForTurn(item?.info, run.threadId, turnId)
              && item.info.time?.completed && item.info.finish !== "tool-calls");
            terminal = finishFromMessage(settled, run.threadId, turnId);
          }
          if (terminal) {
            state.accept();
          } else if (error.status >= 400 && error.status < 500 && !state.accepted) {
            admission.reject(error);
            return;
          } else {
            state.uncertain = true;
            try { await saveState(); }
            catch { warn("OpenCode uncertainty could not be saved"); }
            if (!state.accepted) {
              const unknown = new Error("OpenCode turn acceptance is unconfirmed", { cause: error });
              unknown.deliveryOutcome = "unknown";
              admission.reject(unknown);
            }
            if (connection.v2) await reconcileV2Terminal(state);
            return;
          }
        }
        try { await settleTurn(state, terminal); }
        catch (error) {
          if (!connection.v2) throw error;
          warn("OpenCode terminal persistence will retry");
          await reconcileV2Terminal(state);
        }
      };
      void work().catch(() => {
        warn("OpenCode terminal persistence failed");
        if (!state.accepted) admission.reject(new Error("OpenCode turn could not be settled"));
      }).finally(() => {
        if (!state.uncertain && !(connection.v2 && state.confirmedTerminal)
          && active.get(run.threadId) === state) active.delete(run.threadId);
      });
    } catch (error) {
      active.delete(run.threadId);
      throw unsentTurn(error);
    }
    return admission.promise;
  }

  async function cancelRun(run) {
    const state = active.get(run.threadId);
    if (!state?.accepted || state.run !== run || state.turnId !== run.turnId) {
      return { accepted: false, stopRequested: false, message: "OpenCode ещё не подтвердил активный ход" };
    }
    if (!server.ownsConnection(state.connection)) {
      return { accepted: false, stopRequested: false, message: "Соединение OpenCode закрывается" };
    }
    const v2 = state.connection.v2;
    const stopped = await state.connection.request(v2 ? `${openCodeV2Route(run.threadId)}/interrupt` : `${endpoint(run.threadId)}/abort`, {
      directory: state.directory, method: "POST",
    });
    const accepted = v2 ? stopped?.interrupted === true : stopped === true;
    return { accepted, stopRequested: accepted };
  }

  async function steerTurn({ run, target, input, clientUserMessageId }) {
    const state = active.get(target.threadId);
    if (!state?.connection.v2) return unsupportedProviderSteer();
    const { connection, directory } = state;
    const current = () => state.run === run && state.turnId === run?.turnId && state.accepted
      && !state.settling && active.get(target.threadId) === state && server.ownsConnection(connection);
    const ended = () => Object.assign(new Error("Active turn not steerable"), { deliveryOutcome: "not-sent" });
    if (!current() || typeof clientUserMessageId !== "string" || !clientUserMessageId) throw ended();
    let parts;
    try { parts = await prepareAttachmentCapabilities(await messageParts(input), state.model); }
    catch (error) { throw unsentTurn(error); }
    const route = openCodeV2Route(target.threadId);
    const id = v2MessageId("steer", state.turnId, clientUserMessageId);
    const evidence = { clientUserMessageId, runId: run.id, threadId: run.threadId, turnId: state.turnId,
      nativeMessageId: id };
    const { request } = connection;
    const isActive = async () => await readNativeActivity(connection, target.threadId, directory) === "running";
    const delivered = async () => {
      if (!await readOpenCodeV2Message(request, route, directory, id)) return null;
      const view = await readV2Turn(state);
      if (!view?.steers.has(id)) return null;
      v2Exchanges(run, view);
      return { turnId: state.turnId, nativeMessageId: id };
    };
    const work = async () => {
      let running;
      try { running = await isActive(); }
      catch (error) { throw unsentTurn(error); }
      if (!running || !current()) throw ended();
      traceSteer(evidence, "started");
      let admitted = false;
      let nativeReply = "unexpected-receipt";
      try {
        const { data } = await request(`${route}/prompt`, { directory, method: "POST", body: openCodeV2Input(id, parts, {
          delivery: "steer", resume: false, metadata: { agentHubTurnId: state.turnId },
        }) });
        admitted = data?.id === id && data.sessionID === target.threadId;
        if (admitted) nativeReply = "inbox";
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && ![408, 409].includes(error.status)) throw unsentTurn(error);
        nativeReply = error.name === "TimeoutError" || error.status === 408
          || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(error.code ?? error.cause?.code)
          ? "timeout" : "missing-receipt";
      }
      if (target.manualOpenCodeSteer) {
        // A prompt receipt owns the inbox input, not its application to the
        // running model. Release this RPC lane; the exact reader settles it.
        return { steerPending: true, providerInboxAccepted: admitted, nativeMessageId: id, nativeReply };
      }
      const deadline = performance.now() + 10_000;
      try {
        do {
          const accepted = await delivered();
          if (accepted) return accepted;
          if (!await isActive()) {
            await request(`${route}/inbox/${id}`, { directory, method: "DELETE" }).catch(error => {
              if (error.status !== 404) throw error;
            });
            const finalAccepted = await delivered();
            if (finalAccepted) return finalAccepted;
            const message = await readOpenCodeV2Message(request, route, directory, id);
            const inbox = await request(`${route}/inbox`, { directory });
            if (admitted && !message && Array.isArray(inbox.data) && !inbox.data.some(item => item.id === id)) throw ended();
            break;
          }
          await delay(200);
        } while (performance.now() < deadline);
      } catch (error) {
        if (error.deliveryOutcome === "not-sent") throw error;
      }
      throw Object.assign(new Error("OpenCode did not confirm delivery of the clarification"), {
        deliveryOutcome: "unknown", nativeMessageId: id,
      });
    };
    const turn = (state.steering ?? Promise.resolve()).catch(() => {}).then(work);
    state.steering = turn;
    try {
      const result = await turn;
      traceSteer(result.nativeReply ? { ...evidence, nativeReply: result.nativeReply } : evidence,
        !result.steerPending ? "succeeded" : result.providerInboxAccepted ? "queued" : "unknown");
      return result;
    }
    catch (error) {
      traceSteer(evidence, error.deliveryOutcome === "unknown" ? "unknown" : "failed");
      throw error;
    }
    finally { if (state.steering === turn) state.steering = null; }
  }

  async function reconcileV2Steer(connection, state, directory, target, clientUserMessageId) {
    const { threadId, steerTargetTurnId: expected, steerTargetRunId: runId } = target;
    const id = v2MessageId("steer", expected, clientUserMessageId);
    if (target.nativeSteerMessageId && target.nativeSteerMessageId !== id) return null;
    const route = openCodeV2Route(threadId);
    const { request } = connection;
    const readMessage = () => readOpenCodeV2Message(request, route, directory, id);
    const readTurn = () => readOpenCodeV2Turn(request, route, directory, expected);
    const readInbox = async () => {
      const { data } = await request(`${route}/inbox`, { directory });
      if (!Array.isArray(data)) throw new Error("Invalid OpenCode V2 inbox");
      return data.some(item => item.id === id);
    };
    const observeInbox = async () => await readInbox() && server.ownsConnection(connection)
      ? { steerPending: true, providerInboxAccepted: true, nativeMessageId: id } : null;
    const message = await readMessage();
    if (!message && !target.manualOpenCodeSteer) return null;
    if (!message && state?.turnId === expected && !state.confirmedTerminal) {
      // A lost prompt response can still be resolved by its exact inbox item
      // while the original turn is running. An empty inbox proves nothing.
      return target.nativeSteerInboxAccepted ? null : observeInbox();
    }
    let view = await readTurn();
    const evidence = { clientUserMessageId, threadId, runId, turnId: expected, nativeMessageId: id };
    if (!message && !view?.steers.has(id) && openCodeV2Final(view)) {
      if (!target.nativeSteerInboxAccepted) {
        // Record positive inbox evidence durably before attempting cancellation.
        // An empty inbox cannot resolve a prompt whose reply was lost.
        return observeInbox();
      }
      if (!server.ownsConnection(connection)) return null;
      // Cancellation is a no-op for an input already transferred to history.
      // Recheck both surfaces after the successful DELETE; delivery wins.
      await request(`${route}/inbox/${id}`, { directory, method: "DELETE" });
      const waiting = await readInbox();
      const delivered = await readMessage();
      view = await readTurn();
      if (!server.ownsConnection(connection)) return null;
      if (!waiting && !delivered && !view?.steers.has(id) && openCodeV2Final(view)) {
        traceSteer({ ...evidence, nativeReply: "inbox-cancelled" }, "failed");
        return { steerRejected: true };
      }
    }
    if (!view?.steers.has(id) || !server.ownsConnection(connection)) return null;
    const run = state?.turnId === expected ? state.run : runForSteer(target);
    if (run?.turnId === expected && (!runId || run.id === runId)) v2Exchanges(run, view);
    if (!target.manualOpenCodeSteer) return { id: expected };
    const ordinal = [...view.steers.keys()].indexOf(id) + 1;
    const priorStep = view.steps.findLast(step => view.stepSteerCounts.get(step.id) < ordinal);
    traceSteer({ ...evidence, nativeAcceptedAtMs: view.steers.get(id).time?.created,
      previousStepCompletedAtMs: priorStep?.time?.completed }, "succeeded");
    return { id: expected, nativeMessageId: id };
  }

  return {
    id: "opencode", name: "OpenCode",
    ...(compactions && { contextMaintenance: { compactions, measuresContextItself: true, startManual: startManualCompaction } }),
    discoverTasks: async () => [], projectTasks: () => [],
    createTask, launchTurn, cancelRun, currentOpenCodeLimit, supportsActiveClaim,
    ...((server.supportsManualUpdates || server.supportsRecommendedRecovery) && { executableUpdates: {
      supported: () => server.supportsManualUpdates,
      status: () => server.supportsManualUpdates ? server.manualUpdateStatus() : {},
      recommendedStatus: () => server.recommendedStatus(),
      hasSavedLogin: async () => (await server.readSavedAccounts()).size > 0,
      exactRelease: (version, options) => server.exactRelease(version, options),
      restoreLocal: (options) => server.restoreLocal(options),
      recoverMissing: (release, options) => server.applyMissingUpdate(release, options),
      check: ({ signal }) => server.checkManualUpdate(signal),
      prepare: (release, options) => server.prepareManualUpdate(release, options),
      apply: (release, { isIdle, signal }) => server.applyManualUpdate(release, {
        canSwitch: () => canConfigureServer() && !hasAdmissionReservations() && isIdle(), signal,
      }),
    } }),
    async warmCatalog(commandId) {
      if (!server.cachedProviders()) await readCatalog(commandId, "startup-catalog");
    },
    async credentials({ operation = "list", view, preferCached, provider, key, amount, resetDay, range, fromDay, throughDay,
      workspaceId, streamId, clientTraceId } = {}, context = {}) {
      const commandId = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(clientTraceId ?? "") ? clientTraceId : context?.commandId;
      const section = operation === "list" && (view === "saved" || view === "catalog") ? view
        : ["list", "usage", "save", "remove", "set-budget"].includes(operation) ? operation : "unknown";
      const timed = (stage, work) => commandId ? measureAccount({ commandId, section }, stage, work) : work();
      if (operation === "list" && view === "saved") return savedAccountDetails(timed);
      if (operation === "set-budget" && view === "saved") {
        const saved = await timed("opencode-account-vault", () => server.readSavedAccounts());
        if (!saved.has(provider)) throw new Error("Выберите сохранённое подключение OpenCode");
        await timed("opencode-account-budget-write", () => server.budgets.set(provider, amount, resetDay));
        return savedAccountDetails(timed, saved);
      }
      if (operation === "list") {
        const cached = view === "catalog" && preferCached === true && server.cachedProviders();
        if (cached) return { providers: cached, cached: true };
        const { connection, providers } = await readCatalog(commandId, section);
        return view === "catalog" ? { providers } : connectedAccountDetails(connection, providers, timed);
      }
      const connection = await timed("opencode-account-connect", () => server.connect());
      if (operation === "usage") {
        const generation = connection.credentialGenerations?.get("openai");
        if (!generation) return { usage: null };
        const [account] = await server.budgets.withBudgets([{ id: "openai" }]);
        if (range === "cycle" && account.monthlyBudgetUnavailable) return { usage: null };
        const period = openCodeUsagePeriod({ range, fromDay, throughDay }, server.spend.now(), account.monthlyBudget?.resetDay);
        const usage = await server.spend.usage(generation, {
          ...period, workspaceId: String(workspaceId ?? "").slice(0, 300) || null,
          streamId: String(streamId ?? "").slice(0, 300) || null,
        });
        return { usage: server.ownsConnection(connection) ? usage : null };
      }
      if (operation === "set-budget") {
        const providers = await server.providers(connection);
        if (!providers.some(item => item.id === provider && (item.saved || item.connected))) {
          throw new Error("Выберите сохранённое подключение OpenCode");
        }
        await server.budgets.set(provider, amount, resetDay);
        return connectedAccountDetails(connection, providers, timed);
      }
      const valid = operation === "remove" ? connection.configured.has(provider)
        : operation === "save" && typeof key === "string"
          && (await server.providers(connection, {
            refresh: connection.v2 === true && view !== "saved", measure: timed,
          })).some(item => item.id === provider && item.available !== false);
      if (!valid) throw new Error("Укажите API-провайдера и ключ");
      if (!canConfigureServer()) throw new Error("Завершите активные ходы OpenCode перед заменой ключей");
      catalogRead = null;
      await server.changeCredential(connection, provider, operation === "remove" ? null : key.trim());
      if (view === "saved") return savedAccountDetails(timed);
      const replacement = await server.connect();
      return connectedAccountDetails(replacement, await server.providers(replacement), timed);
    },
    steerTurn,
    findTurnByClientMessage: async (target, clientUserMessageId) => {
      const state = active.get(target.threadId);
      const expected = target.steerTargetTurnId;
      if (!expected && state?.confirmedTerminal && state.connection.v2
        && state.run.clientUserMessageId === clientUserMessageId) {
        await settleTurn(state, state.confirmedTerminal);
        return { id: state.turnId };
      }
      if (!expected && state?.accepted && state.run.clientUserMessageId === clientUserMessageId
        && (!state.connection.v2 || !state.uncertain)) return { id: state.turnId };
      if (typeof clientUserMessageId !== "string" || !clientUserMessageId) return null;
      const connection = state && server.ownsConnection(state.connection) ? state.connection : await server.connect();
      if (!connection.v2) return null;
      const directory = await server.assertDirectory(target.projectRoot);
      await readSession(connection, target.threadId, directory);
      const route = openCodeV2Route(target.threadId);
      if (typeof expected === "string" && expected) {
        return reconcileV2Steer(connection, state, directory, target, clientUserMessageId);
      }
      const id = v2MessageId("turn", target.threadId, clientUserMessageId);
      const message = await readOpenCodeV2Message(connection.request, route, directory, id);
      if (!message || !server.ownsConnection(connection)) return null;
      if (state?.turnId === id && state.uncertain && active.get(target.threadId) === state) {
        const view = await readOpenCodeV2Turn(connection.request, route, directory, id).catch(() => null);
        if (active.get(target.threadId) === state && server.ownsConnection(connection)) {
          state.accept(message.time?.created);
          const terminal = state.connection === connection ? readV2Final(state, view)
            : view?.terminal && openCodeV2Final(view, v2Exchanges(state.run, view));
          if (terminal) await settleTurn(state, terminal);
        }
      }
      return { id };
    },
    readTaskActivity: async (target, { admissionTrace, mayRecoverWorktree } = {}) => {
      if (!target?.threadId) return { state: "unknown" };
      target = worktreeRecovery?.resolveTarget(target) ?? target;
      let directory;
      try {
        directory = await server.assertDirectory(target.projectRoot);
      } catch (error) {
        if (!worktreeRecovery || error.code !== "ENOENT") throw error;
        // Passive activity reads must not move a session. Admission examines
        // the exact durable queue head and has already checked the Hub run.
        if (!mayRecoverWorktree) return { state: "unknown", waitReason: "opencode-directory-missing" };
        const recovered = await worktreeRecovery.recoverMissing(target,
          (move, options) => relocateClosedWorktree(move, options, mayRecoverWorktree),
          admissionTrace ?? ((_stage, operation) => operation()), mayRecoverWorktree);
        if (!recovered.directory) return { state: "unknown", waitReason: recovered.waitReason };
        directory = await server.assertDirectory(recovered.directory);
      }
      const state = active.get(target.threadId);
      if (reservesAdmission(state)) {
        if (path.relative(directory, state.directory) !== "") return { state: "unknown" };
        return { state: "active", ...(state.accepted ? { turnId: state.turnId } : {}) };
      }
      const readNative = () => readBeforeDispatch(async (connection, signal) => {
        await readSession(connection, target.threadId, directory, signal);
        const activity = await readNativeActivity(connection, target.threadId, directory, signal);
        const compaction = compactions?.get(target.threadId);
        if (connection.v2 && compaction?.status === "unknown" && compaction.id.startsWith(COMPACTION_ID_PREFIX)) {
          try {
            const result = await readOpenCodeV2Compaction(
              connection.request, target.threadId, directory, compaction.id, signal,
            );
            if (result) await storeCompactionOutcome(target.threadId, compaction.id, result);
          } catch (error) {
            warn(`Unable to reconcile OpenCode compaction result: ${error.message}`);
          }
        }
        return activity && activity !== "idle" ? "active" : "inactive";
      });
      const { value } = admissionTrace
        ? await admissionTrace("opencode-native-activity", readNative, result => ({ state: result.value }))
        : await readNative();
      return { state: value };
    },
    readRunSnapshot: async run => {
      if (!recoveredV2Original(run)) return null;
      const directory = await server.assertDirectory(run.projectRoot);
      const { connection, value } = await readBeforeDispatch(async (connection, signal) => {
        if (!connection.v2) return null;
        await readSession(connection, run.threadId, directory, signal);
        return readOpenCodeV2Turn(connection.request, openCodeV2Route(run.threadId), directory, run.turnId, signal);
      });
      if (!value?.original || !server.ownsConnection(connection)) return null;
      const terminal = openCodeV2Final(value, v2Exchanges(run, value));
      return terminal ? { ...terminal, turnId: run.turnId, completed: true }
        : { turnId: run.turnId, activityUnknown: true };
    },
    shouldObserveRun: recoveredV2Original,
    applyObservedSnapshot: () => {},
    applyActiveSnapshot: () => {},
    completeObservedRun: async () => {},
    completeManagedRun: (run, { snapshot, ...terminal }) => {
      const response = snapshot ?? terminal;
      applyV2Response(run, response);
      return complete(run, response);
    },
    blocksRuntimeRestart: run => taskRunIsActive(run),
    stopManagedRunForShutdown: () => {},
  };
}
