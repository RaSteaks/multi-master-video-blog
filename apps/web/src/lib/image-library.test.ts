import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { imageFileSha256 } from "./image-library";

test("the browser hashes every byte across chunk boundaries independently of the filename", async () => {
  const chunkBytes = 1024 ** 2;
  const bytes = new Uint8Array(2 * chunkBytes + 17);
  bytes[chunkBytes] = 113;
  bytes[bytes.length - 1] = 207;
  const expected = createHash("sha256").update(bytes).digest("hex");
  const signal = new AbortController().signal;
  const first = new File([
    bytes.subarray(0, chunkBytes), bytes.subarray(chunkBytes, 2 * chunkBytes), bytes.subarray(2 * chunkBytes),
  ], "cover.png");
  expect(await imageFileSha256(first, signal)).toBe(expected);
  expect(await imageFileSha256(new File([bytes], "album.png"), signal)).toBe(expected);
  bytes[bytes.length - 1]++;
  expect(await imageFileSha256(new File([bytes], "cover.png"), signal)).not.toBe(expected);
  await expect(imageFileSha256(first, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});

test("canceling a selection closes an in-progress file stream and rejects its partial hash", async () => {
  const opened = Promise.withResolvers<void>();
  let canceled = false;
  class PendingFile extends File {
    override stream() {
      return new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull() { opened.resolve(); },
        cancel() { canceled = true; },
      });
    }
  }
  const control = new AbortController();
  const digest = imageFileSha256(new PendingFile(["photo"], "pending.png"), control.signal);
  await opened.promise;
  control.abort();
  await expect(digest).rejects.toMatchObject({ name: "AbortError" });
  expect(canceled).toBe(true);
});
