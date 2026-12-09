"use strict";

const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { readFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");

const CHUNK_BYTES = 24 * 1024;
const MAX_BYTES = 512 * 1024;
const MAX_LIVE_JSON_BYTES = CHUNK_BYTES * 4 / 3 + 1024;

async function transcribe(bridge, audio, signal, { recordingId, language, ticket }) {
  const id = recordingId;
  const count = Math.ceil(audio.length / CHUNK_BYTES);
  for (let index = 0; index < count; index += 1) {
    signal.throwIfAborted();
    const data = audio.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
    const receipt = await bridge.control("voice-dictation-chunk", {
      id, index, audio: data.toString("base64"), language: ticket ? language : undefined, ticket, clientTraceId: id,
    });
    if (!receipt?.accepted) throw new Error("Hub не подтвердил получение записи.");
  }
  signal.throwIfAborted();
  return bridge.control("voice-dictation-finish", { id, count, language, clientTraceId: id });
}

async function readCaptureBody(request, limit) {
  const fragments = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("Запись превышает размер запроса Hub.");
    fragments.push(chunk);
  }
  if (!size) throw new Error("Микрофон не записал звук.");
  return Buffer.concat(fragments);
}

async function openVoiceCapture({ bridge, runtimeRoot, openExternal, signal, recordingId, language, ticket, streaming = false }) {
  const assets = path.join(runtimeRoot, "assets", "web-app");
  const [html, script, worklet] = await Promise.all([
    readFile(path.join(assets, "voice-capture.html"), "utf8"),
    readFile(path.join(assets, "voice-capture.js")),
    streaming && readFile(path.join(assets, "voice-pcm-worklet.js")),
  ]);
  signal.throwIfAborted();
  const base = "/" + randomBytes(24).toString("base64url") + "/";
  const { promise, resolve, reject } = Promise.withResolvers();
  const cancelled = new AbortController();
  const captureSignal = AbortSignal.any([signal, cancelled.signal]);
  const recording = { recordingId: recordingId ?? randomUUID(), language, ticket };
  let origin;
  let inFlight = false;
  let submittedAudio;
  let liveStarted = false;
  let liveFinishCount;
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    if (request.method === "GET" && request.url === base) {
      return response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(streaming ? html.replace("data-voice-capture-window", 'data-voice-capture-window data-streaming="true"') : html);
    }
    if (request.method === "GET" && request.url === base + "voice-capture.js") {
      return response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(script);
    }
    if (request.method === "GET" && worklet && request.url === base + "voice-pcm-worklet.js") {
      return response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(worklet);
    }
    if (request.method !== "POST" || request.headers.origin !== origin) {
      return response.writeHead(404).end();
    }
    if (request.url === base + "cancel") {
      response.writeHead(204).end();
      cancelled.abort();
      return;
    }
    const reply = (code, body) => response.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const liveChunk = streaming && request.url === base + "live-chunk";
    const liveFinish = streaming && request.url === base + "live-finish";
    if (liveChunk || liveFinish) {
      if (liveFinish && inFlight) return reply(409, { error: "Hub ещё обрабатывает запись.", retry: "finish" });
      if (liveFinish) inFlight = true;
      let finishDispatched = false;
      try {
        captureSignal.throwIfAborted();
        const { index, audio, after, count } = JSON.parse(await readCaptureBody(request, MAX_LIVE_JSON_BYTES));
        captureSignal.throwIfAborted();
        if (liveFinish) {
          if (!Number.isSafeInteger(count) || count < 1) throw new Error("Получена неполная запись диктовки.");
          if (liveFinishCount !== undefined && liveFinishCount !== count) {
            return reply(409, { error: "Можно повторить отправку только исходной записи.", retry: "finish" });
          }
          liveFinishCount = count;
        }
        const id = recording.recordingId;
        liveStarted = true;
        const params = liveChunk ? { index, audio, after, ticket, streaming: true } : { count };
        finishDispatched = liveFinish;
        const result = await bridge.control(liveChunk ? "voice-dictation-chunk" : "voice-dictation-finish", {
          ...params, id, language, clientTraceId: id,
        });
        if (liveFinish) {
          liveStarted = false;
          if (!response.destroyed) reply(200, {});
          resolve(result);
        } else if (!response.destroyed) {
          reply(200, result);
        }
      } catch (error) {
        if (finishDispatched && !error?.desktopControlRejected && !captureSignal.aborted) {
          if (!response.destroyed) reply(503, { error: error.message, retry: "finish" });
          return;
        }
        if (!response.destroyed) reply(400, { error: error.message, terminal: true });
        reject(error);
      } finally {
        if (liveFinish) inFlight = false;
      }
      return;
    }
    if (request.url !== base + "audio" || liveStarted) return response.writeHead(404).end();
    if (inFlight) return reply(409, { error: "Hub ещё обрабатывает запись.", retry: "upload" });
    inFlight = true;
    try {
      const audio = await readCaptureBody(request, MAX_BYTES);
      if (submittedAudio && !submittedAudio.equals(audio)) {
        return reply(409, { error: "Можно повторить отправку только исходной записи.", retry: "upload" });
      }
      submittedAudio = audio;
      const result = await transcribe(bridge, submittedAudio, captureSignal, recording);
      reply(200, {});
      resolve(result);
    } catch (error) {
      if (error?.desktopControlRejected) {
        if (!response.destroyed) reply(400, { error: error.message, terminal: true });
        reject(error);
      } else if (!response.destroyed) {
        reply(submittedAudio ? 503 : 400, { error: error.message, retry: submittedAudio ? "upload" : "record" });
      }
    } finally {
      inFlight = false;
    }
  });
  const abort = () => {
    server.closeAllConnections();
    reject(new Error("Окно диктовки закрылось или время ожидания вышло."));
  };
  captureSignal.addEventListener("abort", abort, { once: true });
  void promise.catch(() => {});
  try {
    const listening = once(server, "listening", { signal: captureSignal });
    server.listen(0, "127.0.0.1");
    await listening;
    server.unref();
    origin = "http://127.0.0.1:" + server.address().port;
    if (!await openExternal(origin + base)) throw new Error("Не удалось открыть окно записи в браузере.");
    return await promise;
  } finally {
    captureSignal.removeEventListener("abort", abort);
    server.close();
    if (liveStarted) {
      const id = recording.recordingId;
      void bridge.control("voice-dictation-finish", { id, language, ticket, cancel: true, clientTraceId: id }).catch(() => {});
    }
  }
}

module.exports = { openVoiceCapture };
