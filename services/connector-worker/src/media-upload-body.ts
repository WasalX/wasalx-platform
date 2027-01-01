import type { IncomingMessage } from "node:http";

export class MediaUploadReadTimeoutError extends Error {}
export class MediaUploadBodyError extends Error {}

export async function readRequestBytes(
  request: IncomingMessage,
  maximum: number,
  timeoutMs: number,
) {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (!Number.isSafeInteger(declared) || declared < 1 || declared > maximum)
    throw new MediaUploadBodyError();

  const bytes = new Uint8Array(declared);
  let offset = 0;
  const deadline = Date.now() + timeoutMs;
  const iterator = request[Symbol.asyncIterator]();
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new MediaUploadReadTimeoutError();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        iterator.next(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new MediaUploadReadTimeoutError()),
            remaining,
          );
        }),
      ]).finally(() => {
        if (timeout) clearTimeout(timeout);
      });
      if (result.done) break;
      const chunk =
        typeof result.value === "string"
          ? new TextEncoder().encode(result.value)
          : result.value;
      if (offset + chunk.byteLength > declared)
        throw new MediaUploadBodyError();
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } catch (error) {
    request.pause();
    throw error;
  }
  if (offset !== declared) throw new MediaUploadBodyError();
  return bytes;
}
