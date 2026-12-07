import { isUtf8 } from "node:buffer";
import { crc32 } from "node:zlib";
import { SaxesParser } from "saxes";
import yauzl from "yauzl";
import { MAX_ATTACHMENT_BYTES } from "../../domain/attachment-files.mjs";

export const PDF_MIME = "application/pdf";
export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const ZIP_MIME = "application/zip";

const WORD_NAMESPACES = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);
const WORD_DOCUMENT = "word/document.xml";

function attachmentError(code, message) {
  return Object.assign(new Error(message), { code });
}

const readError = format => attachmentError("ERR_OPENCODE_DOCUMENT_READ", `OpenCode не удалось прочитать ${format}.`);
const sizeError = format => attachmentError("ERR_OPENCODE_DOCUMENT_SIZE",
  `Распакованное содержимое ${format} превышает размер, допустимый для вложения Hub.`);

export function requireOpenCodePdf(bytes) {
  if (!bytes?.subarray(0, 1024).includes("%PDF-")) throw readError("PDF");
  const eof = bytes.lastIndexOf("%%EOF");
  if (eof < 0 || !/^[\x00\t\n\f\r ]*$/u.test(bytes.toString("latin1", eof + 5))) throw readError("PDF");
}

function boundedText(value, format) {
  if (Buffer.byteLength(value) > MAX_ATTACHMENT_BYTES) throw sizeError(format);
  return value;
}

async function unpackEntry(zip, entry) {
  const stream = await zip.openReadStreamPromise(entry);
  const bytes = Buffer.concat(await Array.fromAsync(stream), entry.uncompressedSize);
  if (crc32(bytes) !== entry.crc32) throw new Error("ZIP member checksum mismatch");
  return bytes;
}

async function docxText(zip) {
  let main = null;
  for await (const entry of zip.eachEntry()) {
    if (entry.fileName !== WORD_DOCUMENT) continue;
    if (main) throw readError("DOCX");
    if (entry.uncompressedSize > MAX_ATTACHMENT_BYTES) throw sizeError("DOCX");
    main = await unpackEntry(zip, entry);
  }
  if (!main?.length) throw readError("DOCX");

  const parser = new SaxesParser({ xmlns: true });
  const result = [];
  let depth = 0, bodyDepth = 0, textDepth = 0;
  parser.on("doctype", () => { throw readError("DOCX"); });
  parser.on("opentag", tag => {
    depth++;
    if (depth === 1 && (tag.local !== "document" || !WORD_NAMESPACES.has(tag.uri))) throw readError("DOCX");
    if (!WORD_NAMESPACES.has(tag.uri)) return;
    if (depth === 2 && tag.local === "body") bodyDepth = depth;
    if (!bodyDepth) return;
    if (tag.local === "t") textDepth = depth;
    if (tag.local === "tab") result.push("\t");
    if (tag.local === "br" || tag.local === "cr") result.push("\n");
  });
  const appendWordText = value => { if (textDepth) result.push(value); };
  parser.on("text", appendWordText);
  parser.on("cdata", appendWordText);
  parser.on("closetag", tag => {
    if (depth === textDepth) textDepth = 0;
    if (depth === bodyDepth) bodyDepth = 0;
    if (bodyDepth && tag.local === "p" && WORD_NAMESPACES.has(tag.uri)) result.push("\n");
    depth--;
  });
  const encoding = main[0] === 0xff && main[1] === 0xfe ? "utf-16le"
    : main[0] === 0xfe && main[1] === 0xff ? "utf-16be" : "utf-8";
  parser.write(new TextDecoder(encoding, { fatal: true }).decode(main)).close();
  const text = result.join("").trim();
  if (!text) throw attachmentError("ERR_OPENCODE_DOCUMENT_NO_TEXT", "В DOCX нет читаемого текста.");
  return text;
}

async function zipText(zip) {
  const files = [];
  const skipped = [];
  let unpacked = 0;
  for await (const entry of zip.eachEntry()) {
    const { fileName, uncompressedSize } = entry;
    if (fileName.endsWith("/")) continue;
    if (entry.isEncrypted() || ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000) {
      skipped.push(fileName);
      continue;
    }
    unpacked += uncompressedSize;
    if (unpacked > MAX_ATTACHMENT_BYTES) throw sizeError("ZIP");
    const bytes = await unpackEntry(zip, entry);
    if (!isUtf8(bytes) || bytes.includes(0)) {
      skipped.push(fileName);
      continue;
    }
    files.push(`Файл внутри ZIP ${JSON.stringify(fileName)}\n${bytes.toString("utf8")}`);
  }
  if (!files.length) throw attachmentError("ERR_OPENCODE_DOCUMENT_NO_TEXT", "В ZIP нет доступных файлов с текстом UTF-8.");
  if (skipped.length) files.push(`Записи ZIP без доступного текста UTF-8: ${JSON.stringify(skipped)}`);
  return boundedText(files.join("\n\n"), "ZIP");
}

export async function openCodeArchiveText(bytes, mime) {
  const format = mime === DOCX_MIME ? "DOCX" : "ZIP";
  let zip;
  try {
    if (!bytes) throw readError(format);
    zip = await yauzl.fromBufferPromise(bytes, { strictFileNames: true });
    const text = mime === DOCX_MIME ? await docxText(zip) : await zipText(zip);
    return Buffer.from(text);
  } catch (error) {
    if (error.code?.startsWith("ERR_OPENCODE_DOCUMENT_")) throw error;
    throw readError(format);
  } finally {
    zip?.close();
  }
}

async function readPdf(bytes, readDocument) {
  let loadingTask;
  try {
    requireOpenCodePdf(bytes);
    const { getResolvedPDFJS } = await import("unpdf");
    const { getDocument } = await getResolvedPDFJS();
    loadingTask = getDocument({ data: new Uint8Array(bytes), stopAtErrors: true, isEvalSupported: false,
      useSystemFonts: true, verbosity: 0 });
    const document = await loadingTask.promise;
    if (!document.numPages) throw readError("PDF");
    return await readDocument(document);
  } catch (error) {
    if (error.code === "ERR_OPENCODE_PDF_NO_TEXT" || error.code?.startsWith("ERR_OPENCODE_DOCUMENT_")) throw error;
    throw readError("PDF");
  } finally {
    await loadingTask?.destroy();
  }
}

export async function validateNativeOpenCodePdf(bytes) {
  await readPdf(bytes, async document => {
    for (let page = 1; page <= document.numPages; page++) await document.getPage(page);
  });
}

export function openCodePdfText(bytes) {
  return readPdf(bytes, async document => {
    const { extractText } = await import("unpdf");
    const { text } = await extractText(document, { mergePages: true });
    if (!text.trim()) throw attachmentError("ERR_OPENCODE_PDF_NO_TEXT",
      "В PDF нет текстового слоя. Для скана выбери модель OpenCode с поддержкой PDF.");
    return Buffer.from(boundedText(text, "PDF"));
  });
}
