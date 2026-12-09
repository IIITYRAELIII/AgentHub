(() => {
  const maxBytes = 512 * 1024;
  const chunkBytes = 24 * 1024;

  async function open(signal) {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== "function") {
      throw new Error("Для диктовки здесь нужен доступ браузера к микрофону.");
    }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }); }
    catch (error) {
      if (error.name === "NotAllowedError") throw new Error("Разреши доступ к микрофону для диктовки.");
      if (error.name === "NotFoundError") throw new Error("Микрофон не найден.");
      throw error;
    }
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

  window.AgentHubVoiceCapture = Object.freeze({ open, upload });

  const standalone = document.querySelector("[data-voice-capture-window]");
  if (!standalone) return;
  const status = standalone.querySelector("[role=status]");
  const button = standalone.querySelector("button");
  const lifetime = new AbortController();
  let settled = false;
  window.addEventListener("pagehide", () => {
    lifetime.abort();
    if (!settled) navigator.sendBeacon("./cancel");
  }, { once: true });
  let capture;
  let submittedAudio;
  button.addEventListener("click", async () => {
    if (capture) {
      capture.stop();
      return;
    }
    button.disabled = true;
    try {
      if (!submittedAudio) {
        capture = await open(lifetime.signal);
        button.textContent = "Распознать";
        button.disabled = false;
        status.textContent = "Идёт запись";
        submittedAudio = await capture.recording;
        capture = null;
        button.disabled = true;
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
      status.textContent = error.message;
      button.textContent = submittedAudio ? "Повторить отправку" : "Записать";
      button.disabled = false;
    } finally {
      capture = null;
    }
  });
})();
