import { createHash } from "node:crypto";
import {
  WEB_CHAT_PROOF_MAX_SECONDS,
  webChatNonceClaim,
  webChatSession,
  webChatSessionKey,
  webChatSessionPolicy,
  webChatSessionRequestId,
  type WebChatSession,
  type WebChatSessionKey,
  type WebChatSessionStore,
} from "@wasalx/core/web-chat-session";
import type { PoolClient } from "pg";
import { appendAuditEvent } from "./audit.js";
import type { DatabaseService } from "./database.service.js";

type Binding = {
  tenantId: string;
  connectionId: string;
  revisionId: string;
  requestId: string;
  traceId: string;
};

const denied = new Error("Web chat session denied");

export function createWebChatSessionStore(
  db: Pick<DatabaseService, "withTenant">,
  { tenantId, connectionId, revisionId, requestId, traceId }: Binding,
): WebChatSessionStore & {
  revokeSession(key: WebChatSessionKey): Promise<boolean>;
} {
  const binding = [tenantId, connectionId, revisionId];

  function matches(key: WebChatSessionKey) {
    return key.tenantId === tenantId && key.connectionId === connectionId;
  }

  function parameters(key: WebChatSessionKey) {
    return [
      ...binding,
      createHash("sha256").update(key.origin).digest("hex"),
      key.tokenHash,
    ];
  }

  async function transaction<T>(
    failure: T,
    operation: (client: PoolClient) => Promise<T>,
  ) {
    try {
      return await db.withTenant(tenantId, operation);
    } catch (error) {
      // A duplicate, rejected or expired session must roll back any new claim.
      if (error === denied) return failure;
      // PostgreSQL errors may contain offending row values.
      throw new Error("Web chat session store unavailable");
    }
  }

  async function active(client: PoolClient, origin: string) {
    const result = await client.query<{
      version: string;
      configuration: unknown;
    }>(
      `SELECT c.version,r.configuration
         FROM messaging_connections c
         JOIN messaging_connection_revisions r
           ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
         JOIN messaging_channel_types t
           ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
         JOIN messaging_provider_adapters a
           ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id AND a.channel_type_id=t.id
        WHERE c.tenant_id=$1 AND c.id=$2 AND r.id=$3
          AND c.state='WORKING' AND r.state='ACTIVE'
          AND t.channel_key='WEB_CHAT' AND t.state='ACTIVE'
          AND a.provider_key='web-chat' AND a.state='ACTIVE'
          AND app.lock_current_active_tenant_for_event_admission()
        FOR SHARE OF c,r,t,a`,
      binding,
    );
    const row = result.rows[0];
    const policy = webChatSessionPolicy.safeParse(row?.configuration);
    if (!row || !policy.success || !policy.data.allowedOrigins.includes(origin))
      throw denied;
    return { version: row.version, ...policy.data };
  }

  function audit(client: PoolClient, action: string, id: string) {
    return appendAuditEvent(client, {
      tenantId,
      actorType: "SYSTEM",
      actorId: "web-chat",
      action,
      targetType: "web_chat_session",
      targetId: id,
      requestId,
      metadata: { traceId },
    });
  }

  return {
    async createSession(input, proof) {
      const request = webChatSessionRequestId.safeParse(requestId);
      if (!request.success) return false;
      const parsed = webChatSession.safeParse(input);
      const claim = webChatNonceClaim.optional().safeParse(proof);
      if (!parsed.success || !claim.success || !matches(parsed.data))
        return false;
      const session = parsed.data;
      const { issuedAt, expiresAt, visitorAddress } = session;
      const anonymous = visitorAddress.startsWith("anonymous:");
      if (anonymous === Boolean(claim.data) || expiresAt <= issuedAt)
        return false;
      if (
        claim.data &&
        (claim.data.expiresAt <= issuedAt ||
          claim.data.expiresAt > issuedAt + WEB_CHAT_PROOF_MAX_SECONDS)
      )
        return false;
      return transaction(false, async (client) => {
        const policy = await active(client, session.origin);
        if (
          (anonymous && !policy.allowAnonymous) ||
          expiresAt - issuedAt > policy.sessionTtlSeconds
        )
          throw denied;

        // The privacy worker takes the exclusive counterpart before erasing sessions.
        await client.query(
          "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))",
          [`privacy:${tenantId}`],
        );
        // A retry can have a different proof, visitor and bearer. Only the
        // transaction that claims the operation may issue a credential.
        const requestHash = createHash("sha256")
          .update(
            JSON.stringify([
              connectionId.replaceAll("-", "").toLowerCase(),
              session.origin,
              request.data,
            ]),
          )
          .digest("hex");
        const reserved = await client.query(
          `INSERT INTO web_chat_session_requests(tenant_id,revision_id,request_hash)
           VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [tenantId, revisionId, requestHash],
        );
        if (reserved.rowCount !== 1) throw denied;
        if (claim.data) {
          const inserted = await client.query(
            `INSERT INTO web_chat_nonce_claims(tenant_id,nonce_hash,expires_at)
             SELECT $1,$2,to_timestamp($3)
              WHERE to_timestamp($3)>clock_timestamp() AND to_timestamp($4)<=clock_timestamp()
             ON CONFLICT DO NOTHING`,
            [tenantId, claim.data.nonceHash, claim.data.expiresAt, issuedAt],
          );
          if (inserted.rowCount !== 1) throw denied;
        }
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO web_chat_sessions
             (tenant_id,connection_id,revision_id,origin_hash,token_hash,connection_version,
              visitor_address,issued_at,expires_at)
           SELECT $1,$2,$3,$4,$5,$6,$7,to_timestamp($8),to_timestamp($9)
            WHERE to_timestamp($8)<=clock_timestamp() AND to_timestamp($9)>clock_timestamp()
           ON CONFLICT DO NOTHING RETURNING id`,
          [
            ...parameters(session),
            policy.version,
            visitorAddress,
            issuedAt,
            expiresAt,
          ],
        );
        if (!rows[0]) throw denied;
        await audit(client, "web_chat.session_created", rows[0].id);
        // Unique index and audit locks can outlast the signed proof.
        const live = await client.query(
          "SELECT 1 WHERE clock_timestamp()<to_timestamp($1)",
          [Math.min(expiresAt, claim.data?.expiresAt ?? expiresAt)],
        );
        if (live.rowCount !== 1) throw denied;
        return true;
      });
    },

    async findSession(input) {
      const parsed = webChatSessionKey.safeParse(input);
      if (!parsed.success || !matches(parsed.data)) return null;
      const key = parsed.data;
      return transaction<WebChatSession | null>(null, async (client) => {
        const policy = await active(client, key.origin);
        const { rows } = await client.query<
          Pick<WebChatSession, "visitorAddress" | "issuedAt" | "expiresAt">
        >(
          `SELECT visitor_address AS "visitorAddress",extract(epoch FROM issued_at)::float8 AS "issuedAt",
                  extract(epoch FROM expires_at)::float8 AS "expiresAt"
             FROM web_chat_sessions
            WHERE tenant_id=$1 AND connection_id=$2 AND revision_id=$3 AND origin_hash=$4
              AND token_hash=$5 AND connection_version=$6 AND revoked_at IS NULL
              AND issued_at<=clock_timestamp() AND expires_at>clock_timestamp()
            FOR SHARE`,
          [...parameters(key), policy.version],
        );
        if (!rows[0]) return null;
        const session = webChatSession.safeParse({ ...key, ...rows[0] });
        if (
          !session.success ||
          session.data.expiresAt - session.data.issuedAt >
            policy.sessionTtlSeconds ||
          (!policy.allowAnonymous &&
            session.data.visitorAddress.startsWith("anonymous:"))
        )
          return null;
        return session.data;
      });
    },

    async revokeSession(input) {
      const parsed = webChatSessionKey.safeParse(input);
      if (!parsed.success || !matches(parsed.data)) return false;
      return transaction(false, async (client) => {
        const result = await client.query<{ id: string }>(
          `UPDATE web_chat_sessions SET revoked_at=clock_timestamp()
            WHERE tenant_id=$1 AND connection_id=$2 AND revision_id=$3
              AND origin_hash=$4 AND token_hash=$5 AND revoked_at IS NULL RETURNING id`,
          parameters(parsed.data),
        );
        if (!result.rows[0]) return false;
        await audit(client, "web_chat.session_revoked", result.rows[0].id);
        return true;
      });
    },
  };
}
