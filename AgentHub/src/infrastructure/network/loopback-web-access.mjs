import { createHmac, timingSafeEqual } from "node:crypto";

export const LOCAL_WEB_SECRET_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;
export const LOCAL_SESSION_COOKIE = "agent_hub_local";
export const LOCAL_WINDOW_ORIGIN = "http://127.0.0.1:47831";
const frameLifetimeMs = 30_000;
const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];

function isLocalHttpOrigin(value) {
  const url = URL.parse(value ?? "");
  return url?.protocol === "http:" && url.origin === value && loopbackHosts.includes(url.hostname);
}

function signLocalProof(secret, purpose, value) {
  return createHmac("sha256", secret).update(purpose + "\n" + value).digest("base64url");
}

export function localWindowFrameUrl(parentOrigin, secret, now = Date.now()) {
  if (!isLocalHttpOrigin(parentOrigin) || !LOCAL_WEB_SECRET_PATTERN.test(secret)) return null;
  const expires = String(now + frameLifetimeMs);
  const proof = signLocalProof(secret, "panel-frame", parentOrigin + "\n" + expires);
  const url = new URL("/embed", LOCAL_WINDOW_ORIGIN);
  url.search = new URLSearchParams({ parentOrigin, expires, proof }).toString();
  return url.href;
}

export function localWindowFrameParent(url, secret, now = Date.now()) {
  const parentOrigin = url.searchParams.get("parentOrigin");
  const expires = url.searchParams.get("expires");
  const proof = url.searchParams.get("proof");
  if (!isLocalHttpOrigin(parentOrigin) || !LOCAL_WEB_SECRET_PATTERN.test(secret)
      || !/^\d{13}$/u.test(expires ?? "") || Number(expires) < now || Number(expires) > now + frameLifetimeMs
      || !/^[A-Za-z0-9_-]{43}$/u.test(proof ?? "")) return null;
  const expected = signLocalProof(secret, "panel-frame", parentOrigin + "\n" + expires);
  return timingSafeEqual(Buffer.from(proof), Buffer.from(expected)) ? parentOrigin : null;
}

export function localBrowserEntryProof(secret, challenge, { startingInstance } = {}) {
  if (!LOCAL_WEB_SECRET_PATTERN.test(secret) || !/^[a-f0-9]{32}$/u.test(challenge ?? "")) return null;
  if (startingInstance === undefined) return signLocalProof(secret, "browser-entry", challenge);
  return typeof startingInstance === "string" && startingInstance.length > 0
    ? signLocalProof(secret, "browser-startup", challenge + "\n" + startingInstance) : null;
}

export function localWebAccessUrl(baseUrl, secret) {
  if (!LOCAL_WEB_SECRET_PATTERN.test(String(secret ?? ""))) {
    throw new Error("Local Web secret is invalid");
  }
  const url = new URL(String(baseUrl));
  if (!loopbackHosts.includes(url.hostname)) {
    throw new Error("Local Web access URL must use a loopback host");
  }
  url.hash = `access=${encodeURIComponent(secret)}`;
  return url.toString();
}
