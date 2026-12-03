import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAttachmentStorageName } from "../../../src/domain/attachment-files.mjs";
import { publishFeedbackAttachments } from "../../../src/infrastructure/network/feedback-attachment-storage.mjs";

const now = "Thu, 03 Dec 2026 10:00:00 GMT";
const sevenDays = "2026-12-10T10:00:00Z";
const signed = "https://r2.cloudflarestorage.com/fixture?signature=synthetic";
const origin = "https://storage.to";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-feedback-storage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attachmentDirectory = path.join(dir, "attachments");
  await mkdir(attachmentDirectory);
  const contents = Buffer.from("synthetic report\n");
  const file = path.join(attachmentDirectory, createAttachmentStorageName("report.txt"));
  await writeFile(file, contents);
  return { dir, file, contents, attachmentDirectory };
}

function provider({ uploadUrl = signed, expires = sevenDays, secondInitStatus } = {}) {
  const calls = [];
  let initCount = 0;
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.redirect, "error");
    if (url === origin + "/api/upload/init") {
      if (++initCount === 2 && secondInitStatus) return new Response(null, { status: secondInitStatus });
      return Response.json({ success: true, type: "single", upload_url: uploadUrl, r2_key: "fixture" });
    }
    if (url === signed && options.method === "PUT") return new Response(null);
    if (url === origin + "/api/upload/confirm") {
      return Response.json({ success: true,
        file: { id: "AbCd01234", url: origin + "/AbCd01234", expires_at: expires },
        owner_token: "owner_fixture",
      }, { headers: { Date: now } });
    }
    assert.equal(url, origin + "/api/file/AbCd01234");
    assert.equal(options.method, "DELETE");
    assert.equal(options.headers.Authorization, "Owner owner_fixture");
    return new Response(null, { status: 204 });
  };
  return { calls, fetchImpl };
}

test("feedback sends staged bytes to the signed edge and exposes only the seven-day share", async t => {
  const { attachmentDirectory, file, contents } = await fixture(t);
  const { calls, fetchImpl } = provider();
  const result = await publishFeedbackAttachments([file], { attachmentDirectory, fetchImpl });
  assert.deepEqual(result.links, [{ name: "report.txt", url: origin + "/AbCd01234" }]);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    filename: "report.txt", size: contents.length, content_type: "text/plain",
  });
  assert.deepEqual(calls[1].options.body, contents);
  assert.equal(calls[1].options.headers["X-Visitor-Token"], undefined);
  assert.equal(calls[1].options.headers.Authorization, undefined);
  assert.equal(JSON.parse(calls[2].options.body).expiry_days, 7);
  assert.equal(calls[0].options.headers["X-Visitor-Token"], calls[2].options.headers["X-Visitor-Token"]);
  assert.equal(calls.length, 3);
  assert.deepEqual((await result.discard()).map(item => item.status), ["fulfilled"]);
});

test("feedback rejects a foreign upload host and a short expiry; removes partial placements", async t => {
  const { attachmentDirectory, file } = await fixture(t);
  for (const [options, files, error, methods] of [
    [{ uploadUrl: "https://elsewhere.test/receive" }, [file], /адрес загрузки/u, ["POST"]],
    [{ expires: "2026-12-06T10:00:00Z" }, [file], /7 суток/u, ["POST", "PUT", "POST", "DELETE"]],
    [{ secondInitStatus: 429 }, [file, file], /429/u, ["POST", "PUT", "POST", "POST", "DELETE"]],
  ]) {
    const { calls, fetchImpl } = provider(options);
    await assert.rejects(publishFeedbackAttachments(files, { attachmentDirectory, fetchImpl }), error);
    assert.deepEqual(calls.map(call => call.options.method), methods);
  }
});

test("feedback never uploads an attachment through a junction that leaves local staging", async t => {
  const { dir, attachmentDirectory, file, contents } = await fixture(t);
  const outside = path.join(dir, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, path.basename(file)), contents);
  const junction = path.join(attachmentDirectory, "outside");
  await symlink(outside, junction, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(publishFeedbackAttachments([path.join(junction, path.basename(file))], {
    attachmentDirectory, fetchImpl: async () => assert.fail("Outside bytes must never be published"),
  }), /Некорректное вложение/u);
});
