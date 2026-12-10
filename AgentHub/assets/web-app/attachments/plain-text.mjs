export const PLAIN_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

const invalidText = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u;
const legacyTextLayout = /[ \t\r\n]|[\p{Letter}\p{Number}][!"'(),.:;?]/u;

function decode(bytes, encoding) {
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return invalidText.test(text) ? null : text;
  } catch {
    return null;
  }
}

export function decodePreviewText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode(bytes, "utf-16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode(bytes, "utf-16be");
  const utf8 = decode(bytes, "utf-8");
  if (utf8 !== null || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) return utf8;

  // Windows-1251 is common in older BSL files. Its decoder alone would also
  // accept arbitrary bytes, so require Cyrillic and whitespace or punctuation.
  // Punctuation next to a word also covers a BSL statement on a single line.
  const legacy = decode(bytes, "windows-1251");
  return legacy !== null && !legacy.includes("\ufffd")
    && /\p{Script=Cyrillic}{2}/u.test(legacy) && legacyTextLayout.test(legacy) ? legacy : null;
}

if (typeof window !== "undefined") {
  window.AgentHubPlainText = Object.freeze({ decodePreviewText, PLAIN_TEXT_PREVIEW_BYTES });
}
