import { once } from "node:events";
import type { ServerResponse } from "node:http";
import timers from "node:timers/promises";

export type ReplyPage = {
  expiresAt: number; // Unix milliseconds, including the earliest retention deadline
  replies: { id: string; text: string }[];
  more: boolean;
};

export type ReadReplies = (after?: string) => Promise<ReplyPage | null>;

const pollMs = 2_000;
const idleMs = 30_000;

// A page is one write. Never queue another page or hold a database client
// across a slow drain. On reconnect only the browser knows its last full frame.
function frames({ replies }: ReplyPage) {
  if (!replies.length) return ": heartbeat\n\n";
  return replies
    .map(({ id, text }) => {
      if (
        !/^[A-Za-z0-9_-]{1,128}$/u.test(id) ||
        text.length > 65_536 ||
        !text.trim() ||
        /[\p{Cc}\p{Cs}]/u.test(text.replace(/[\t\r\n]/gu, ""))
      )
        throw new Error("Invalid web chat reply");
      return `id: ${id}\ndata: ${JSON.stringify({ type: "reply", id, text })}\n\n`;
    })
    .join("");
}

export async function streamWebChatEvents(
  response: ServerResponse,
  first: ReplyPage,
  read: ReadReplies,
  after?: string,
) {
  const stop = new AbortController();
  const { signal } = stop;
  const abort = () => stop.abort();
  response.once("close", abort);
  response.once("error", abort);
  let timer: NodeJS.Timeout | undefined;
  let page: ReplyPage | null = first;
  try {
    while (page && !signal.aborted && !response.destroyed) {
      const data = frames(page);
      const remaining = page.expiresAt - Date.now();
      if (!(remaining > 0)) break;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          abort();
          response.destroy();
        },
        Math.min(remaining, idleMs),
      );
      if (!response.write(data)) await once(response, "drain", { signal });
      after = page.replies.at(-1)?.id ?? after;
      if (!page.more) await timers.setTimeout(pollMs, undefined, { signal });
      if (signal.aborted) break;
      page = await read(after);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    response.off("close", abort);
    response.off("error", abort);
    if (!response.destroyed) response.end();
  }
}
