import {
  ChannelOAuthReceipt,
  ChannelOAuthRegistration,
  type ChannelOAuthRegistrationLookup,
  messagingOAuthLifetimeMs,
  messagingProviderDescriptor,
  ReserveMessagingConnection,
} from "@wasalx/core/messaging-providers";
import { CompactEncrypt, compactDecrypt } from "jose";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import type { DatabaseService } from "./database.service.js";
import {
  lockMessagingOAuth,
  recordAttempt,
} from "./messaging-oauth-attempts.js";
import { conflict, requireSetupPermission } from "./messaging-setup.js";
import type { Principal } from "./types.js";
import type { WebhookSecretService } from "./webhook-secret.service.js";

type Receipt = Readonly<ReturnType<typeof ChannelOAuthReceipt.parse>>;
type Registration = ReturnType<typeof ChannelOAuthRegistration.parse>;
type Database = Pick<DatabaseService, "withTenant">;
type XKey = {
  tenantId: string;
  connectionId: string;
  userId: string;
  stateHash: string;
};
type XAttempt = XKey & {
  expiresAt: number;
  configHash: string;
  verifier: string;
};
type TikTokBinding = Extract<Registration, { provider: "tiktok" }> &
  Pick<Receipt, "tenantId" | "actorId" | "connectionId">;
type Context = {
  principal: Principal;
  requestId: string;
  scope: Receipt;
  /** Read the current approved server projection, never the submitted binding. */
  registration: ChannelOAuthRegistrationLookup;
};
export type ChannelOAuthProof = Readonly<{
  stateHash: string;
  claimId: string;
}>;
export type ChannelOAuthOptions = Context & {
  db: Database;
  secrets: Pick<WebhookSecretService, "resolveHmac">;
  withReservation?: typeof withOAuthReservation;
};

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const opaque = (s: unknown): s is string =>
  typeof s === "string" && /^[\w-]{43}$/u.test(s);
const digest = (s: unknown): s is string =>
  typeof s === "string" && /^[0-9a-f]{64}$/u.test(s);

function checkedScope({ scope, principal }: Context) {
  requireSetupPermission(principal);
  const result = ChannelOAuthReceipt.safeParse(scope);
  if (
    !result.success ||
    result.data.tenantId !== principal.tenantId ||
    result.data.actorId !== principal.userId
  )
    throw conflict();
  return Object.freeze(result.data);
}

async function lockReservation(
  client: PoolClient,
  actor: Principal,
  requestId: string,
  input: unknown,
) {
  const parsed = ReserveMessagingConnection.safeParse(input);
  if (!parsed.success || parsed.data.expectedVersion < 2) throw conflict();
  const locked = await lockMessagingOAuth(
    client,
    actor,
    requestId,
    parsed.data,
    messagingProviderDescriptor({ provider: parsed.data.provider }),
  );
  if (locked.revisionId !== null) throw conflict();
  return locked.reservationBinding;
}

// Same operation signature and stage digest as withReservedMessagingConnection.
async function withOAuthReservation(
  db: Database,
  actor: Principal,
  requestId: string,
  input: unknown,
  operation: (client: PoolClient, binding: string) => Promise<void>,
) {
  await db.withTenant(actor.tenantId, async (client) => {
    await operation(
      client,
      await lockReservation(client, actor, requestId, input),
    );
  });
}

function target({ provider, connectionId, version }: Receipt) {
  return { provider, connectionId, expectedVersion: version };
}

function evidence(
  { revisionId, ...receipt }: Receipt,
  registration: ChannelOAuthRegistrationLookup,
  reservation: string,
) {
  const parsed = ChannelOAuthRegistration.safeParse(
    registration(Object.freeze(receipt)),
  );
  if (
    !digest(reservation) ||
    !parsed.success ||
    parsed.data.provider !== receipt.provider ||
    parsed.data.revisionId !== revisionId
  )
    throw conflict();
  const app = parsed.data;
  const binding = hash(
    JSON.stringify(["channel-oauth/v1", reservation, receipt, app]),
  );
  return { app, binding };
}

