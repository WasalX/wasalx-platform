import type { ChatEvent, Reply } from "./chat.ts";
import {
  check,
  identifier,
  messageText,
  requestOptions,
} from "./http-protocol.ts";

// Bound even an unterminated event. Each UTF-16 unit can take six JSON characters.
const maxFrame = 6 * 65_536 + 1024;
const idleMs = 45_000;

function parser(deliver: (cursor: string, reply: Reply) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let partial = "";
  let skipLF = false;
  let size = 0;
  let cursor = "";
  let data = "";

  function line(value: string) {
    if (!value) {
      if (cursor || data) {
        const reply = JSON.parse(data);
        check(
          identifier(cursor) &&
            reply?.type === "reply" &&
            identifier(reply.id) &&
            messageText(reply.text),
        );
        deliver(cursor, { type: "reply", id: reply.id, text: reply.text });
      }
      cursor = data = "";
      size = 0;
      return;
    }
    if (value.startsWith(":")) return;
    const separator = value.indexOf(":");
    check(separator > 0);
    const field = value.slice(0, separator);
    const content = value.slice(separator + 1).replace(/^ /u, "");
    if (field === "id") {
      check(!cursor && identifier(content));
      cursor = content;
    } else if (field === "data") {
      data += content + "\n";
    } else {
      check(
        field === "event" && (content === "message" || content === "reply"),
      );
    }
  }

  return (chunk: Uint8Array) => {
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (const match of text.matchAll(/[\r\n]/gu)) {
      const end = match.index;
      if (!(skipLF && end === start && match[0] === "\n")) {
        size += end - start + 1;
        check(size <= maxFrame);
        line(partial + text.slice(start, end));
        partial = "";
      }
      skipLF = match[0] === "\r";
      start = end + 1;
    }
    if (start < text.length) {
      skipLF = false;
      size += text.length - start;
      check(size <= maxFrame);
      partial += text.slice(start);
    }
  };
}

function backoff(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function streamReplies(
  url: string,
  authorize: () => string,
  receive: (event: ChatEvent) => void,
  signal: AbortSignal,
) {
  let cursor = "";
  const recent = new Set<string>();
  let connected = false;
  function connection(value: boolean) {
    if (value === connected) return;
    connected = value;
    receive({ type: "connection", connected });
  }

  // Reconnect reads only. Never re-issue any writes or renew a bearer here.
  for (const delay of [0, 500, 1000, 2000]) {
    if (signal.aborted) return;
    if (delay) await backoff(delay, signal);
    if (signal.aborted) return;
    const idle = new AbortController();
    const attempt = AbortSignal.any([signal, idle.signal]);
    const expire = () => idle.abort();
    let timer = setTimeout(expire, idleMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    function cancel() {
      void reader?.cancel().catch(() => undefined);
    }
    try {
      const response = await fetch(url, {
        ...requestOptions,
        signal: attempt,
        headers: {
          Accept: "text/event-stream",
          Authorization: authorize(),
          ...(cursor && { "Last-Event-ID": cursor }),
        },
      });
      const mime = response.headers
        .get("content-type")
        ?.split(";", 1)[0]
        .trim()
        .toLowerCase();
      if (
        attempt.aborted ||
        response.status !== 200 ||
        !response.body ||
        mime !== "text/event-stream"
      ) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status >= 500 || [408, 429].includes(response.status))
          continue;
        return;
      }
      reader = response.body.getReader();
      attempt.addEventListener("abort", cancel, { once: true });
      const parse = parser((id, reply) => {
        attempt.throwIfAborted();
        authorize();
        if (!recent.has(reply.id)) {
          receive(reply);
          recent.add(reply.id);
          if (recent.size > 128) recent.delete(recent.values().next().value!);
        }
        cursor = id;
      });
      authorize();
      connection(true);
      while (!attempt.aborted) {
        const { value, done } = await reader.read();
        if (attempt.aborted || done) break;
        clearTimeout(timer);
        timer = setTimeout(expire, idleMs);
        try {
          parse(value);
        } catch {
          // A malformed frame is terminal. Never acknowledge or skip past it.
          return;
        }
      }
    } catch {
      // Network failure or idle deadline. Resume at the last complete event.
    } finally {
      clearTimeout(timer);
      attempt.removeEventListener("abort", cancel);
      cancel();
      reader?.releaseLock();
      connection(false);
    }
  }
}
