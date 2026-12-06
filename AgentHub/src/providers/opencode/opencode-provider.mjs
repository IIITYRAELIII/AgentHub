import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { attachmentContentType, attachmentDescriptor, imageMatchesContentType, nativeAttachmentInput } from "../../domain/attachment-files.mjs";
import { appendRunActivity } from "../../domain/run-activity.mjs";
import { openCodeBillingCycle, openCodeBudgetBalance, openCodeUsagePeriod } from "../../domain/opencode-billing-cycle.mjs";
import { markProviderFirstEvent, markProviderTurnAccepted, markProviderTurnRequested, taskRunIsActive } from "../../domain/task-runs.mjs";
import { unsupportedProviderSteer } from "../provider-turn-services.mjs";
import { OPEN_CODE_MODEL, OPEN_CODE_MODEL_LABEL } from "./opencode-server.mjs";
import { openCodeHubReadArguments } from "./opencode-hub-tool-bridge.mjs";
import {
  DOCX_MIME, PDF_MIME, ZIP_MIME, openCodeArchiveText, openCodePdfText, requireOpenCodePdf, validateNativeOpenCodePdf,
} from "./opencode-document-input.mjs";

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
  return {
    status: error === "MessageAbortedError" ? "aborted" : error ? "failed" : "completed",
    answer: parts.filter(part => part?.type === "text").map(part => part.text).join("\n"),
    responseItemId: info.id,
  };
}

