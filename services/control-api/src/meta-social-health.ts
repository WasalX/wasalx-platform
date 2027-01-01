import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import {
  messagingProviderDescriptor,
  ReserveMessagingConnection,
} from "@wasalx/core/messaging-providers";
import { createMetaSocialGrantLoader } from "@wasalx/core/meta-social-grants";
import { isUUID } from "class-validator";
import { withAuthorizedMessagingCatalog } from "./messaging-provisioning.js";
import {
  metaSocialExpiry,
  metaSocialOAuthContext,
  resolveMetaSocialAppSecret,
} from "./meta-social-oauth-callback.js";
import type { MetaSocialControlDependencies } from "./meta-social-oauth-control.js";
import { MetaSocialOAuthClient } from "./meta-social-oauth.client.js";
import { protocol } from "./meta-social-oauth.config.js";
import { metaSocialClaimKey } from "./meta-social-setup.js";
import type { Principal } from "./types.js";

export type MetaSocialHealth =
  | { status: "UNAVAILABLE" | "PROBE_FAILED" }
  | {
      status: "VERIFIED";
      subscribed: boolean;
      routeActive: boolean;
      expiresAt: number | null;
    };

type Control = MetaSocialControlDependencies<{ routeToken: string }>;
type Binding = Parameters<Control["issueMessagingWebhookRoute"]>[1];
type Dependencies = Pick<Control, "db" | "apps" | "secrets" | "credentials"> & {
  // SQL only, on the caller's authorized transaction. No token or URL.
  inspectMessagingWebhookRoute(
    client: PoolClient,
    binding: Binding,
  ): Promise<{
    context: Omit<Binding, "provider" | "channelType"> & {
      provider: string;
      channelType: string;
      routeId: string;
      routeVersion: string;
    };
    routeTokenHash: string;
  } | null>;
};

type Claim = {
  id: string;
  revisionId: string;
  issuedAt: number;
  account_key: string;
  page_key: string | null;
};

function unavailable(): never {
  throw new Error("META_SOCIAL_UNAVAILABLE");
}

