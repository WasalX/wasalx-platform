import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import {
  WEB_CHAT_PROOF_MAX_SECONDS,
  webChatDigest,
  webChatEpochSeconds as seconds,
  webChatIdentifier as identifier,
  webChatSession as sessionSchema,
  webChatSessionPolicy as configurationSchema,
  type WebChatSessionStore,
} from "../../../core/src/web-chat-session.js";
import type { ConnectorConnectionContext } from "../slack/index.js";

export type { WebChatSession } from "../../../core/src/web-chat-session.js";
export { configurationSchema, identifier };
export const { visitorAddress } = sessionSchema.shape;
const scopeSchema = sessionSchema.pick({ tenantId: true, connectionId: true });

export function visitorKeyReference(context: ConnectorConnectionContext) {
  const { tenantId, connectionId } = scopeSchema.parse(context);
  return `secret://${tenantId}/connections/${connectionId}/web-chat/visitor-hmac`;
}

const proofSchema = z.strictObject({
  visitorId: identifier,
  issuedAt: seconds,
  expiresAt: seconds,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,128}$/u),
  signature: webChatDigest,
});
const requestSchema = z.strictObject({ proof: proofSchema.optional() });

export type WebChatSessionConfig = ConnectorConnectionContext & {
  configuration: z.input<typeof configurationSchema>;
  now?: () => number; // Unix milliseconds
  signingKeyFor(
    scope: ConnectorConnectionContext,
    reference: string,
  ): Promise<Uint8Array | null>;
} & WebChatSessionStore;

function sha256(input: string) {
  return createHash("sha256").update(input).digest("hex");
}

export function scopedId(
  scope: ConnectorConnectionContext,
  purpose: string,
  ...parts: string[]
) {
  return sha256(
    JSON.stringify([
      "web-chat:v1",
      scope.tenantId,
      scope.connectionId,
      purpose,
      ...parts,
    ]),
  );
}

function denied(): never {
  throw new Error("Web chat session denied");
}

export function createSessions(config: WebChatSessionConfig) {
  const {
    tenantId,
    connectionId,
    signingKeyFor,
    createSession,
    findSession,
    now = Date.now,
  } = config;
  const scope = Object.freeze(scopeSchema.parse({ tenantId, connectionId }));
  const {
    allowedOrigins,
    allowAnonymous,
    sessionTtlSeconds: ttl,
  } = configurationSchema.parse(config.configuration);
  const origins = new Set(allowedOrigins);
  const epoch = () => seconds.parse(Math.floor(now() / 1000));

  function allowedOrigin(headers: Headers) {
    const origin = headers.get("origin");
    return origin && origins.has(origin) ? origin : null;
  }

  async function openSession(body: unknown, headers: Headers) {
    const origin = allowedOrigin(headers);
    const request = requestSchema.safeParse(body);
    if (!origin || !request.success) denied();
    const { proof } = request.data;
    let address: string;
    let claim;
    if (proof) {
      const { visitorId, issuedAt, expiresAt, nonce, signature } = proof;
      const current = epoch();
      if (
        issuedAt > current ||
        expiresAt <= current ||
        expiresAt - issuedAt > WEB_CHAT_PROOF_MAX_SECONDS
      )
        denied();
      const key = await signingKeyFor(scope, visitorKeyReference(scope));
      if (!(key instanceof Uint8Array) || key.length < 32) denied();
      // UTF-8, compact JSON array, integer Unix seconds, lower-case hex MAC.
      const signed = JSON.stringify([
        "web-chat:visitor:v1",
        tenantId,
        connectionId,
        origin,
        visitorId,
        issuedAt,
        expiresAt,
        nonce,
      ]);
      const expected = createHmac("sha256", key).update(signed).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) denied();
      address = "verified:" + scopedId(scope, "visitor", visitorId);
      claim = { nonceHash: scopedId(scope, "nonce", nonce), expiresAt };
    } else {
      if (!allowAnonymous) denied();
      address = "anonymous:" + randomBytes(32).toString("hex");
    }
    const token = randomBytes(32).toString("hex");
    const issuedAt = epoch();
    if (claim && issuedAt >= claim.expiresAt) denied();
    const expiresAt = issuedAt + ttl;
    if (
      (await createSession(
        {
          ...scope,
          tokenHash: sha256(token),
          origin,
          visitorAddress: address,
          issuedAt,
          expiresAt,
        },
        claim,
      )) !== true
    )
      denied();
    return { token, expiresAt };
  }

  async function authenticateSession(headers: Headers) {
    const origin = allowedOrigin(headers);
    const token = /^Bearer ([0-9a-f]{64})$/iu.exec(
      headers.get("authorization") ?? "",
    )?.[1];
    if (!origin || !token) return null;
    const tokenHash = sha256(token);
    const row = sessionSchema.safeParse(
      await findSession({ ...scope, origin, tokenHash }),
    );
    if (!row.success) return null;
    const session = row.data;
    const current = epoch();
    if (
      session.tenantId !== tenantId ||
      session.connectionId !== connectionId ||
      session.origin !== origin ||
      session.tokenHash !== tokenHash ||
      session.issuedAt > current ||
      session.expiresAt <= current ||
      session.expiresAt - session.issuedAt > ttl ||
      (!allowAnonymous && session.visitorAddress.startsWith("anonymous:"))
    )
      return null;
    return {
      ...scope,
      origin,
      visitorAddress: session.visitorAddress,
      conversationId: scopedId(scope, "conversation", session.visitorAddress),
      expiresAt: session.expiresAt,
    };
  }
  return { scope, openSession, authenticateSession, now };
}
