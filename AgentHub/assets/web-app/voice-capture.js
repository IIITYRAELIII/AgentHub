(() => {
  const language = window.AgentHubInterfaceLocalization?.forLocale(document.documentElement.lang);
  const t = (key, fallback) => language?.text("vscode.voice." + key) ?? fallback;
  const maxBytes = 512 * 1024;
  const chunkBytes = 24 * 1024;
  const maxLiveChunks = 400;
  const worklet = document.querySelector('link[rel="agent-hub-worklet"]')?.href
    ?? new URL("./voice-pcm-worklet.js", document.currentScript.src);

  function canStream() {
    return typeof AudioWorkletNode === "function" && typeof AudioContext === "function"
      && "audioWorklet" in AudioContext.prototype;
  }

  async function microphone() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(t("browserMicRequired", "Для диктовки здесь нужен доступ браузера к микрофону."));
    }
    try { return await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }); }
    catch (error) {
      if (error.name === "NotAllowedError") throw new Error(t("micPermission", "Разреши доступ к микрофону для диктовки."));
      if (error.name === "NotFoundError") throw new Error(t("micMissing", "Микрофон не найден."));
      throw error;
    }
  }

  async function open(signal) {
    if (typeof MediaRecorder !== "function") {
      throw new Error(t("browserMicRequired", "Для диктовки здесь нужен доступ браузера к микрофону."));
    }
    const stream = await microphone();
    const release = () => stream.getTracks().forEach(track => track.stop());
    try {
      signal?.throwIfAborted();
      const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"]
        .find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 24_000 });
      const fragments = [];
      let size = 0;
      const stop = () => { if (recorder.state !== "inactive") recorder.stop(); };
      const recording = new Promise((resolve, reject) => {
        recorder.addEventListener("dataavailable", ({ data }) => {
          size += data.size;
          if (size <= maxBytes && data.size) fragments.push(data);
          if (size > maxBytes) stop();
        });
        recorder.addEventListener("error", event => reject(event.error ?? new Error(t("micFailed", "Ошибка записи микрофона."))));
        recorder.addEventListener("stop", () => {
          if (size > maxBytes) reject(new Error(t("tooLarge", "Запись превышает размер запроса Hub. Продиктуй её частями.")));
          else if (!size) reject(new Error(t("empty", "Микрофон не записал звук.")));
          else resolve(new Blob(fragments, { type: recorder.mimeType }));
        }, { once: true });
      }).finally(() => {
        signal?.removeEventListener("abort", stop);
        release();
      });
      recorder.start(1000);
      signal?.addEventListener("abort", stop, { once: true });
      return { recording, stop };
    } catch (error) {
      release();
      throw error;
    }
  }

  async function openLive(signal, send, onPreview) {
    const context = new AudioContext({ sampleRate: 16_000 });
    let stream;
    let node;
    try {
      await context.audioWorklet.addModule(worklet);
      stream = await microphone();
      signal?.throwIfAborted();
      node = new AudioWorkletNode(context, "voice-pcm-capture", {
        channelCount: 1, channelCountMode: "explicit",
      });
      context.createMediaStreamSource(stream).connect(node).connect(context.destination);
      await context.resume();
      signal?.throwIfAborted();
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      void context.close().catch(() => {});
      throw error;
    }
    const captured = Promise.withResolvers();
    let stopRequested = false;
    let revision = 0;
    let count = 0;
    const uploads = [Promise.resolve(), Promise.resolve()];
    let uploadError;
    const stop = () => {
      if (stopRequested) return;
      stopRequested = true;
      node.port.postMessage("stop");
    };
    const abort = () => captured.reject(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });

    node.port.onmessage = ({ data }) => {
      if (data === null) {
        captured.resolve();
        return;
      }
      if (count === maxLiveChunks) return;
      const index = count++;
      if (count === maxLiveChunks) stop();
      const lane = index % uploads.length;
      uploads[lane] = uploads[lane].then(async () => {
        if (uploadError) throw uploadError;
        signal?.throwIfAborted();
        const audio = btoa(String.fromCharCode(...new Uint8Array(data)));
        const receipt = await send("voice-dictation-chunk", { index, audio, streaming: true, after: revision });
        if (receipt?.accepted !== true) throw new Error(t("unconfirmed", "Hub не подтвердил получение записи."));
        if (receipt.revision > revision && receipt.preview) {
          revision = receipt.revision;
          onPreview(receipt.preview);
        }
      });
      void uploads[lane].catch(error => {
        uploadError ??= error;
        captured.reject(error);
      });
    };
    node.onprocessorerror = () => captured.reject(new Error(t("interrupted", "Прервалась запись микрофона.")));
    const recording = captured.promise.finally(() => {
      signal?.removeEventListener("abort", abort);
      stopRequested = true;
      node.port.close();
      stream.getTracks().forEach(track => track.stop());
      void context.close().catch(() => {});
    });
    const finish = async (measure = operation => operation()) => {
      await measure(() => Promise.all(uploads));
      signal?.throwIfAborted();
      if (!count) throw new Error(t("empty", "Микрофон не записал звук."));
      return send("voice-dictation-finish", { count });
    };
    return { recording, stop, finish };
  }

  async function upload(blob, control, signal, { id, language, ticket }) {
    const audio = new Uint8Array(await blob.arrayBuffer());
    const count = Math.ceil(audio.length / chunkBytes);
    for (let index = 0; index < count; index += 1) {
      signal?.throwIfAborted();
      const base64 = btoa(String.fromCharCode(...audio.subarray(index * chunkBytes, (index + 1) * chunkBytes)));
      const result = await control("voice-dictation-chunk", { id, index, audio: base64, language, ticket });
      if (result?.accepted !== true) throw new Error(t("unconfirmed", "Hub не подтвердил получение записи."));
    }
    signal?.throwIfAborted();
    return control("voice-dictation-finish", { id, count, language });
  }

  window.AgentHubVoiceCapture = Object.freeze({ open, upload, openLive, canStream });

  const standalone = document.querySelector("[data-voice-capture-window]");
  if (!standalone) return;
  const status = standalone.querySelector("[role=status]");
  const button = standalone.querySelector("button");
  const preview = standalone.querySelector("[data-voice-preview]");
  const title = t("title", "Диктовка в Agent Hub");
  document.title = title;
  const heading = standalone.querySelector("h1");
  if (heading) heading.textContent = title;
  button.textContent = t("record", "Записать");
  const streaming = standalone.dataset.streaming === "true" && canStream();
  const lifetime = new AbortController();
  let settled = false;
  window.addEventListener("pagehide", () => {
    lifetime.abort();
    if (!settled) navigator.sendBeacon("./cancel");
  }, { once: true });
  let capture;
  let submittedAudio;
  let finishLive;
  async function sendLive(action, params) {
    const finish = action === "voice-dictation-finish";
    let response;
    let result;
    try {
      response = await fetch(finish ? "./live-finish" : "./live-chunk", {
        method: "POST", body: JSON.stringify(params), headers: { "Content-Type": "application/json" },
        signal: lifetime.signal,
      });
      result = await response.json();
    } catch (error) {
      const uncertain = !response || response.ok || response.status >= 500;
      throw Object.assign(new Error(error.message), { retryLiveFinish: finish && uncertain && !lifetime.signal.aborted });
    }
    if (!response.ok) throw Object.assign(new Error(result.error), { retryLiveFinish: finish && result.retry === "finish" });
    return result;
  }

  button.addEventListener("click", async () => {
    if (capture) {
      capture.stop();
      return;
    }
    button.disabled = true;
    try {
      if (!submittedAudio && !finishLive) {
        capture = streaming ? await openLive(lifetime.signal, sendLive, text => {
          preview.hidden = false;
          preview.textContent = text;
        }) : await open(lifetime.signal);
        button.textContent = t("recognize", "Распознать");
        button.disabled = false;
        status.textContent = t("recording", "Идёт запись");
        submittedAudio = await capture.recording;
        finishLive = capture.finish;
        capture = null;
        button.disabled = true;
      }
      status.textContent = t("recognizing", "Распознаю…");
      if (finishLive) {
        await finishLive();
        settled = true;
        preview.hidden = true;
        status.textContent = t("sent", "Текст передан в VS Code. Можно закрыть окно.");
        return;
      }
      const response = await fetch("./audio", {
        method: "POST", body: submittedAudio, headers: { "Content-Type": submittedAudio.type || "application/octet-stream" },
        signal: lifetime.signal,
      });
      const result = await response.json();
      if (!response.ok) {
        if (result.terminal === true) {
          settled = true;
          submittedAudio = null;
          button.hidden = true;
          status.textContent = result.error + " " + t("startAgain", "Новую запись можно начать в VS Code.");
          return;
        }
        if (result.retry === "record") submittedAudio = null;
        throw new Error(result.error);
      }
      settled = true;
      submittedAudio = null;
      status.textContent = t("sent", "Текст передан в VS Code. Можно закрыть окно.");
    } catch (error) {
      if (streaming) {
        if (finishLive && error.retryLiveFinish) {
          status.textContent = error.message;
          button.textContent = t("retry", "Повторить отправку");
          button.disabled = false;
          return;
        }
        if (!settled) navigator.sendBeacon("./cancel");
        settled = true;
        button.hidden = true;
        preview.hidden = true;
        status.textContent = error.message + " " + t("startAgain", "Новую запись можно начать в VS Code.");
        return;
      }
      status.textContent = error.message;
      button.textContent = submittedAudio ? t("retry", "Повторить отправку") : t("record", "Записать");
      button.disabled = false;
    } finally {
      capture = null;
    }
  });
})();
