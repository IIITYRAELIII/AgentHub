import assert from "node:assert/strict";

export function compactTransferCapability(url) {
  const match = /^#v2\.(?:([A-Za-z0-9_-]{1,32})\.)?([A-Za-z0-9_-]{22})([A-Za-z0-9_-]{43})$/u.exec(new URL(url).hash);
  assert.ok(match, "expected a compact transfer link");
  const [, kid = "transfer-v1", encodedId, secret] = match;
  const hex = Buffer.from(encodedId, "base64url").toString("hex");
  const shareId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  return { kid, shareId, secret };
}
