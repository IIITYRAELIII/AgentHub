import { randomUUID } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { attachmentMetadataFromId, MAX_ATTACHMENT_BYTES } from "../../domain/attachment-files.mjs";
import { pathInsideOrSame } from "../filesystem/config.mjs";

const origin = "https://storage.to";
const retentionDays = 7;
const retentionMs = retentionDays * 24 * 60 * 60 * 1000;

async function readStagedFile(root, file) {
  const metadata = attachmentMetadataFromId(path.basename(file));
  const unavailable = () => { throw new Error("Файл вложения отчёта недоступен."); };
  const target = await realpath(file).catch(unavailable);
  if (!metadata || target === root || !pathInsideOrSame(target, root)) {
    throw new Error("Некорректное вложение отчёта.");
  }
  const input = await open(target, "r").catch(unavailable);
  try {
    const before = await input.stat();
    if (!before.isFile() || !before.size || before.size > MAX_ATTACHMENT_BYTES) {
      throw new Error("Вложение отчёта должно быть файлом не больше 20 МиБ.");
    }
    const body = Buffer.alloc(before.size);
    const { bytesRead } = await input.read({ buffer: body, position: 0 });
    const after = await input.stat();
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error("Файл вложения изменился во время чтения.");
    }
    return { body, filename: metadata.name, contentType: metadata.type };
  } finally { await input.close(); }
}

function signedUploadTarget(value) {
  const url = URL.parse(value ?? "");
  if (url?.protocol !== "https:" || url.port || url.username || url.password
    || !/^(?:[a-f0-9]{32}\.)?r2\.cloudflarestorage\.com$/u.test(url.hostname)) {
    throw new Error("storage.to вернул некорректный адрес загрузки.");
  }
  return url.href;
}

export async function publishFeedbackAttachments(files, { attachmentDirectory, fetchImpl = fetch }) {
  const root = await realpath(attachmentDirectory);
  const visitor = randomUUID();
  const links = [];
  const owned = [];
  async function exchange(url, options) {
    const response = await fetchImpl(url, {
      ...options, headers: { "User-Agent": "AgentHub", ...options.headers },
      redirect: "error", signal: AbortSignal.timeout(30_000),
    }).catch(() => { throw new Error("Нет связи с storage.to."); });
    if (!response.ok) throw new Error("storage.to ответил HTTP " + response.status + ".");
    return response;
  }
  const post = (route, body) => exchange(origin + "/api" + route, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Visitor-Token": visitor },
    body: JSON.stringify(body),
  });
  const json = response => response.json().catch(() => { throw new Error("storage.to вернул нечитаемый ответ."); });
  const discard = () => Promise.allSettled(owned.map(({ id, owner }) => exchange(origin + "/api/file/" + id, {
    method: "DELETE", headers: { Authorization: "Owner " + owner },
  })));
  try {
    for (const file of files) {
      const { body, filename, contentType } = await readStagedFile(root, file);
      const fields = { filename, size: body.length, content_type: contentType };
      const init = await json(await post("/upload/init", fields));
      if (init?.success !== true || init.type !== "single" || !init.r2_key || typeof init.r2_key !== "string") {
        throw new Error("storage.to не подготовил загрузку вложения.");
      }
      const upload = await exchange(signedUploadTarget(init.upload_url), {
        method: "PUT", headers: { "Content-Type": contentType }, body,
      });
      await upload.body?.cancel();
      const confirmed = await post("/upload/confirm", { ...fields, r2_key: init.r2_key, expiry_days: retentionDays });
      const result = await json(confirmed);
      const { id, url, expires_at: expiry } = result?.file ?? {};
      if (typeof id !== "string" || !/^[a-z0-9]{9}$/iu.test(id)) {
        throw new Error("storage.to вернул некорректный идентификатор файла.");
      }
      const owner = result.owner_token;
      if (typeof owner === "string" && owner && !/[\s\x00-\x1f\x7f]/u.test(owner)) owned.push({ id, owner });
      const lifetime = Date.parse(expiry) - Date.parse(confirmed.headers.get("Date"));
      // The service's Date header has second precision and can lag creation.
      if (result.success !== true || url !== origin + "/" + id
        || !Number.isFinite(lifetime) || Math.abs(lifetime - retentionMs) > 60_000) {
        throw new Error("storage.to не подтвердил ссылку на 7 суток.");
      }
      links.push({ name: filename, url });
    }
    return { links, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}
