import { socialAdapter, type MetaSocialConfig } from "../meta-social/index.js";

export type MessengerConfig = MetaSocialConfig & { authMode: "PAGE_OAUTH" };

export function createMessengerAdapter(config: MessengerConfig) {
  return socialAdapter({ ...config, provider: "messenger" });
}
