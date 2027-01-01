import { ConflictException } from "@nestjs/common";
import {
  ChannelRefresh as schema,
  messagingProviderDescriptor,
  ReserveMessagingConnection,
} from "@wasalx/core/messaging-providers";
import {
  messagingSecretOwner,
  type SecretOwner,
} from "@wasalx/core/secret-reference";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import { authorize, lockCatalog } from "./messaging-provisioning.js";
import { can, isTenantRole } from "./rbac.js";
import type { Principal } from "./types.js";

type Scope = Readonly<ReturnType<typeof schema.scope.parse>>;
type OAuth = ReturnType<typeof schema.oauth.parse>;
type XExpected = Pick<
  Extract<OAuth, { provider: "x" }>,
  "clientId" | "mode" | "accountId" | "scopes"
> &
  Pick<Scope, "tenantId" | "connectionId"> & { revision: string };
type Evidence = ReturnType<typeof schema.evidence.parse>;
type Pair = { accessToken: string; refreshToken: string };
type Replacement = {
  primaryId: string;
  refreshId: string;
  /** Adopt only this staged set and publish via the supplied transaction. No I/O. */
  publish(client: PoolClient, oauth: OAuth): Promise<string>;
};
export type ChannelOAuthRefreshOptions = {
  db: Pick<DatabaseService, "withTenant">;
  principal: Principal;
  requestId: string;
  scope: Scope;
  /** Current verified server projection. Never echo a request or a stored grant. */
  evidence(): Evidence | null;
  resolve(
    reference: string,
    owner: SecretOwner,
    options: { bypassCache: true },
  ): Promise<unknown>;
  clientSecret(scope: Scope): Promise<string>;
  stage(scope: Scope, pair: Pair): Promise<Replacement>;
};
export type {
  OAuth as ChannelOAuthGrant,
  Scope as ChannelRefreshScope,
  Evidence as ChannelRefreshEvidence,
  Replacement as ChannelRefreshReplacement,
};
type TikTok = Extract<OAuth, { provider: "tiktok" }>;
type TikTokGrant = Pair &
  Pick<
    TikTok,
    "expiresAtMs" | "refreshTokenExpiresAtMs" | "scope" | "hasAdvancedAccess"
  >;
type Row = {
  oauth: unknown;
  provider_connection_id: string;
  secret_reference: string;
  refresh_claim_sha256: string | null;
  refresh_claim_deadline: Date | null;
};

function check(value: unknown): asserts value {
  if (!value) throw new ConflictException("Channel OAuth refresh unavailable");
}

function protocol({ scope, oauth, registration }: Evidence) {
  const { tenantId, connectionId, actorId } = scope;
  const revisionId = oauth.primaryId;
  const target = { tenantId, connectionId };
  if (oauth.provider === "x") {
    const { clientId, mode, scopes, accountId } = oauth;
    const app = { clientId, mode, scopes, accountId };
    return { ...target, revision: revisionId, ...app };
  }
  check(registration.provider === "tiktok");
  const { appId, businessId } = oauth;
  return { ...registration, ...target, actorId, revisionId, appId, businessId };
}

function slot(scope: Scope, id: string) {
  return `secret://${scope.tenantId}/connections/${scope.connectionId}/${scope.provider}/${id}`;
}

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/** Server only. Bind once per connector invocation. Losing this instance never
 * releases the database fence or authorizes retrying a rotating grant. */
