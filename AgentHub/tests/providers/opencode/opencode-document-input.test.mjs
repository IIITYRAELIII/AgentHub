import assert from "node:assert/strict";
import test from "node:test";
import { MAX_ATTACHMENT_BYTES } from "../../../src/domain/attachment-files.mjs";
import { DOCX_MIME, ZIP_MIME, openCodeArchiveText, openCodePdfText, requireOpenCodePdf } from "../../../src/providers/opencode/opencode-document-input.mjs";
import { docxFixture, pdfFixture, zipFixture } from "../../fixtures/document-fixtures.mjs";

test("PDF text fallback and DOCX preserve readable text", async () => {
  const pdf = pdfFixture();
  requireOpenCodePdf(pdf);
  assert.equal((await openCodePdfText(pdf)).toString(), "PDF document in Hub");
  assert.equal((await openCodeArchiveText(docxFixture(), DOCX_MIME)).toString(), "Документ Word\nЖирный текст");
  assert.throws(() => requireOpenCodePdf(Buffer.from("not PDF")), { code: "ERR_OPENCODE_DOCUMENT_READ" });
  await assert.rejects(openCodePdfText(Buffer.from("%PDF-1.4\nbroken")), { code: "ERR_OPENCODE_DOCUMENT_READ" });
});

test("ZIP exposes named UTF-8 members and reports binary entries without reading a path", async () => {
  const zip = zipFixture([["nested/заметка.txt", "Контроль из ZIP"], ["binary.bin", Buffer.from([0, 0xff])]]);
  const body = (await openCodeArchiveText(zip, ZIP_MIME)).toString();
  assert.match(body, /"nested\/заметка.txt"\nКонтроль из ZIP/u);
  assert.match(body, /Записи ZIP без доступного текста UTF-8: \["binary.bin"\]/u);
  await assert.rejects(openCodeArchiveText(zipFixture([["../unrelated.txt", "outside"]]), ZIP_MIME),
    { code: "ERR_OPENCODE_DOCUMENT_READ" });
});

test("archives refuse corrupt, oversized and non-document input", async () => {
  const zip = zipFixture([["text.txt", "readable text"]]);
  const directoryOffset = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt32LE(0, directoryOffset + 16);
  await assert.rejects(openCodeArchiveText(zip, ZIP_MIME), { code: "ERR_OPENCODE_DOCUMENT_READ" });
  await assert.rejects(openCodeArchiveText(zipFixture([["text.txt", Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61)]]), ZIP_MIME),
    { code: "ERR_OPENCODE_DOCUMENT_SIZE" });
  await assert.rejects(openCodeArchiveText(zipFixture([["text.txt", "not a DOCX"]]), DOCX_MIME),
    { code: "ERR_OPENCODE_DOCUMENT_READ" });
});
