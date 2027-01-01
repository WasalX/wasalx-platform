import { z } from "zod";
import { settings, socialProvider } from "../meta-social/index.js";

const channel = socialProvider(
  "messenger",
  settings.extend({ authMode: z.literal("PAGE_OAUTH") }),
);
export const MESSENGER_CHANNEL_CAPABILITIES = channel.capabilities;
export const validateMessengerConfig = channel.validate;
export const createMessengerAdapter = channel.create;
export type MessengerConfig = Parameters<typeof channel.create>[0];
