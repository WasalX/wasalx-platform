import { ConflictException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { sha256Hex } from "./webhook-security.js";

export type MessagingIdentityBinding = Readonly<{
  tenantId: string;
  connectionId: string;
  connectionVersion: string;
  revisionId: string | null;
}>;

// Construct only from verified getMe or Slack OAuth/auth.test evidence.
// Never accept an installation key, digest or this union from a request body.
export type VerifiedMessagingIdentity =
  | Readonly<{ provider: "telegram"; botId: string }>
  | Readonly<{ provider: "slack"; appId: string; teamId: string }>;

export type MessagingIdentityIntent =
  | Readonly<{ action: "BIND" }>
  | Readonly<{ action: "UNBIND"; claimId: string }>;

type Receipt = Readonly<{
  claimId: string;
  status: "STARTED" | "PENDING" | "CONFIRMED";
}>;

const unavailable = () =>
  new ConflictException("Messaging installation is unavailable");

function identityDigest(identity: VerifiedMessagingIdentity) {
  if (
    identity?.provider === "telegram" &&
    typeof identity.botId === "string" &&
    /^[1-9][0-9]{0,15}$/u.test(identity.botId) &&
    Number.isSafeInteger(Number(identity.botId))
  )
    return sha256Hex(JSON.stringify(["telegram", identity.botId]));
  if (
    identity?.provider === "slack" &&
    typeof identity.appId === "string" &&
    typeof identity.teamId === "string" &&
    /^A[A-Z0-9]{1,63}$/u.test(identity.appId) &&
    /^T[A-Z0-9]{1,63}$/u.test(identity.teamId)
  )
    return sha256Hex(
      JSON.stringify(["slack", identity.appId, identity.teamId]),
    );
  throw unavailable();
}

function uuid(value: unknown) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
  );
}

async function transition(
  client: PoolClient,
  binding: MessagingIdentityBinding,
  identity: VerifiedMessagingIdentity,
  intent: MessagingIdentityIntent,
  confirmation: string | null,
) {
  if (
    !uuid(binding?.tenantId) ||
    !uuid(binding.connectionId) ||
    (binding.revisionId !== null && !uuid(binding.revisionId)) ||
    typeof binding.connectionVersion !== "string" ||
    !/^[1-9][0-9]{0,18}$/u.test(binding.connectionVersion) ||
    (intent?.action !== "BIND" &&
      (intent?.action !== "UNBIND" || !uuid(intent.claimId)))
  )
    throw unavailable();
  const digest = await identityDigest(identity);
  try {
    const { rows } = await client.query<Receipt>(
      `SELECT claim AS "claimId", status
         FROM app.transition_messaging_identity($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        binding.tenantId,
        binding.connectionId,
        binding.connectionVersion,
        binding.revisionId,
        identity.provider,
        digest,
        intent.action,
        intent.action === "UNBIND" ? intent.claimId : null,
        confirmation,
      ],
    );
    if (!rows[0]) throw unavailable();
    return rows[0];
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["40001", "40P01", "55P03"].includes(String(error.code))
    )
      throw unavailable();
    throw error;
  }
}

/**
 * In an authorized withTenant transaction with actor and request context.
 * Only STARTED permits one provider mutation, AFTER commit. Reconcile PENDING
 * against the provider, including after a crash. Never replay on timeout.
 */
export function reserveMessagingProviderIdentity(
  client: PoolClient,
  binding: MessagingIdentityBinding,
  identity: VerifiedMessagingIdentity,
  intent: MessagingIdentityIntent,
) {
  return transition(client, binding, identity, intent, null);
}

/**
 * Fresh authorized transaction after positive provider confirmation only.
 * Confirm before changing local version/revision, in the same transaction.
 */
export async function confirmMessagingProviderIdentity(
  client: PoolClient,
  binding: MessagingIdentityBinding,
  identity: VerifiedMessagingIdentity,
  intent: MessagingIdentityIntent,
  claimId: string,
) {
  if (!uuid(claimId)) throw unavailable();
  return transition(client, binding, identity, intent, claimId);
}
