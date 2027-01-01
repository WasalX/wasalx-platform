import { createHash } from "node:crypto";
import { z } from "zod";
import { ProviderError } from "../types.js";

export {
  socialDaySeconds as DAY,
  socialWeekSeconds as WEEK,
} from "../../../core/src/messaging-providers.js";
export const account = z.string().regex(/^\d{1,64}$/u);
export const mid = z.string().min(1).max(512).regex(/^\S+$/u);
export const hash = (...values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
export const mediaUrl = z.url({ protocol: /^https$/u }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password;
});
export class SocialError extends ProviderError {}
export function fail(reason: string, known = true): never {
  throw new SocialError(
    "Meta social request failed",
    false,
    "META_" + reason,
    undefined,
    known,
  );
}
