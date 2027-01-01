import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const epoch = z.int().positive();
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const origin = z
  .string()
  .max(2048)
  .refine(
    (value) =>
      /^https:\/\/[a-z0-9.[\]:-]+$/u.test(value) &&
      URL.canParse(value) &&
      new URL(value).origin === value,
  );

export const webChatSessionPolicy = z.strictObject({
  allowedOrigins: z.array(origin).min(1).max(256),
  allowAnonymous: z.boolean(),
  sessionTtlSeconds: z.int().min(1).max(86400).default(1800),
});

export const webChatSessionKey = z.strictObject({
  tenantId: identifier,
  connectionId: identifier,
  origin,
  tokenHash: digest,
});

export const webChatSession = webChatSessionKey.extend({
  visitorAddress: z.string().regex(/^(anonymous|verified):[a-f0-9]{64}$/u),
  issuedAt: epoch,
  expiresAt: epoch,
});

export const webChatNonceClaim = z.strictObject({
  nonceHash: digest,
  expiresAt: epoch,
});

export type WebChatSession = z.infer<typeof webChatSession>;
export type WebChatSessionKey = z.infer<typeof webChatSessionKey>;

export interface WebChatSessionStore {
  /** Commit the proof claim and session together. Never revoke the claim with the bearer. */
  createSession(
    session: WebChatSession,
    claim?: z.infer<typeof webChatNonceClaim>,
  ): Promise<boolean>;
  findSession(key: WebChatSessionKey): Promise<WebChatSession | null>;
}
