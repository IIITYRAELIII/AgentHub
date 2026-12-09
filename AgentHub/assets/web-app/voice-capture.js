(() => {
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
      throw new Error("Для диктовки здесь нужен доступ браузера к микрофону.");
    }
    try { return await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }); }
    catch (error) {
      if (error.name === "NotAllowedError") throw new Error("Разреши доступ к микрофону для диктовки.");
      if (error.name === "NotFoundError") throw new Error("Микрофон не найден.");
      throw error;
    }
  }

  async function open(signal) {
    if (typeof MediaRecorder !== "function") {
      throw new Error("Для диктовки здесь нужен доступ браузера к микрофону.");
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
        recorder.addEventListener("error", event => reject(event.error ?? new Error("Ошибка записи микрофона.")));
        recorder.addEventListener("stop", () => {
          if (size > maxBytes) reject(new Error("Запись превышает размер запроса Hub. Продиктуй её частями."));
          else if (!size) reject(new Error("Микрофон не записал звук."));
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
    let pending = Promise.resolve();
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
      pending = pending.then(async () => {
        signal?.throwIfAborted();
        const audio = btoa(String.fromCharCode(...new Uint8Array(data)));
        const receipt = await send("voice-dictation-chunk", { index, audio, streaming: true, after: revision });
        if (receipt?.accepted !== true) throw new Error("Hub не подтвердил получение записи.");
        if (receipt.revision > revision && receipt.preview) {
          revision = receipt.revision;
          onPreview(receipt.preview);
        }
      });
      void pending.catch(captured.reject);
    };
    node.onprocessorerror = () => captured.reject(new Error("Прервалась запись микрофона."));
    const recording = captured.promise.finally(() => {
      signal?.removeEventListener("abort", abort);
      stopRequested = true;
      node.port.close();
      stream.getTracks().forEach(track => track.stop());
      void context.close().catch(() => {});
    });
    const finish = async () => {
      await pending;
      signal?.throwIfAborted();
      if (!count) throw new Error("Микрофон не записал звук.");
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
      if (result?.accepted !== true) throw new Error("Hub не подтвердил получение записи.");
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
  const streaming = standalone.dataset.streaming === "true" && canStream();
  const lifetime = new AbortController();
  let settled = false;
  window.addEventListener("pagehide", () => {
    lifetime.abort();
    if (!settled) navigator.sendBeacon("./cancel");
  }, { once: true });
  let capture;
  let submittedAudio;
  async function sendLive(action, params) {
    const response = await fetch(action === "voice-dictation-chunk" ? "./live-chunk" : "./live-finish", {
      method: "POST", body: JSON.stringify(params), headers: { "Content-Type": "application/json" },
      signal: lifetime.signal,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }

  button.addEventListener("click", async () => {
    if (capture) {
      capture.stop();
      return;
    }
    button.disabled = true;
    try {
      if (!submittedAudio) {
        capture = streaming ? await openLive(lifetime.signal, sendLive, text => {
          preview.hidden = false;
          preview.textContent = text;
        }) : await open(lifetime.signal);
        button.textContent = "Распознать";
        button.disabled = false;
        status.textContent = "Идёт запись";
        submittedAudio = await capture.recording;
        const stopped = capture;
        capture = null;
        button.disabled = true;
        if (stopped.finish) {
          status.textContent = "Распознаю…";
          await stopped.finish();
          settled = true;
          preview.hidden = true;
          status.textContent = "Текст передан в VS Code. Можно закрыть окно.";
          return;
        }
      }
      status.textContent = "Распознаю…";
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
          status.textContent = result.error + " Новую запись можно начать в VS Code.";
          return;
        }
        if (result.retry === "record") submittedAudio = null;
        throw new Error(result.error);
      }
      settled = true;
      submittedAudio = null;
      status.textContent = "Текст передан в VS Code. Можно закрыть окно.";
    } catch (error) {
      if (streaming) {
        if (!settled) navigator.sendBeacon("./cancel");
        settled = true;
        button.hidden = true;
        preview.hidden = true;
        status.textContent = error.message + " Новую запись можно начать в VS Code.";
        return;
      }
      status.textContent = error.message;
      button.textContent = submittedAudio ? "Повторить отправку" : "Записать";
      button.disabled = false;
    } finally {
      capture = null;
    }
  });
})();
