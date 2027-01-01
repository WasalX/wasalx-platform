// A trusted frame adapter owns authentication, validation, timeouts and stream
// replay. Deduplicate each operation by (session, operation, requestId).
export type Visitor = { name: string; email?: string };
export type Reply = { type: "reply"; id: string; text: string };
export type ChatEvent = Reply | { type: "connection"; connected: boolean };
export type ChatSession = {
  // Emit the current connection state on subscription. Stop on abort.
  subscribe(receive: (event: ChatEvent) => void, signal: AbortSignal): void;
  upload?(file: File, requestId: string, signal: AbortSignal): Promise<string>;
  // Resolve only after acceptance. Never echo the visitor's own sends as replies.
  send(
    message: { requestId: string; text: string; attachmentId?: string },
    signal: AbortSignal,
  ): Promise<void>;
};

export type ChatTransport = {
  /** Change the scope on any tenant or visitor change to discard local state. */
  scope: string;
  start(
    visitor: Visitor & { requestId: string },
    signal: AbortSignal,
  ): Promise<ChatSession>;
};

type Outgoing = {
  type: "outgoing";
  id: string;
  text: string;
  fileName?: string;
  status: "uploading" | "sending" | "sent" | "uploadFailed" | "unconfirmed";
};
type Message = Reply | Outgoing;
type Snapshot = {
  phase: "form" | "starting" | "startFailed" | "chat";
  connection: "connecting" | "connected" | "disconnected";
  attachments: boolean;
  messages: Message[];
};

export function createChat(transport: ChatTransport) {
  let state: Snapshot = {
    phase: "form",
    connection: "connecting",
    attachments: false,
    messages: [],
  };
  let notify: (() => void) | undefined;
  function update(change: Partial<Snapshot>) {
    state = { ...state, ...change };
    notify?.();
  }

  let opening: (Visitor & { requestId: string }) | undefined;
  let session: ChatSession | undefined;
  let controller: AbortController | undefined;
  const replies = new Set<string>();
  const retries = new Map<string, () => Promise<void>>();

  async function start({ name, email }: Visitor) {
    name = name.trim();
    email = email?.trim() || undefined;
    if (!name || state.phase === "starting" || session) return;
    if (opening?.name !== name || opening.email !== email) {
      opening = { name, email, requestId: crypto.randomUUID() };
    }
    update({ phase: "starting" });
    controller = new AbortController();
    const { signal } = controller;
    try {
      const chat = await transport.start(opening, signal);
      if (signal.aborted) return;
      chat.subscribe((event) => {
        if (signal.aborted) return;
        if (event.type === "connection") {
          update({
            connection: event.connected ? "connected" : "disconnected",
          });
        } else if (!replies.has(event.id)) {
          replies.add(event.id);
          update({ messages: [...state.messages, event] });
        }
      }, signal);
      session = chat;
      opening = undefined;
      update({ phase: "chat", attachments: Boolean(chat.upload) });
    } catch {
      if (signal.aborted) return;
      controller?.abort();
      replies.clear();
      update({ phase: "startFailed", messages: [], connection: "connecting" });
    }
  }

  function send(text: string, file?: File) {
    text = text.trim();
    const chat = session;
    const signal = controller?.signal;
    if (
      !chat ||
      !signal ||
      signal.aborted ||
      state.connection !== "connected" ||
      (file ? !chat.upload : !text)
    )
      return false;

    const id = crypto.randomUUID();
    const row: Outgoing = {
      type: "outgoing",
      id,
      text,
      fileName: file?.name,
      status: file ? "uploading" : "sending",
    };
    update({ messages: [...state.messages, row] });
    let attachmentId: string | undefined;
    function status(value: Outgoing["status"]) {
      update({
        messages: state.messages.map((message) =>
          message.type === "outgoing" && message.id === id
            ? { ...row, status: value }
            : message,
        ),
      });
    }

    // Keep the original payload and successful upload across an ambiguous send.
    // Only failed rows hold a retry, removed synchronously before the next attempt.
    const attempt = async () => {
      retries.delete(id);
      try {
        if (file && !attachmentId) {
          const uploaded = await chat.upload!(file, id, signal);
          if (signal.aborted) return;
          if (!uploaded?.trim())
            throw new Error("Missing attachment reference");
          attachmentId = uploaded;
          status("sending");
        }
        await chat.send({ requestId: id, text, attachmentId }, signal);
        if (!signal.aborted) status("sent");
      } catch {
        if (signal.aborted) return;
        retries.set(id, () => {
          status(file && !attachmentId ? "uploading" : "sending");
          return attempt();
        });
        status(file && !attachmentId ? "uploadFailed" : "unconfirmed");
      }
    };
    void attempt();
    return true;
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
    start,
    send,
    retry(id: string) {
      if (state.connection === "connected") return retries.get(id)?.();
    },
    close() {
      controller?.abort();
      retries.clear();
    },
  };
}