/** Inside the caller's adoption transaction, before changing the reservation.
 * Throwing rolls back the proof along with any downstream credential changes. */
export async function claimChannelOAuthProof(
  client: PoolClient,
  context: Context,
  proof: ChannelOAuthProof,
) {
  try {
    const scope = checkedScope(context);
    const { stateHash, claimId } = proof;
    if (!digest(stateHash) || !opaque(claimId)) throw conflict();
    const reservation = await lockReservation(
      client,
      context.principal,
      context.requestId,
      target(scope),
    );
    const { binding } = evidence(scope, context.registration, reservation);
    const result = await client.query(
      `UPDATE messaging_oauth_attempts SET callback_hash=NULL
       WHERE tenant_id=$1 AND connection_id=$2 AND actor_id=$3 AND binding_hash=$4 AND state_hash=$5
         AND consumed AND callback_hash=$6 AND expires_at>clock_timestamp()`,
      [
        scope.tenantId,
        scope.connectionId,
        scope.actorId,
        binding,
        stateHash,
        hash(claimId),
      ],
    );
    if (result.rowCount !== 1) throw conflict();
  } catch {
    throw conflict();
  }
}

/** Construct once per protocol invocation. Never share across callbacks. */
export function bindChannelOAuthAttempts(options: ChannelOAuthOptions) {
  const scope = checkedScope(options);
  const { tenantId, connectionId, actorId } = scope;
  const actor = structuredClone(options.principal);
  const { db, requestId, secrets, registration } = options;
  const reserve = options.withReservation ?? withOAuthReservation;
  let pending:
    { key: XKey | TikTokBinding; proof: ChannelOAuthProof } | undefined;

  const record = (client: PoolClient, binding: string) =>
    recordAttempt.bind(null, client, actor, requestId, connectionId, binding);

  async function locked<T>(
    operation: (
      client: PoolClient,
      current: ReturnType<typeof evidence>,
    ) => Promise<T>,
  ) {
    let result: T | undefined;
    const run = async (client: PoolClient, reservation: string) => {
      const current = evidence(scope, registration, reservation);
      result = await operation(client, current);
    };
    await reserve(db, actor, requestId, target(scope), run);
    if (result === undefined) throw conflict();
    return result;
  }

  async function protection(stateHash: string, configHash?: string) {
    if (scope.provider !== "x") throw conflict();
    // Never hold locks over sidecar I/O. Recheck the digest after resolution.
    const expected = await locked(async (_, current) => {
      if (
        current.app.provider !== "x" ||
        (configHash !== undefined && current.app.configHash !== configHash)
      )
        throw conflict();
      return current.binding;
    });
    const reference = `secret://tenants/${tenantId}/messaging-oauth/attempts`;
    const secret = await secrets.resolveHmac(reference, {
      kind: "exact",
      expectedReference: reference,
    });
    const root = Buffer.from(secret, "base64url");
    if (root.length !== 32 || root.toString("base64url") !== secret)
      throw conflict();
    return (binding: string, expiresAt: number) => {
      if (binding !== expected) throw conflict();
      return createHmac("sha256", root)
        .update(
          JSON.stringify(["channel-pkce/v1", binding, stateHash, expiresAt]),
        )
        .digest();
    };
  }

  function takeProof(key: XKey | TikTokBinding) {
    if (!pending || !isDeepStrictEqual(pending.key, key)) return null;
    const { proof } = pending;
    pending = undefined;
    return proof;
  }

  function checkX(key: XKey) {
    const { stateHash, ...who } = key;
    const expected = { tenantId, connectionId, userId: actorId };
    if (!digest(stateHash) || !isDeepStrictEqual(who, expected))
      throw conflict();
  }

  function checkTikTok(app: Registration, input: TikTokBinding) {
    if (
      app.provider !== "tiktok" ||
      !isDeepStrictEqual(input, { tenantId, connectionId, actorId, ...app })
    )
      throw conflict();
  }

  async function spend(key: XKey | TikTokBinding, stateHash: string) {
    const claimId = random();
    const derive = "stateHash" in key ? await protection(stateHash) : null;
    const result = await locked(async (client, { binding, app }) => {
      let transaction: XAttempt | undefined;
      if ("stateHash" in key) {
        if (app.provider !== "x" || !derive) throw conflict();
        const {
          rows: [row],
        } = await client.query<{ sealed_state: string; expires_at: Date }>(
          `SELECT sealed_state,expires_at FROM messaging_oauth_attempts
           WHERE tenant_id=$1 AND connection_id=$2 AND actor_id=$3 AND binding_hash=$4 AND state_hash=$5
             AND NOT consumed AND expires_at>clock_timestamp() AND sealed_state IS NOT NULL FOR UPDATE`,
          [tenantId, connectionId, actorId, binding, stateHash],
        );
        if (!row) return null;
        const expiresAt = row.expires_at.getTime();
        const { plaintext } = await compactDecrypt(
          row.sealed_state,
          derive(binding, expiresAt),
          {
            keyManagementAlgorithms: ["dir"],
            contentEncryptionAlgorithms: ["A256GCM"],
          },
        );
        const verifier = Buffer.from(plaintext).toString("utf8");
        if (!opaque(verifier)) throw conflict();
        transaction = {
          ...key,
          configHash: app.configHash,
          expiresAt,
          verifier,
        };
      } else checkTikTok(app, key);
      const expiry = await record(client, binding)(stateHash, {
        callbackHash: hash(claimId),
      });
      if (expiry === null) return null;
      if (transaction && transaction.expiresAt !== expiry) throw conflict();
      return transaction ?? true;
    });
    if (result) pending = { key, proof: Object.freeze({ stateHash, claimId }) };
    return result;
  }

  return {
    takeProof,
    // The worker requests fresh authorization before and after secret I/O.
    authorize() {
      return locked(async (_, { app }) =>
        Object.freeze({ ...scope, revisionId: app.revisionId }),
      );
    },
    async create(input: XAttempt) {
      try {
        const { verifier, expiresAt, configHash, ...key } = input;
        checkX(key);
        const remaining = expiresAt - Date.now();
        if (
          !opaque(verifier) ||
          !digest(configHash) ||
          !Number.isSafeInteger(expiresAt) ||
          !(remaining > 0 && remaining <= messagingOAuthLifetimeMs)
        )
          throw conflict();
        const derive = await protection(key.stateHash, configHash);
        return await locked(async (client, { binding }) => {
          const sealedState = await new CompactEncrypt(Buffer.from(verifier))
            .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
            .encrypt(derive(binding, expiresAt));
          await record(client, binding)(key.stateHash, {
            expiresAt,
            sealedState,
          });
          return true;
        });
      } catch {
        throw conflict();
      }
    },
    async consume(input: XKey): Promise<XAttempt | null> {
      try {
        const key = { ...input };
        checkX(key);
        const result = await spend(key, key.stateHash);
        return typeof result === "object" ? result : null;
      } catch {
        throw conflict();
      }
    },
    async issueState(input: TikTokBinding, ttlSeconds: number) {
      try {
        if (
          !Number.isSafeInteger(ttlSeconds) ||
          ttlSeconds < 1 ||
          ttlSeconds * 1000 > messagingOAuthLifetimeMs
        )
          throw conflict();
        const key = { ...input };
        const state = random();
        return await locked(async (client, { app, binding }) => {
          checkTikTok(app, key);
          await record(client, binding)(hash(state), {
            expiresAt: Date.now() + ttlSeconds * 1000,
          });
          return state;
        });
      } catch {
        throw conflict();
      }
    },
    async consumeState(input: TikTokBinding, state: string) {
      try {
        if (!opaque(state) || "stateHash" in input) return false;
        return (await spend({ ...input }, hash(state))) === true;
      } catch {
        throw conflict();
      }
    },
  };
}
