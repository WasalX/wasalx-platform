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
  ) => Promise<z.infer<typeof envelope>["data"]>;
  download: (url: URL) => Promise<Response>;
};

export async function withMessageApi<T>(
  { accessToken, timeoutMs }: { accessToken: string; timeoutMs: number },
  transport: typeof fetch,
  now: () => number,
  run: (api: MessageApi) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const deadline = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    }),
  );
  function check() {
    signal.throwIfAborted();
    return now();
  }
  async function fetchResponse(url: URL, init: RequestInit) {
    check();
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
    async request(route, params) {
      const url = new URL(route, endpoint);
      const headers: Record<string, string> = { "Access-Token": accessToken };
      let body;
      if (params instanceof URLSearchParams) url.search = params.toString();
      else if (params instanceof FormData) body = params;
      else {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(params);
      }
      const response = await fetchResponse(url, {
        method: body ? "POST" : "GET",
        headers,
        body,
      });
      const bytes = await readBoundedBytes(
        response,
        65536,
        () => new Error("Oversized TikTok response"),
      );
      return envelope.parse(JSON.parse(UTF8_FATAL_DECODER.decode(bytes))).data;
    },
    download: (url) =>
      fetchResponse(url, { method: "GET", headers: { "x-user": accessToken } }),
  };
  try {
    check();
    return await Promise.race([run(api), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
