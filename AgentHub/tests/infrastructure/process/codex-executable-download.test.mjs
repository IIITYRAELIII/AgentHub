import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { provisionDirectCodexPackage } from "../../../src/infrastructure/process/codex-executable-download.mjs";

test("direct Codex refuses a corrupted archive before extraction or version publication", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-codex-download-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const observed = [];
  const tag = "rust-v0.177.4";
  await assert.rejects(provisionDirectCodexPackage({ root,
    executeTar: () => assert.fail("Unverified archive reached tar"),
    async request(url, options) {
      observed.push(url);
      assert.equal(options.redirect, "error");
      if (url.endsWith("/latest")) return Response.json({ tag_name: tag });
      if (url.endsWith("/release.json")) return Response.json({ tag_name: tag, assets: [
        { name: "codex-package-x86_64-pc-windows-msvc.tar.gz", digest: "sha256:" + "1".repeat(64) },
      ] });
      return new Response("wrong bytes");
    },
  }), /published checksum/u);
  assert.deepEqual(observed, [
    "https://releases.openai.com/codex/channels/latest",
    "https://releases.openai.com/codex/releases/0.177.4/release.json",
    "https://releases.openai.com/codex/releases/0.177.4/codex-package-x86_64-pc-windows-msvc.tar.gz",
  ]);
  assert.deepEqual(await readdir(root), []);
});