export function bindChannelOAuthRefresh(options: ChannelOAuthRefreshOptions) {
  const { db, requestId } = options;
  const actor = structuredClone(options.principal);
  const parsed = schema.scope.safeParse(options.scope);
  check(parsed.success);
  const scope = Object.freeze(parsed.data);
  const { tenantId, connectionId, provider, revisionId, version } = scope;
  check(
    actor.tenantId === tenantId &&
      actor.userId === scope.actorId &&
      isTenantRole(actor.role) &&
      can(actor.role, "connection:write"),
  );
  let pending: { claimId: string; oldHash: string } | undefined;

  async function current(
    client: PoolClient,
    claimId: string,
    claimed: boolean,
  ) {
    const descriptor = messagingProviderDescriptor({
      provider: ReserveMessagingConnection.shape.provider.parse(provider),
    });
    const membership = await authorize(client, actor, requestId);
    check(membership);
    const lock = await client.query(
      "SELECT 1 WHERE pg_try_advisory_xact_lock_shared(hashtextextended($1,0))",
      [`privacy:${tenantId}`],
    );
    check(lock.rowCount === 1);
    const catalog = await lockCatalog(client, tenantId, descriptor, false);
    const { channel_id, adapter_id } = catalog;
    const args = [tenantId, connectionId, channel_id, adapter_id];
    async function active(expectedVersion: number, id: string) {
      const {
        rows: [row],
      } = await client.query<Row>(
        `SELECT r.configuration->'oauth' AS oauth,c.secret_reference,c.provider_connection_id,
                r.refresh_claim_sha256,r.refresh_claim_deadline
           FROM messaging_connections c JOIN messaging_connection_revisions r
             ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
          WHERE c.tenant_id=$1 AND c.id=$2 AND c.channel_type_id=$3 AND c.provider_adapter_id=$4
            AND r.capability_snapshot=$5 AND c.version=$6 AND c.state='WORKING'
            AND c.legacy_connection_id IS NULL AND r.state='ACTIVE' AND isfinite(r.published_at) AND r.published_at<=clock_timestamp()
            AND r.id=$7
            AND NOT EXISTS (SELECT FROM messaging_connection_revisions prior
              WHERE prior.tenant_id=c.tenant_id AND prior.connection_id=c.id AND prior.id<>r.id
                AND prior.refresh_claim_sha256 IS NOT NULL
                AND prior.configuration->'oauth'->>'refreshId'=r.configuration->'oauth'->>'refreshId')
            AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=c.tenant_id
              AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE') AND (p.target_type,p.target_id) IN (
               ('MESSAGING_CONNECTION',c.id::text),('MESSAGING_CONNECTION_REVISION',r.id::text),
               ('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text)))
          FOR UPDATE OF c,r`,
        [...args, descriptor.capabilities, expectedVersion, id],
      );
      check(row);
      const oauth = schema.oauth.parse(row.oauth);
      check(
        oauth.provider === provider &&
          oauth.registrationDigest === scope.registrationDigest &&
          oauth.registrationVersion < version &&
          oauth.primaryId !== id &&
          oauth.refreshId !== id &&
          row.provider_connection_id ===
            (oauth.provider === "x" ? oauth.accountId : oauth.businessId) &&
          row.secret_reference === slot(scope, oauth.primaryId),
      );
      return { row, oauth };
    }
    const { row, oauth } = await active(version, revisionId);
    const evidence = schema.evidence.parse(options.evidence());
    check(
      equal(scope, evidence.scope) &&
        equal(oauth, evidence.oauth) &&
        evidence.registration.provider === provider,
    );
    const digest = hash(
      JSON.stringify([claimId, actor.role, membership, catalog, evidence]),
    );
    check(row.refresh_claim_sha256 === (claimed ? digest : null));
    const deadline = Math.min(
      evidence.expiresAtMs,
      oauth.provider === "tiktok" ? oauth.refreshTokenExpiresAtMs : Infinity,
      claimed ? row.refresh_claim_deadline!.getTime() : Infinity,
    );
    async function fresh(expires = deadline) {
      const valid = await client.query(
        `SELECT 1 WHERE clock_timestamp()>=to_timestamp($1::double precision/1000)
         AND clock_timestamp()<to_timestamp($2::double precision/1000)`,
        [evidence.validFromMs, Math.min(deadline, expires)],
      );
      check(valid.rowCount === 1);
    }
    await fresh();
    return { active, oauth, evidence, digest, deadline, fresh };
  }

  async function audit(client: PoolClient, action: string) {
    await appendAudit(client, actor, {
      action,
      targetType: "messaging_connection",
      targetId: connectionId,
      requestId,
      newValue: { provider, revisionId, version },
    });
  }

  async function claim(expected: unknown) {
    const claimId = randomBytes(32).toString("base64url");
    const reference = await db.withTenant(tenantId, async (client) => {
      const { oauth, evidence, digest, deadline } = await current(
        client,
        claimId,
        false,
      );
      check(oauth.refreshId && equal(protocol(evidence), expected));
      const spent = await client.query(
        `UPDATE messaging_connection_revisions SET refresh_claim_sha256=$4,
            refresh_claim_deadline=least(clock_timestamp()+interval '10 minutes',to_timestamp($5::double precision/1000))
          WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND refresh_claim_sha256 IS NULL`,
        [tenantId, connectionId, revisionId, digest, deadline],
      );
      check(spent.rowCount === 1);
      await audit(client, "messaging.oauth.refresh.claimed");
      return slot(scope, oauth.refreshId);
    });
    // The irreversible claim has committed before either secret leaves storage.
    const owner = messagingSecretOwner({
      ...scope,
      secretReference: reference,
    });
    const result = await options.resolve(reference, owner, {
      bypassCache: true,
    });
    const { value: refreshToken } = schema.sidecar.parse(result);
    const clientSecret =
      provider === "tiktok"
        ? schema.secret.parse(await options.clientSecret(scope))
        : undefined;
    await db.withTenant(tenantId, (client) => current(client, claimId, true));
    pending = { claimId, oldHash: hash(refreshToken) };
    return { claimId, refreshToken, clientSecret };
  }

  async function replace(
    claimId: string,
    input: unknown,
    raw: Pair,
    expiry: number,
    ttl?: number,
    grantedScope?: string,
  ) {
    check(pending && pending.claimId === claimId);
    const { oldHash } = pending;
    pending = undefined;
    const pair = {
      accessToken: schema.secret.parse(raw.accessToken),
      refreshToken: schema.secret.parse(raw.refreshToken),
    };
    check(
      pair.accessToken !== pair.refreshToken &&
        !Object.values(pair).some((value) => hash(value) === oldHash),
    );
    const expiresAtMs = schema.instant.parse(expiry);
    const source = await db.withTenant(tenantId, async (client) => {
      const { evidence, oauth, fresh } = await current(client, claimId, true);
      check(equal(protocol(evidence), input));
      if (oauth.provider === "x") {
        await fresh(expiresAtMs);
        return { ...oauth, expiresAtMs };
      }
      check(schema.tikTokScope.parse(grantedScope) === oauth.scope);
      const refreshTokenExpiresAtMs = schema.instant.parse(ttl);
      await fresh(Math.min(expiresAtMs, refreshTokenExpiresAtMs));
      return { ...oauth, expiresAtMs, refreshTokenExpiresAtMs };
    });
    const stage = await options.stage(scope, pair);
    const { primaryId, refreshId } = schema.slots.parse(stage);
    check(
      new Set([primaryId, refreshId, source.primaryId, source.refreshId])
        .size === 4,
    );
    const next = { ...source, primaryId, refreshId };
    await db.withTenant(tenantId, async (client) => {
      const { active, fresh, evidence } = await current(client, claimId, true);
      const id = await stage.publish(client, structuredClone(next));
      check(id && id !== revisionId);
      const successor = await active(version + 1, id);
      check(
        equal(next, successor.oauth) &&
          successor.row.refresh_claim_sha256 === null,
      );
      await audit(client, "messaging.oauth.refresh.accepted");
      await fresh(
        next.provider === "x"
          ? next.expiresAtMs
          : Math.min(next.expiresAtMs, next.refreshTokenExpiresAtMs),
      );
      check(equal(evidence, schema.evidence.parse(options.evidence())));
    });
    return true;
  }

  return {
    async claimRefresh(expected: XExpected) {
      try {
        check(provider === "x");
        const grant = {
          ...expected,
          scopes: schema.xScopes.parse(expected.scopes),
        };
        const { claimId, refreshToken } = await claim(grant);
        return { ...grant, claimId, refreshToken };
      } catch {
        return null;
      }
    },
    async credentials(
      binding: { appId: string; revisionId: string; businessId: string | null },
      purpose: string,
    ) {
      try {
        check(provider === "tiktok" && purpose === "refresh");
        const { appId, revisionId, businessId } = binding;
        const secrets = await claim({ ...binding });
        const app = { tenantId, connectionId, appId, revisionId, businessId };
        check(secrets.clientSecret);
        return { ...app, ...secrets, clientSecret: secrets.clientSecret };
      } catch {
        throw new ConflictException("Channel OAuth refresh unavailable");
      }
    },
    async commit(
      proof: unknown,
      credentials: XExpected & {
        accessToken: string;
        refreshToken?: string;
        expiresAt: number;
      },
    ) {
      try {
        check(provider === "x");
        const { claimId } = schema.proof.parse(proof);
        const { accessToken, refreshToken, expiresAt, ...grant } = credentials;
        check(refreshToken);
        return await replace(
          claimId,
          { ...grant, scopes: schema.xScopes.parse(grant.scopes) },
          { accessToken, refreshToken },
          expiresAt,
        );
      } catch {
        return false;
      }
    },
    async acceptGrant(account: unknown, grant: TikTokGrant, claimId: string) {
      try {
        check(provider === "tiktok" && grant.hasAdvancedAccess === true);
        return await replace(
          claimId,
          structuredClone(account),
          grant,
          grant.expiresAtMs,
          grant.refreshTokenExpiresAtMs,
          grant.scope,
        );
      } catch {
        return false;
      }
    },
  };
}
