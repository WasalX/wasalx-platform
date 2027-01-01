import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { messagingProviderDescriptor } from "@wasalx/core/messaging-providers";
import { isMetaCredentialRotation } from "./connection-secret-reference.js";
import type { DatabaseService } from "./database.service.js";
import { withProvisioningBinding } from "./messaging-provisioning.js";
import type { createMetaSocialActivation } from "./meta-social-activation.js";
import type { MetaCredentialService } from "./meta-credential.service.js";
import type { Attempt, Reservation } from "./meta-social-oauth-callback.js";
import type { MetaSocialBinding } from "./meta-social-oauth.client.js";
import type { Principal } from "./types.js";

type Activate = ReturnType<typeof createMetaSocialActivation>;
export type MetaSocialSetup = {
  db: Pick<DatabaseService, "withTenant">;
  actor: Principal;
  requestId: string;
  provisioning: {
    storeMessagingCredential(
      reference: string,
      payload: unknown,
      writeBefore: string,
    ): Promise<void>;
  };
  credentials: Pick<MetaCredentialService, "resolveAccessToken">;
  appSecret(appId: string): Promise<string>;
  // SQL only. Persist the verified grant and publish the connection on this client.
  activate: Activate;
};

function requireSetup(ok: boolean) {
  if (!ok) throw new Error("META_SOCIAL_SETUP");
}

