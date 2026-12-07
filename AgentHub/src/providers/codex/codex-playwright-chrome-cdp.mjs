import { readFile } from "node:fs/promises";
import path from "node:path";

export const chromeDebuggingSettings = "chrome://inspect/#remote-debugging";

export async function connectChromeApproval(signal) {
  const root = path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "User Data");
  if (!path.isAbsolute(root)) throw new Error("Chrome's local profile location is unavailable.");
  const portFile = await readFile(path.join(root, "DevToolsActivePort"), "utf8").catch(() => "");
  const portText = portFile.split(/\r?\n/u)[0];
  const port = Number(portText);
  if (!/^\d{1,5}$/u.test(portText) || port < 1 || port > 65535) {
    throw new Error("Enable Remote Debugging in Chrome at " + chromeDebuggingSettings + ", then try again.");
  }
  const local = "127.0.0.1:" + port;
  const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
  const version = await fetch("http://" + local + "/json/version", { signal: checkSignal, redirect: "error" }).catch(() => null);
  void version?.body?.cancel().catch(() => {});
  // Chrome's approval-only listener disables HTTP discovery and accepts the
  // bare browser path. Never use a debugger URL from HTTP or a flag-launched GUID.
  if (version?.status !== 404) {
    throw new Error("Enable Chrome's approval-based Remote Debugging at " + chromeDebuggingSettings + ".");
  }
  return openChromeCdp("ws://" + local + "/devtools/browser", signal);
}

export async function openChromeCdp(endpoint, signal, timeout = 60_000) {
  signal.throwIfAborted();
  const socket = new WebSocket(endpoint);
  try {
    await new Promise((resolve, reject) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
      const listeners = new AbortController();
      const finish = error => {
        listeners.abort();
        if (error) reject(error);
        else resolve();
      };
      const options = { once: true, signal: listeners.signal };
      socket.addEventListener("open", () => finish(), options);
      const refused = () => finish(new Error("Chrome declined or closed the debugging connection."));
      socket.addEventListener("error", refused, options);
      socket.addEventListener("close", refused, options);
      deadline.addEventListener("abort", () => finish(new Error("Waiting for Chrome Allow ended.")), options);
      if (deadline.aborted) finish(deadline.reason);
    });
    signal.throwIfAborted();
    return new ChromeCdpConnection(socket);
  } catch (error) {
    socket.close();
    throw error;
  }
}

class ChromeCdpConnection {
  #id = 0;
  #replies = new Map();
  #events = new Set();
  #closed = new Set();

  constructor(socket) {
    this.socket = socket;
    socket.addEventListener("message", event => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        this.close();
        return;
      }
      if (message.id !== undefined) this.#replies.get(message.id)?.(message);
      else for (const listener of this.#events) listener(message);
    });
    socket.addEventListener("close", () => {
      for (const finish of this.#replies.values()) finish();
      for (const listener of this.#closed) listener();
      this.#events.clear();
      this.#closed.clear();
    });
  }

  get connected() {
    return this.socket.readyState === WebSocket.OPEN;
  }

  onEvent(listener) {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  onClose(listener) {
    this.#closed.add(listener);
    return () => this.#closed.delete(listener);
  }

  async send(method, params, sessionId) {
    if (!this.connected) throw new Error("Chrome debugging connection is closed.");
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const finish = message => {
        clearTimeout(timer);
        this.#replies.delete(id);
        if (message && !message.error) resolve(message.result);
        else reject(new Error("Chrome did not complete " + method + "."));
      };
      const timer = setTimeout(finish, 35_000);
      this.#replies.set(id, finish);
      try {
        this.socket.send(JSON.stringify({ id, method, params, sessionId }));
      } catch {
        finish();
      }
    });
  }

  close() {
    this.socket.close();
  }
}
