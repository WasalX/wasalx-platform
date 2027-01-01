import { regexes } from "zod/v4/core";
import { readBoundedJson } from "../../lib/bounded-json.ts";
import { MEDIA_LIMITS } from "../../packages/core/src/media.ts";
import type { ChatSession, ChatTransport } from "./chat.ts";
import { streamReplies } from "./http-events.ts";
import {
  check,
  identifier,
  messageText,
  requestOptions,
} from "./http-protocol.ts";

export type VisitorProof = {
  visitorId: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  signature: string;
};

type Options = {
  apiOrigin: string;
  widgetId: string;
  /** Obtain a new single-use proof from the trusted website on every attempt. */
  proof?: (signal: AbortSignal) => Promise<VisitorProof>;
  /** Enable only when scoped, scanned uploads are available for this widget. */
  attachments?: boolean;
};

const sessionRequestId = regexes.uuid();

function hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function visitorProof({
  visitorId,
  issuedAt,
  expiresAt,
  nonce,
  signature,
}: VisitorProof) {
  const now = Math.floor(Date.now() / 1000);
  check(
    identifier(visitorId) &&
      Number.isSafeInteger(issuedAt) &&
      issuedAt > 0 &&
      Number.isSafeInteger(expiresAt) &&
      issuedAt <= now &&
      now < expiresAt &&
      expiresAt - issuedAt <= 300 &&
      identifier(nonce) &&
      nonce.length >= 22 &&
      hex(signature),
  );
  return { visitorId, issuedAt, expiresAt, nonce, signature };
}

// Also bound website callbacks that ignore abort. Never expose proof errors,
// server responses or browser diagnostics to the relay.
async function bounded<T>(
  parent: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), 30_000);
  try {
    signal.throwIfAborted();
    const cancelled = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error()), {
        once: true,
      }),
    );
    const value = await Promise.race([cancelled, run(signal)]);
    signal.throwIfAborted();
    return value;
  } catch {
    throw new Error("Web chat request failed");
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

async function post(
  url: string,
  signal: AbortSignal,
  body: string | File,
  headers: Record<string, string> = {},
  onDenied?: () => void,
) {
  signal.throwIfAborted();
  const response = await fetch(url, {
    ...requestOptions,
    method: "POST",
    signal,
    body,
    headers: {
      Accept: "application/json",
      "Content-Type": typeof body === "string" ? "application/json" : body.type,
      ...headers,
    },
  });
  if (
    response.status !== 200 &&
    response.status !== 201 &&
    !(response.status === 202 && url.endsWith("/messages"))
  ) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) onDenied?.();
    throw new Error("Chat request rejected");
  }
  return readBoundedJson<Record<string, unknown>>(response, 4096);
}

function session(
  base: string,
  token: string,
  expiresAt: number,
  lifetime: AbortSignal,
  attachments: boolean,
): ChatSession {
  const end = new AbortController();
  const active = AbortSignal.any([lifetime, end.signal]);
  const stop = () => end.abort();
  const timer = setTimeout(stop, expiresAt - Date.now());
  active.addEventListener(
    "abort",
    () => {
      token = "";
      clearTimeout(timer);
    },
    { once: true },
  );

  function authorize() {
    // Background tabs may resume before the expiry timer runs.
    if (Date.now() >= expiresAt) stop();
    active.throwIfAborted();
    return "Bearer " + token;
  }

  function write(
    path: string,
    signal: AbortSignal,
    body: string | File,
    headers?: Record<string, string>,
  ) {
    return bounded(AbortSignal.any([active, signal]), async (attempt) => {
      const result = await post(
        base + path,
        attempt,
        body,
        { ...headers, Authorization: authorize() },
        stop,
      );
      authorize();
      return result;
    });
  }

  let subscribed = false;
  return {
    subscribe(receive, signal) {
      check(!subscribed);
      if (signal.aborted || lifetime.aborted) return;
      subscribed = true;
      receive({ type: "connection", connected: false });
      if (active.aborted) return;
      const subscription = AbortSignal.any([signal, active]);

      void streamReplies(
        base + "/events",
        authorize,
        (event) => {
          if (!signal.aborted && !lifetime.aborted) receive(event);
        },
        subscription,
      ).then(stop, stop);
    },
    async send({ requestId, text, attachmentId }, signal) {
      check(
        identifier(requestId) &&
          (text === "" || messageText(text)) &&
          (attachmentId === undefined
            ? text !== ""
            : attachments && identifier(attachmentId)),
      );
      const ack = await write(
        "/messages",
        signal,
        JSON.stringify({
          messageId: requestId,
          text: text || undefined,
          mediaIds: attachmentId === undefined ? undefined : [attachmentId],
        }),
      );
      check(ack?.accepted === true && ack.messageId === requestId);
    },
    upload: attachments
      ? async (file, requestId, signal) => {
          check(
            identifier(requestId) &&
              file instanceof File &&
              file.size > 0 &&
              Object.hasOwn(MEDIA_LIMITS, file.type) &&
              file.size <= MEDIA_LIMITS[file.type],
          );
          const ack = await write("/attachments", signal, file, {
            "Idempotency-Key": requestId,
          });
          check(identifier(ack?.id));
          return ack.id;
        }
      : undefined,
  };
}

/** Create once per widget and visitor on the embedding website. */
export function createHttpChatTransport({
  apiOrigin,
  widgetId,
  proof,
  attachments = false,
}: Options): ChatTransport {
  check(
    typeof apiOrigin === "string" &&
      apiOrigin.length <= 2048 &&
      /^https:\/\/[a-z0-9.[\]:-]+$/u.test(apiOrigin) &&
      URL.canParse(apiOrigin) &&
      new URL(apiOrigin).origin === apiOrigin &&
      identifier(widgetId) &&
      (proof === undefined || typeof proof === "function") &&
      typeof attachments === "boolean",
  );
  const base = apiOrigin + "/v1/web-chat/widgets/" + widgetId;
  return {
    scope: crypto.randomUUID(),
    async start({ name, email, requestId }, signal) {
      check(
        typeof requestId === "string" &&
          sessionRequestId.test(requestId) &&
          typeof name === "string" &&
          name.length <= 128 &&
          name.trim() &&
          !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name) &&
          (email === undefined ||
            (typeof email === "string" &&
              email.length <= 254 &&
              regexes.html5Email.test(email))),
      );
      const { token, expiresAt } = await bounded(signal, async (attempt) => {
        const signed = proof && visitorProof(await proof(attempt));
        const result = await post(
          base + "/sessions",
          attempt,
          JSON.stringify({
            requestId,
            visitor: { name, email },
            proof: signed,
          }),
        );
        check(
          hex(result?.token) &&
            typeof result.expiresAt === "number" &&
            Number.isSafeInteger(result.expiresAt),
        );
        return { token: result.token, expiresAt: result.expiresAt * 1000 };
      });
      const ttl = expiresAt - Date.now();
      check(!signal.aborted && ttl > 0 && ttl <= 86_400_000);
      return session(base, token, expiresAt, signal, attachments);
    },
  };
}
