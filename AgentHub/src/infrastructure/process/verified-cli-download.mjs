import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export async function downloadVerifiedCliFile(request, url, file, {
  digest, size, maximumBytes, signal, redirect = "error",
}) {
  const response = await request(url, { signal, redirect });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("CLI download failed");
  }
  const hash = createHash("sha256");
  let bytes = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maximumBytes || (size !== undefined && bytes > size)) {
        return done(new Error("Unexpected CLI download size"));
      }
      hash.update(chunk);
      done(null, chunk);
    },
  }), createWriteStream(file, { flags: "wx" }), { signal });
  if ((size !== undefined && bytes !== size) || hash.digest("hex") !== digest) {
    throw new Error("CLI download does not match the published checksum");
  }
}
