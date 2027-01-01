import { createHttpChatTransport } from "../http.ts";
import { mountWebChat } from "./launcher.ts";

type WebsiteOptions = Omit<Parameters<typeof mountWebChat>[0], "transport"> &
  Parameters<typeof createHttpChatTransport>[0];

/** First-party entry. One public ID selects both the frame and the API scope. */
export function mountWebsiteChat({
  target,
  locale,
  widgetOrigin,
  widgetId,
  apiOrigin,
  proof,
  attachments,
}: WebsiteOptions) {
  if (apiOrigin === location.origin || apiOrigin === widgetOrigin)
    throw new Error("A separate chat API origin is required");
  return mountWebChat({
    target,
    locale,
    widgetOrigin,
    widgetId,
    transport: createHttpChatTransport({
      apiOrigin,
      widgetId,
      proof,
      attachments,
    }),
  });
}
