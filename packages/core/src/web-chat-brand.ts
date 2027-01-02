import { z } from "zod";

const label = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u);

/** Only tenant-approved public text may be sent to the framed widget. */
export const webChatPublicBrand = z.strictObject({
  name: label.max(128),
  welcome: label.max(512).optional(),
});

export type WebChatPublicBrand = z.infer<typeof webChatPublicBrand>;
