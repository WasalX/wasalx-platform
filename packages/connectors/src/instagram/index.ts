import { z } from "zod";
import { settings, socialProvider } from "../meta-social/index.js";
import { account } from "../meta-social/protocol.js";
const channel = socialProvider(
  "instagram",
  z.union([
    settings.extend({ authMode: z.literal("INSTAGRAM_LOGIN") }),
    settings.extend({ authMode: z.literal("PAGE_OAUTH"), pageId: account }),
  ]),
);
export const INSTAGRAM_CHANNEL_CAPABILITIES = channel.capabilities;
export const validateInstagramConfig = channel.validate;
export const createInstagramAdapter = channel.create;
export type InstagramConfig = Parameters<typeof channel.create>[0];
