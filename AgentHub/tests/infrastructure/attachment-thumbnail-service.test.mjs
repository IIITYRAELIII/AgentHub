import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AttachmentThumbnailService } from "../../src/infrastructure/media/attachment-thumbnail-service.mjs";

test("Attachment thumbnails are generated once and reused from the disk cache", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-thumbnail-"));
  try {
    const attachments = path.join(root, "attachments");
    const source = path.join(attachments, "image-1.png");
    await mkdir(attachments, { recursive: true });
    await writeFile(source, Buffer.from("original-image"));
    let generations = 0;
    const service = new AttachmentThumbnailService({
      attachmentRoot: attachments,
      generateThumbnail: async ({ target }) => {
        generations += 1;
        await writeFile(target, Buffer.from("small-webp"));
      },
    });
    const [first, concurrent] = await Promise.all([
      service.create(source),
      service.create(source),
    ]);
    const cached = await service.create(source);
    assert.equal(generations, 1);
    assert.equal(first.file, concurrent.file);
    assert.equal(first.file, cached.file);
    assert.equal(first.type, "image/webp");
    assert.match(first.etag, /^"thumbnail-[a-f0-9]{32}"$/u);
    assert.equal(path.dirname(first.file), path.join(attachments, ".thumbnails"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an independent cold thumbnail can generate while another is held and a failure releases its slot", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-thumbnail-pool-"));
  const names = ["held.png", "next.png", "waiting.png"];
  const files = names.map(name => path.join(root, name));
  let releaseHeld, releaseNext, noteHeld, noteNext;
  const held = new Promise(resolve => { releaseHeld = resolve; });
  const next = new Promise(resolve => { releaseNext = resolve; });
  const heldStarted = new Promise(resolve => { noteHeld = resolve; });
  const nextStarted = new Promise(resolve => { noteNext = resolve; });
  const calls = [];
  let active = 0;
  let peak = 0;
  const service = new AttachmentThumbnailService({
    attachmentRoot: root,
    generateThumbnail: async ({ source, target }) => {
      const name = path.basename(source);
      calls.push(name);
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (name === names[0]) {
          noteHeld();
          await held;
          throw new Error("fixture generation failure");
        }
        if (name === names[1]) {
          noteNext();
          await next;
        }
        await writeFile(target, Buffer.from("small-webp"));
      } finally {
        active -= 1;
      }
    },
  });
  let timeout;
  const reads = [];
  try {
    await Promise.all(files.map(file => writeFile(file, Buffer.from("original-image"))));
    reads.push(assert.rejects(service.create(files[0]), /fixture generation failure/));
    await heldStarted;
    reads.push(service.create(files[1]), service.create(files[1]));
    await Promise.race([nextStarted, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("the independent source waited for the held one")), 2_000);
    })]);
    reads.push(service.create(files[2]));
    releaseHeld();
    await reads[3];
    releaseNext();
    const [, first, duplicate] = await Promise.all(reads);
    assert.deepEqual(calls, names);
    assert.equal(peak, 2);
    assert.equal(first.file, duplicate.file);
  } finally {
    clearTimeout(timeout);
    releaseHeld();
    releaseNext();
    await Promise.allSettled(reads);
    await rm(root, { recursive: true, force: true });
  }
});