export function createOpenCodeProvider({ server, creationTarget, saveState, reindexRun, complete,
  progress = () => {}, warn = () => {}, measure = async (_run, _stage, operation) => operation(),
  resolveSystemInstructions = async () => undefined,
  resolveSpendScope = () => undefined,
  callHubRead,
  resolveModel = async () => ({ providerID: "openai", modelID: OPEN_CODE_MODEL, label: OPEN_CODE_MODEL_LABEL }) }) {
  const active = new Map();
  let feed;
  let afterAbort;
  let creating = 0;
  const canConfigureServer = () => !creating && ![...active.values()].some(state => !state.settling);

  if (callHubRead) server.readHubTool = async ({ tool, arguments: args, sessionID, messageID }) => {
    const state = active.get(sessionID);
    if (!state?.posting || state.settling || !server.ownsConnection(state.connection)) return null;
    const route = endpoint(sessionID) + "/message/" + encodeURIComponent(messageID);
    const message = await state.connection.request(route, {
      directory: state.directory, signal: AbortSignal.timeout(6000),
    });
    if (active.get(sessionID) !== state || state.settling || !server.ownsConnection(state.connection)
      || message?.info?.id !== messageID || !isAssistantForTurn(message.info, sessionID, state.turnId)) return null;
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const matching = parts.find(part => {
      if (part.type !== "tool" || part.tool !== tool || part.sessionID !== sessionID
        || part.messageID !== messageID || part.state?.status !== "running") return false;
      const nativeArgs = openCodeHubReadArguments(tool, part.state.input);
      return nativeArgs && nativeArgs.task_id === args.task_id;
    });
    return matching ? callHubRead(state.run, tool, args) : null;
  };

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

  async function accountDetails(connection, providers) {
    const configured = await server.budgets.withBudgets(providers);
    const generation = connection.credentialGenerations?.get("openai");
    const account = configured.find(provider => provider.id === "openai" && provider.saved);
    const { monthlyBudget } = account ?? {};
    const cycle = monthlyBudget && openCodeBillingCycle(server.spend.now(), monthlyBudget.resetDay);
    const estimate = generation && await server.spend.estimate(generation).catch(() => {
      warn("OpenCode observed spend could not be read");
      return null;
    });
    const cycleUsage = generation && cycle ? await server.spend.usage(generation, cycle).catch(() => null) : null;
    if (!server.ownsConnection(connection)) throw new Error("Подключение OpenCode изменилось. Повторите операцию.");
    return configured.map(provider => {
      return { ...provider, monthlySpend: provider.id === "openai" ? estimate ?? null : null,
        ...(provider === account && cycle ? { budgetCycle: {
          ...cycle, usage: cycleUsage, balance: openCodeBudgetBalance(monthlyBudget.cents, cycleUsage?.usd),
        } } : {}),
      };
    });
  }

  async function readBeforeDispatch(read) {
    const connection = await server.connect();
    const signal = afterAbort === connection && !active.size && !creating ? AbortSignal.timeout(2_000) : undefined;
    try {
      const value = await read(connection, signal);
      const current = await server.connect();
      return current === connection ? { connection, value }
        : { connection: current, value: await read(current) };
    } catch (error) {
      if (!signal?.aborted || active.size || creating) throw error;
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
        const response = await connection.request("/global/event", { open: true, signal: controller.signal })
          .finally(() => clearTimeout(handshake));
        void observeEvents(response, envelope => {
          const event = envelope?.payload;
          const props = event?.properties;
          const session = props?.info?.sessionID ?? props?.part?.sessionID ?? props?.sessionID;
          const state = active.get(session);
          if (state?.connection === connection && !state.settling && typeof envelope.directory === "string"
            && path.relative(state.directory, envelope.directory) === "") onEvent(state, event);
        }).catch(() => {
          if (!connection.lifetime.aborted) warn("OpenCode event stream closed");
        }).finally(forget);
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

  async function readSession(request, threadId, directory, signal) {
    const session = await request(endpoint(threadId), { directory, signal });
    if (session?.id !== threadId) throw new Error("OpenCode session identity changed");
    await assertSessionDirectory(session, directory);
  }

  async function createTask(target = creationTarget()) {
    const directory = await server.assertDirectory(target.projectRoot);
    creating += 1;
    try {
      const connection = await server.connect();
      if (!server.ownsConnection(connection)) throw new Error("OpenCode connection is stopping");
      const session = await connection.request("/session", { directory, method: "POST", body: { title: target.title || "OpenCode" } });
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
    if (event?.type === "message.updated" && info?.sessionID === run.threadId) {
      if (info.id === turnId && info.role === "user") state.accept(info.time?.created);
      if (info.parentID === turnId && info.role === "assistant") assistantIds.add(info.id);
      if (isAssistantForTurn(info, run.threadId, turnId) && info.providerID === "openai") {
        state.spendAssistantStarts?.set(info.id, info.time?.created);
      }
      return;
    }
    const part = props?.part ?? props;
    if (part?.sessionID !== run.threadId || !assistantIds.has(part.messageID)) return;
    if (event.type === "message.part.updated" && state.spendAssistantStarts?.has(part.messageID)) {
      recordSpend(state, part, state.spendAssistantStarts.get(part.messageID), props.time);
    }
    if (!state.accepted) state.accept();
    markProviderFirstEvent(run, { turnId, method: event.type });
    if (event.type === "message.part.delta" && part.field === "text") {
      parts.set(part.partID, (parts.get(part.partID) ?? "") + part.delta);
      run.responseText = [...parts.values()].join("\n");
      progress(run);
    } else if (event.type === "message.part.updated" && part.type === "text") {
      parts.set(part.id, part.text ?? "");
      run.responseText = [...parts.values()].join("\n");
      progress(run);
    } else if (event.type === "message.part.updated" && part.type === "tool") {
      const status = part.state?.status;
      appendRunActivity(run, {
        id: part.id, type: "tool", label: part.tool,
        status: status === "completed" ? "completed" : status === "error" ? "failed" : "running",
      });
      progress(run);
    }
  }

  async function launchTurn(run, input) {
    let parts;
    let route;
    let directory;
    let prepared;
    let model;
    let system;
    try {
      const originalParts = await messageParts(input);
      const hasPdf = originalParts.some(part => part.type === "file" && part.mime === PDF_MIME);
      let nativeParts;
      let textParts;
      route = endpoint(run.threadId);
      if (active.has(run.threadId)) throw new Error("OpenCode session already has a managed turn");
      directory = await server.assertDirectory(run.projectRoot);
      system = await resolveSystemInstructions(run);
      do {
        prepared = await measure(run, "opencode-connect", () => readBeforeDispatch(
          async ({ request }, signal) => {
            await readSession(request, run.threadId, directory, signal);
            return request(`${route}/message?limit=1`, { directory, signal });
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
      if (parts.some(part => part.type === "file" && OPEN_CODE_IMAGE_TYPES.has(part.mime)) && model.acceptsImages !== true) {
        throw attachmentError("ERR_OPENCODE_MODEL_NO_IMAGE", "Выбранная модель OpenCode не принимает изображения.");
      }
      if (active.has(run.threadId)) throw new Error("OpenCode session already has a managed turn");
    } catch (error) {
      throw unsentTurn(error);
    }
    // Recovery and reservation examine the same active map. No await from the
    // generation check through the reservation, so recovery cannot overtake it.
    const { connection, value: previous } = prepared;
    const { request } = connection;
    const turnId = turnIdFor(run, previous.at(-1)?.info?.id);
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
    const spendGeneration = model.providerID === "openai" ? connection.credentialGenerations?.get(model.providerID) : null;
    let spendScope;
    if (spendGeneration) {
      try { spendScope = resolveSpendScope(run); }
      catch { warn("OpenCode spend scope could not be resolved"); }
    }
    const state = {
      run, turnId, connection, directory, accepted: false, assistantIds: new Set(), parts: new Map(),
      spendGeneration, spendScope, spendAssistantStarts: spendGeneration ? new Map() : null,
      accept(at) {
        if (this.accepted) return;
        this.accepted = true;
        markProviderTurnAccepted(run, { turnId, acceptedAt: at });
        progress(run);
        void measure(run, "opencode-accept", () => saveState()).then(admission.resolve, admission.reject);
      },
    };
    active.set(run.threadId, state);
    try {
      await saveState();
      await ensureEventFeed(connection);
      const work = async () => {
        let terminal;
        let dispatched = false;
        try {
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
        } catch (error) {
          if (!dispatched) {
            admission.reject(unsentTurn(error));
            return;
          }
          // An exact read can prove completion after the terminal reply was lost.
          const history = await request(`${route}/message?limit=32`, { directory }).catch(() => []);
          if (Array.isArray(history)) for (const message of history) readMessageSpend(state, message);
          const settled = Array.isArray(history) && history.findLast(item =>
            isAssistantForTurn(item?.info, run.threadId, turnId)
            && item.info.time?.completed && item.info.finish !== "tool-calls");
          terminal = finishFromMessage(settled, run.threadId, turnId);
          if (terminal) {
            state.accept();
          } else if (error.status >= 400 && error.status < 500 && !state.accepted) {
            admission.reject(error);
            return;
          } else {
            state.uncertain = true;
            run.progressStage = "Исход хода OpenCode не подтверждён.";
            try {
              await saveState();
            } finally {
              if (!state.accepted) {
                const unknown = new Error("OpenCode turn acceptance is unconfirmed", { cause: error });
                unknown.deliveryOutcome = "unknown";
                admission.reject(unknown);
              }
            }
            return;
          }
        }
        state.settling = true;
        if (terminal.status === "aborted") afterAbort = connection;
        else if (afterAbort === connection) afterAbort = null;
        await admission.promise.catch(() => {});
        await complete(run, terminal);
      };
      void work().catch(() => {
        warn("OpenCode terminal persistence failed");
        if (!state.accepted) admission.reject(new Error("OpenCode turn could not be settled"));
      }).finally(() => {
        if (!state.uncertain && active.get(run.threadId) === state) active.delete(run.threadId);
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
    const stopped = await state.connection.request(`${endpoint(run.threadId)}/abort`, {
      directory: state.directory, method: "POST",
    });
    return { accepted: stopped === true, stopRequested: stopped === true };
  }

  return {
    id: "opencode", name: "OpenCode",
    discoverTasks: async () => [], projectTasks: () => [],
    createTask, launchTurn, cancelRun,
    async credentials({ operation = "list", provider, key, amount, resetDay, range, fromDay, throughDay, workspaceId, streamId } = {}) {
      const connection = await server.connect();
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
      if (operation === "list") {
        const providers = await server.refreshProviders(connection, canConfigureServer);
        const current = await server.connect();
        return { providers: await accountDetails(current, current === connection ? providers : await server.providers(current)) };
      }
      if (operation === "set-budget") {
        const providers = await server.providers(connection);
        if (!providers.some(item => item.id === provider && (item.saved || item.connected))) {
          throw new Error("Выберите сохранённое подключение OpenCode");
        }
        await server.budgets.set(provider, amount, resetDay);
        return { providers: await accountDetails(connection, providers) };
      }
      const valid = operation === "remove" ? connection.configured.has(provider)
        : operation === "save" && typeof key === "string"
          && (await server.providers(connection)).some(item => item.id === provider && item.available !== false);
      if (!valid) throw new Error("Укажите API-провайдера и ключ");
      if (!canConfigureServer()) throw new Error("Завершите активные ходы OpenCode перед заменой ключей");
      await server.changeCredential(connection, provider, operation === "remove" ? null : key.trim());
      const replacement = await server.connect();
      return { providers: await accountDetails(replacement, await server.providers(replacement)) };
    },
    steerTurn: unsupportedProviderSteer,
    findTurnByClientMessage: async (target, clientUserMessageId) => {
      const state = active.get(target.threadId);
      return state?.accepted && state.run.clientUserMessageId === clientUserMessageId
        ? { id: state.turnId } : null;
    },
    readTaskActivity: async target => {
      if (!target?.threadId) return { state: "unknown" };
      const directory = await server.assertDirectory(target.projectRoot);
      const state = active.get(target.threadId);
      if (state) return path.relative(directory, state.directory) === ""
        ? { state: "active", ...(state.accepted ? { turnId: state.turnId } : {}) } : { state: "unknown" };
      const { value } = await readBeforeDispatch(async ({ request }, signal) => {
        await readSession(request, target.threadId, directory, signal);
        const status = await request("/session/status", { directory, signal });
        return status[target.threadId] && status[target.threadId].type !== "idle" ? "active" : "inactive";
      });
      return { state: value };
    },
    readRunSnapshot: async () => null,
    shouldObserveRun: () => false,
    applyObservedSnapshot: () => {},
    applyActiveSnapshot: () => {},
    completeObservedRun: async () => {},
    completeManagedRun: complete,
    blocksRuntimeRestart: run => taskRunIsActive(run),
    stopManagedRunForShutdown: () => {},
  };
}