/** Request-local only. Never reuse an actor, credential or result across requests. */
export function createMetaSocialHealth(
  deps: Dependencies,
  principal: Principal,
  requestId: string,
) {
  const actor = structuredClone(principal);

  async function check(
    portal: Pick<Principal, "tenantId" | "userId">,
    input: unknown,
  ): Promise<MetaSocialHealth> {
    try {
      const target = ReserveMessagingConnection.safeParse(input).data;
      if (
        !target ||
        (target.provider !== "instagram" && target.provider !== "messenger") ||
        portal?.tenantId !== actor.tenantId ||
        portal.userId !== actor.userId ||
        !requestId?.trim() ||
        requestId.length > 255
      )
        unavailable();

      const { provider, connectionId, expectedVersion } = target;
      const { tenantId, userId: actorId } = actor;
      const descriptor = messagingProviderDescriptor({ provider });
      const owner = { tenantId, connectionId };
      const connectionVersion = String(expectedVersion);
      const signal = new AbortController().signal;

      const snapshot = async () => {
        const locked = await withAuthorizedMessagingCatalog(
          deps.db,
          actor,
          requestId,
          descriptor,
          async (client, membershipId, catalog) => {
            // Lock the parent before the route inspector and read the shared grant
            // in a fresh snapshot. Never reconcile an uncertain Page POST here.
            const { rows } = await client.query<Claim>(
              `SELECT s.id, s.account_key, s.page_key, g.id AS "revisionId",
                    g.issued_at::double precision AS "issuedAt"
               FROM messaging_connections c
               JOIN meta_social_setups s ON s.tenant_id=c.tenant_id AND s.connection_id=c.id
                AND s.connection_version=c.version-1 AND s.phase='ADOPTED'
                AND s.provider=$6 AND s.secret_reference=c.secret_reference
               JOIN meta_social_grants g ON g.tenant_id=c.tenant_id AND g.connection_id=c.id
                AND g.id=c.active_revision_id AND g.connection_version=c.version
              WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$3 AND c.state='WORKING'
                AND c.channel_type_id=$4 AND c.provider_adapter_id=$5
                AND NOT EXISTS (SELECT FROM meta_social_setups w WHERE w.tenant_id=s.tenant_id
                  AND w.page_key=s.page_key AND w.phase='WRITING')
              FOR UPDATE OF c FOR SHARE OF s`,
              [
                tenantId,
                connectionId,
                expectedVersion,
                catalog.channel_id,
                catalog.adapter_id,
                provider,
              ],
            );
            if (rows.length !== 1) unavailable();
            const claim = rows[0];
            const key = {
              ...owner,
              revisionId: claim.revisionId,
              connectionVersion,
            };
            const grant = await createMetaSocialGrantLoader(client)(
              key,
              signal,
            );
            if (
              !grant ||
              grant.provider !== provider ||
              claim.issuedAt * 1000 > Date.now() ||
              (grant.expiresAt !== null && grant.expiresAt * 1000 <= Date.now())
            )
              unavailable();
            const { appId, accountId, pageId } = grant;
            if (
              claim.account_key !==
                metaSocialClaimKey(appId, provider, accountId) ||
              claim.page_key !==
                (pageId ? metaSocialClaimKey(appId, pageId) : null)
            )
              unavailable();

            const channelType = descriptor.channelType;
            if (channelType !== "INSTAGRAM" && channelType !== "MESSENGER")
              unavailable();
            const binding = Object.freeze({ ...key, channelType, provider });
            const route = await deps.inspectMessagingWebhookRoute(
              client,
              binding,
            );
            if (route !== null) {
              const { routeId, routeVersion, ...resolved } = route.context;
              if (
                !isUUID(routeId) ||
                !/^[1-9]\d{0,18}$/u.test(routeVersion) ||
                !/^[a-f0-9]{64}$/u.test(route.routeTokenHash) ||
                !isDeepStrictEqual(resolved, binding)
              )
                unavailable();
            }
            return { membershipId, catalog, claim, grant, route };
          },
        );

        // Read the in-memory registration after the last SQL await, including
        // COMMIT. A reload during route inspection must invalidate the probe.
        const { appId, graphVersion, authMode, accountId, pageId } =
          locked.grant;
        const context = metaSocialOAuthContext(
          deps.apps(),
          { ...owner, provider, actorId, expectedVersion },
          {
            provider,
            authMode,
            accountId,
            ...(provider === "instagram" && pageId ? { pageId } : {}),
          },
        );
        if (context.appId !== appId || context.graphVersion !== graphVersion)
          unavailable();
        return { ...locked, context };
      };

      const before = await snapshot();
      const { grant, context, claim, route } = before;
      const mode = protocol(context);
      if (!mode) unavailable();
      // No database transaction spans credential resolution or Graph I/O.
      const client = new MetaSocialOAuthClient(context, {
        appSecret: () =>
          resolveMetaSocialAppSecret(deps.apps(), context, deps.secrets),
        resolveToken: (ref) => deps.credentials.resolveAccessToken(ref, owner),
        storeMetaCredential: unavailable,
      });
      const result = await client
        .health({
          ...grant,
          ...mode.identity,
          issuedAt: claim.issuedAt,
          scopes: mode.scopes.split(","),
        })
        .catch(() => null);

      // Even a failed probe must not reveal provider state after revocation.
      if (!isDeepStrictEqual(before, await snapshot())) unavailable();
      if (!result) return { status: "PROBE_FAILED" };
      const expiresAt = metaSocialExpiry(grant.expiresAt, result.expiresAt);
      if (expiresAt !== null && expiresAt * 1000 <= Date.now()) unavailable();
      return {
        status: "VERIFIED",
        subscribed: result.subscribed,
        routeActive: route !== null,
        expiresAt,
      };
    } catch {
      return { status: "UNAVAILABLE" };
    }
  }

  return { check };
}
