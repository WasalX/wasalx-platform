import { socialAdapter, type MetaSocialConfig } from "../meta-social/index.js";

export type InstagramConfig = MetaSocialConfig &
  (
    { authMode: "INSTAGRAM_LOGIN" } | { authMode: "PAGE_OAUTH"; pageId: string }
  );

export function createInstagramAdapter(config: InstagramConfig) {
  return socialAdapter({ ...config, provider: "instagram" });
}
