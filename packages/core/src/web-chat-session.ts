import { z } from "zod";

export const WEB_CHAT_PROOF_MAX_SECONDS = 300;
export const webChatSessionRequestId = z.uuid().toLowerCase();
export const webChatDigest = z.string().regex(/^[a-f0-9]{64}$/u);
export const webChatEpochSeconds = z.int().positive();
export const webChatIdentifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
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
  tenantId: webChatIdentifier,
  connectionId: webChatIdentifier,
  origin,
  tokenHash: webChatDigest,
});

export const webChatSession = webChatSessionKey.extend({
  visitorAddress: z.string().regex(/^(anonymous|verified):[a-f0-9]{64}$/u),
  issuedAt: webChatEpochSeconds,
  expiresAt: webChatEpochSeconds,
});

export const webChatNonceClaim = z.strictObject({
  nonceHash: webChatDigest,
  expiresAt: webChatEpochSeconds,
});

export type WebChatSession = z.infer<typeof webChatSession>;
export type WebChatSessionKey = z.infer<typeof webChatSessionKey>;

export interface WebChatSessionStore {
  /** In one transaction, reject duplicate creation requests under the
   * bound revision and origin, reject expired or previously claimed nonces, retain
   * the claim through proof expiry and insert the session. Return true only
   * upon commit. Revoking a session must not release the nonce early. */
  createSession(
    session: WebChatSession,
    claim?: z.infer<typeof webChatNonceClaim>,
  ): Promise<boolean>;
  findSession(key: WebChatSessionKey): Promise<WebChatSession | null>;
}
