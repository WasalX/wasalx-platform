// Separate opt-in process. Never register these routes on the portal or API.
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { recordStructuredLog } from "@wasalx/observability";
import { DatabaseService } from "../dist/database.service.js";
import {
  RateLimitedException,
  RateLimitService,
  clientNetwork,
  trustedProxies,
} from "../dist/rate-limit.js";
import { resolveWebChatBinding } from "../dist/web-chat-binding.js";
import { createWidgetHost } from "./host.ts";

const port = Number(process.env.WEB_CHAT_WIDGET_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("WEB_CHAT_WIDGET_PORT is required");

const database = new DatabaseService();
const limits = new RateLimitService();
const server = await createWidgetHost({
  directory: fileURLToPath(new URL("../../../dist/web-chat/", import.meta.url)),
  widgetOrigin: process.env.WEB_CHAT_WIDGET_ORIGIN,
  portalOrigin: process.env.PORTAL_PUBLIC_ORIGIN,
  trustProxy: trustedProxies(),
  async resolve(widgetId, origin, address) {
    await limits.spend(
      `web-chat:frame:${clientNetwork(address)}`,
      limits.webChatPerMinute,
      60,
      "strict",
    );
    const binding = await resolveWebChatBinding(database, widgetId, origin);
    if (!binding) return null;
    const { allowedOrigins, publicBrand } = binding.configuration;
    return { allowedOrigins, publicBrand };
  },
  onFailure(requestId, error) {
    if (error instanceof RateLimitedException) return 429;
    recordStructuredLog("error", "web_chat.frame_unavailable", {
      request_id: requestId,
    });
    return 503;
  },
});
server.addHook("onClose", async () => {
  limits.onModuleDestroy();
  await database.onModuleDestroy();
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.once(signal, () => server.close());
limits.onModuleInit();
await server.listen({ host: "127.0.0.1", port });