export function metaSocialClaimKey(...values: string[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

/** Only called with the callback's frozen attempt and the server's reservation receipt. */
export function reserveMetaSocialSetup(
  deps: MetaSocialSetup,
  attempt: Attempt,
  reserved: Parameters<Activate>[1],
): Reservation {
  const receipt = Object.freeze({ ...reserved });
  const { tenantId, connectionId, provider, actorId, version, channelType } =
    receipt;
  const { accountId, appId, authMode, expectedVersion, graphVersion } = attempt;
  const { db, requestId } = deps;
  const actor = { ...deps.actor };
  const descriptor = messagingProviderDescriptor({
    provider: attempt.provider,
  });
  requireSetup(
    actor.tenantId === tenantId &&
      actor.userId === actorId &&
      attempt.tenantId === tenantId &&
      attempt.actorId === actorId &&
      attempt.connectionId === connectionId &&
      provider === attempt.provider &&
      channelType === descriptor.channelType &&
      receipt.state === "PROVISIONING" &&
      version === expectedVersion + 1 &&
      Number.isSafeInteger(version),
  );
  const pageId = provider === "messenger" ? accountId : attempt.pageId;
  const id = randomUUID();
  const owner = { tenantId, connectionId };
  const identity = [tenantId, connectionId, id, version];
  let reference: string | undefined;
  let stored = false;

  async function locked<T>(work: (client: PoolClient) => Promise<T>) {
    return withProvisioningBinding(
      db,
      actor,
      requestId,
      { provider: attempt.provider, connectionId, expectedVersion },
      true,
      async (client) => {
        const empty = await client.query(
          `SELECT 1 WHERE NOT EXISTS (SELECT FROM messaging_connection_revisions WHERE tenant_id=$1 AND connection_id=$2)
          AND NOT EXISTS (SELECT FROM messaging_webhook_routes WHERE tenant_id=$1 AND connection_id=$2)`,
          [tenantId, connectionId],
        );
        requireSetup(empty.rowCount === 1);
        return work(client);
      },
    );
  }

  function matches(binding: MetaSocialBinding) {
    return (
      stored &&
      binding.provider === provider &&
      binding.authMode === authMode &&
      binding.appId === appId &&
      binding.accountId === accountId &&
      binding.pageId === pageId &&
      binding.secretReference === reference
    );
  }

  async function lockClaim(client: PoolClient) {
    const row = await client.query(
      `SELECT id FROM meta_social_setups
       WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND connection_version=$4
         AND secret_reference=$5 AND phase='CLAIMED' AND expires_at>clock_timestamp() FOR UPDATE`,
      [...identity, reference],
    );
    requireSetup(row.rowCount === 1);
  }

  return {
    secrets: {
      appSecret: () => deps.appSecret(appId),
      async storeMetaCredential(ref, value) {
        requireSetup(
          reference === undefined &&
            isMetaCredentialRotation(ref, tenantId, connectionId),
        );
        reference = ref;
        // Freeze the deadline on the original receipt. Cleanup can later
        // replace expires_at with its own lease. Allow one minute for skew.
        const stage = await locked((client) =>
          client.query<{ write_before: Date }>(
            `INSERT INTO meta_social_setups
            (tenant_id,connection_id,id,connection_version,secret_reference,provider,account_key,page_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING expires_at - interval '1 minute' AS write_before`,
            [
              ...identity,
              ref,
              provider,
              metaSocialClaimKey(appId, provider, accountId),
              pageId ? metaSocialClaimKey(appId, pageId) : null,
            ],
          ),
        );
        const writeBefore = stage.rows[0]?.write_before;
        requireSetup(
          writeBefore instanceof Date && writeBefore.getTime() > Date.now(),
        );
        // The sidecar must enforce the same cutoff if delivery is delayed.
        await deps.provisioning.storeMessagingCredential(
          ref,
          value,
          writeBefore.toISOString(),
        );
        stored = true;
      },
      async withPageWrite(post) {
        const transition = (from: string, to: string) =>
          locked(async (client) => {
            const moved = await client.query(
              `UPDATE meta_social_setups SET phase=$7
             WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND connection_version=$4
               AND secret_reference=$5 AND phase=$6 AND page_key IS NOT NULL AND expires_at>clock_timestamp()`,
              [...identity, reference, from, to],
            );
            requireSetup(moved.rowCount === 1);
          });
        await transition("CLAIMED", "WRITING");
        await post();
        // Only an affirmative provider response allows release. A crash or
        // ambiguous result retains the writer through abort and expiry.
        await transition("WRITING", "CLAIMED");
      },
      async resolveToken(ref) {
        requireSetup(stored && ref === reference);
        await locked(lockClaim);
        return deps.credentials.resolveAccessToken(ref, owner);
      },
    },
    async claim(binding) {
      if (!matches(binding)) return false;
      return locked(async (client) => {
        const claimed = await client.query(
          `UPDATE meta_social_setups SET phase='CLAIMED'
           WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND connection_version=$4
             AND secret_reference=$5 AND phase='STAGED' AND expires_at>clock_timestamp()`,
          [...identity, reference],
        );
        return claimed.rowCount === 1;
      });
    },
    async activate(binding, settings) {
      if (
        !matches(binding) ||
        settings.tenantId !== tenantId ||
        settings.connectionId !== connectionId ||
        settings.graphVersion !== graphVersion ||
        settings.authMode !== authMode ||
        settings.accountId !== accountId ||
        settings.pageId !== attempt.pageId ||
        settings.secretRef !== reference
      )
        return false;
      return locked(async (client) => {
        await lockClaim(client);
        requireSetup(
          (await deps.activate(client, receipt, binding, settings)) === true,
        );
        // A false or incomplete handoff must roll back even partial writes.
        const adopted = await client.query(
          `UPDATE meta_social_setups s SET phase='ADOPTED'
             FROM messaging_connections c
            WHERE s.tenant_id=$1 AND s.connection_id=$2 AND s.id=$3 AND s.connection_version=$4
              AND s.phase='CLAIMED' AND s.expires_at>clock_timestamp()
              AND c.tenant_id=s.tenant_id AND c.id=s.connection_id
              AND c.secret_reference=s.secret_reference AND c.version=s.connection_version+1`,
          identity,
        );
        requireSetup(adopted.rowCount === 1);
        return true;
      });
    },
    async abort() {
      // A timed-out write may still finish. Leave it staged until expiry.
      if (!stored) return;
      // Commit uncertainty is resolved in PostgreSQL. A failed cleanup handoff
      // remains discoverable by expiry, including a lost sidecar acknowledgement.
      await db.withTenant(tenantId, async (client) => {
        await client.query(
          "SELECT set_config('app.actor_id',$1,true),set_config('app.request_id',$2,true)",
          [actorId, requestId],
        );
        await client.query(
          `UPDATE meta_social_setups s SET phase='DISCARD'
            WHERE s.tenant_id=$1 AND s.connection_id=$2 AND s.id=$3 AND s.connection_version=$4
              AND s.secret_reference=$5 AND s.phase IN ('STAGED','CLAIMED')
              AND NOT EXISTS (SELECT FROM messaging_connections c WHERE c.tenant_id=s.tenant_id
                AND c.id=s.connection_id AND c.secret_reference=s.secret_reference)`,
          [...identity, reference],
        );
      });
    },
  };
}
