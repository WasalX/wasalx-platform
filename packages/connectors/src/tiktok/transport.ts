import { z } from "zod";
import {
  cancelResponseBody,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";

const endpoint =
  "https://business-api.tiktok.com/open_api/v1.3/business/message/";
const envelope = z.object({
  code: z.literal(0),
  error: z.never().optional(),
  data: z.record(z.string(), z.unknown()),
});

type Route =
  "send/" | "capabilities/get/" | "media/upload/" | "media/download/";
export type MessageApi = {
  signal: AbortSignal;
  check: () => number;
  request: (
    route: Route,
    params: URLSearchParams | FormData | Record<string, unknown>,
    beforeDispatch?: () => void,
  ) => Promise<z.infer<typeof envelope>["data"]>;
  download: (url: URL) => Promise<Response>;
};

export async function withMessageApi<T>(
  {
    accessToken,
    timeoutMs,
    expiresAtMs,
  }: { accessToken: string; timeoutMs: number; expiresAtMs: number },
  transport: typeof fetch,
  upstream: AbortSignal | undefined,
  now: () => number,
  run: (api: MessageApi) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = upstream
    ? AbortSignal.any([controller.signal, upstream])
    : controller.signal;
  function check() {
    signal.throwIfAborted();
    const time = now();
    signal.throwIfAborted();
    return time;
  }
  async function fetchResponse(
    url: URL,
    init: RequestInit,
    beforeDispatch?: () => void,
  ) {
    check();
    beforeDispatch?.();
    const response = await transport(url.href, {
      ...init,
      redirect: "error",
      signal,
    });
    if (signal.aborted || response.status !== 200 || response.redirected) {
      cancelResponseBody(response);
      throw new Error("TikTok request failed");
    }
    return response;
  }
  const api: MessageApi = {
    signal,
    check,
    async request(route, params, beforeDispatch) {
      const url = new URL(route, endpoint);
      const headers: Record<string, string> = { "Access-Token": accessToken };
      let body;
      if (params instanceof URLSearchParams) url.search = params.toString();
      else if (params instanceof FormData) body = params;
      else {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(params);
      }
      const response = await fetchResponse(
        url,
        {
          method: body ? "POST" : "GET",
          headers,
          body,
        },
        beforeDispatch,
      );
      const bytes = await readBoundedBytes(
        response,
        65536,
        () => new Error("Oversized TikTok response"),
        signal,
      );
      check();
      return envelope.parse(JSON.parse(UTF8_FATAL_DECODER.decode(bytes))).data;
    },
    download: (url) =>
      fetchResponse(url, { method: "GET", headers: { "x-user": accessToken } }),
  };
  const remaining = Math.min(timeoutMs, expiresAtMs - check());
  const timer = setTimeout(() => controller.abort(), remaining);
  let abort!: () => void;
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([run(api), deadline]);
    check();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}
