import type { ChatEvent, ChatSession, ChatTransport } from "../chat.ts";
import { identifier } from "./protocol.ts";

type Start = Parameters<ChatTransport["start"]>[0];
type Send = Parameters<ChatSession["send"]>[0];

type Command =
  | { type: "start"; visitor: Start }
  | { type: "send"; message: Send }
  | { type: "upload"; file: File; requestId: string };

function nonempty(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim());
}

// Reconstruct both directions from public fields only. In particular never
// forward a session object, provider metadata, errors or transport.scope.
function chatEvent(data: ChatEvent): ChatEvent {
  if (data?.type === "connection" && typeof data.connected === "boolean")
    return { type: data.type, connected: data.connected };
  if (data?.type === "reply" && identifier(data.id) && nonempty(data.text))
    return { type: data.type, id: data.id, text: data.text };
  throw new Error("Invalid chat event");
}

export function serveChat(
  port: MessagePort,
  transport: ChatTransport,
  signal: AbortSignal,
  close: () => void,
) {
  const scope = transport.scope;
  function active() {
    if (signal.aborted) return false;
    if (transport.scope === scope) return true;
    close();
    return false;
  }
  let opening = false;
  let session: ChatSession | undefined;
  signal.addEventListener("abort", () => port.close(), { once: true });
  port.onmessageerror = close;
  port.onmessage = ({ data }) => {
    if (!active()) return;
    if (data?.type === "close") return close();
    const id = data?.id;
    if (!Number.isSafeInteger(id)) return close();
    void run(data).then(
      (value) => {
        if (active()) port.postMessage({ id, ok: true, value });
      },
      () => {
        if (active()) port.postMessage({ id, ok: false });
      },
    );
  };

  async function run(command: Command) {
    if (command.type === "start" && !opening && !session) {
      const { name, email, requestId } = command.visitor;
      if (
        !identifier(requestId) ||
        !nonempty(name) ||
        (email !== undefined && !nonempty(email))
      )
        throw new Error("Invalid visitor");
      opening = true;
      const attempt = new AbortController();
      const lifetime = AbortSignal.any([signal, attempt.signal]);
      try {
        const chat = await transport.start(
          { name, email, requestId },
          lifetime,
        );
        if (!active()) return;
        chat.subscribe((event) => {
          if (lifetime.aborted || !active()) return;
          try {
            port.postMessage({ type: "event", event: chatEvent(event) });
          } catch {
            close();
          }
        }, lifetime);
        session = chat;
        return Boolean(chat.upload);
      } catch (error) {
        attempt.abort();
        throw error;
      } finally {
        opening = false;
      }
    }
    if (
      command.type === "upload" &&
      session?.upload &&
      command.file instanceof File &&
      identifier(command.requestId)
    ) {
      const id = await session.upload(command.file, command.requestId, signal);
      if (identifier(id)) return id;
    }
    if (command.type === "send" && session) {
      const { requestId, text, attachmentId } = command.message;
      if (
        identifier(requestId) &&
        typeof text === "string" &&
        (nonempty(text) || attachmentId !== undefined) &&
        (attachmentId === undefined || identifier(attachmentId))
      ) {
        await session.send({ requestId, text, attachmentId }, signal);
        return;
      }
    }
    throw new Error("Invalid chat request");
  }
}

export function frameTransport(
  port: MessagePort,
  close: () => void,
): ChatTransport {
  let sequence = 0;
  let receive: ((event: ChatEvent) => void) | undefined;
  const early: ChatEvent[] = [];
  const pending = new Map<number, (value: unknown, ok: boolean) => void>();
  port.onmessageerror = close;
  port.onmessage = ({ data }) => {
    if (data?.type === "event") {
      try {
        const event = chatEvent(data.event);
        if (receive) receive(event);
        else early.push(event);
      } catch {
        close();
      }
    } else {
      const finish = pending.get(data?.id);
      if (!finish || typeof data.ok !== "boolean") return close();
      finish(data.value, data.ok);
    }
  };

  function request(command: Command, signal: AbortSignal) {
    return new Promise<unknown>((resolve, reject) => {
      signal.throwIfAborted();
      const id = ++sequence;
      const abort = () => finish(undefined, false);
      function finish(value: unknown, ok: boolean) {
        pending.delete(id);
        signal.removeEventListener("abort", abort);
        if (ok) resolve(value);
        else reject(new Error("Chat request failed"));
      }
      signal.addEventListener("abort", abort, { once: true });
      pending.set(id, finish);
      try {
        port.postMessage({ ...command, id });
      } catch {
        abort();
      }
    });
  }

  return {
    scope: crypto.randomUUID(),
    async start(visitor, signal) {
      early.length = 0;
      const uploads = await request({ type: "start", visitor }, signal);
      if (typeof uploads !== "boolean")
        throw new Error("Invalid chat response");
      return {
        subscribe(listener) {
          receive = listener;
          for (const event of early) listener(event);
          early.length = 0;
        },
        async send(message, signal) {
          await request({ type: "send", message }, signal);
        },
        upload: uploads
          ? async (file, requestId, signal) => {
              const id = await request(
                { type: "upload", file, requestId },
                signal,
              );
              if (!identifier(id)) throw new Error("Invalid upload response");
              return id;
            }
          : undefined,
      };
    },
  };
}
