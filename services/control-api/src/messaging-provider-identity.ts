import { ConflictException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { sha256Hex } from "./webhook-security.js";

export type MessagingIdentityBinding = Readonly<{
  tenantId: string;
  connectionId: string;
  connectionVersion: string;
  revisionId: string | null;
}>;

type Registration = Readonly<{
  tenantId: string;
  connectionId: string;
  actorId: string;
  provider: "x" | "tiktok";
  channelType: "X" | "TIKTOK";
  state: "PROVISIONING";
  version: number;
  revisionId: string; // registration digest, never the active revision UUID
}>;

// Narrow server-only surface of loadChannelOAuthApps. No token or secret
// resolver crosses this boundary. Both methods re-read the protected file.
type ApprovedAccount = Readonly<{
  registration: Registration;
  apps: {
    accountProof(
      scope: Registration,
      linkedId: string,
    ): {
      registrationVersion: number;
      approvalId: string;
      expiresAtMs: number;
    };
    attemptRegistration(
      stage: Omit<Registration, "revisionId">,
    ):
      | { provider: "x"; revisionId: string }
      | { provider: "tiktok"; revisionId: string; appId: string };
  };
}>;

// Construct only from getMe, Slack OAuth/auth.test, /2/users/me or verified
// TikTok open_id evidence, after authorizing the locked connection.
// Never accept an installation key, digest or this union from a request body.
export type VerifiedMessagingIdentity =
  | Readonly<{ provider: "telegram"; botId: string }>
  | Readonly<{ provider: "slack"; appId: string; teamId: string }>
  | (ApprovedAccount & Readonly<{ provider: "x"; accountId: string }>)
  | (ApprovedAccount & Readonly<{ provider: "tiktok"; businessId: string }>);

export type MessagingIdentityIntent =
  | Readonly<{ action: "BIND" }>
  | Readonly<{ action: "UNBIND"; claimId: string }>;

type Receipt = Readonly<{
  claimId: string;
  status: "STARTED" | "PENDING" | "CONFIRMED";
}>;

const unavailable = () =>
  new ConflictException("Messaging installation is unavailable");

/** The same installation key must match both the approved account and the
 * immutable OAuth publication. This projection alone never authorizes a bind. */
export function messagingAccountDigest(
  provider: "x" | "tiktok",
  linkedId: string,
  appId: unknown,
) {
  if (provider === "tiktok" && (typeof appId !== "string" || !appId))
    throw unavailable();
  return sha256Hex(
    JSON.stringify(
      provider === "x" ? [provider, linkedId] : [provider, appId, linkedId],
    ),
  );
}

function approvedAccountDigest(
  binding: MessagingIdentityBinding,
  identity: Extract<VerifiedMessagingIdentity, ApprovedAccount>,
) {
  try {
    const { apps, registration, provider } = identity;
    const { revisionId, ...stage } = registration;
    const id = provider === "x" ? identity.accountId : identity.businessId;
    if (
      stage.tenantId !== binding.tenantId ||
      stage.connectionId !== binding.connectionId ||
      stage.provider !== provider ||
      (binding.revisionId === null
        ? String(stage.version) !== binding.connectionVersion
        : BigInt(stage.version) >= BigInt(binding.connectionVersion))
    )
      throw unavailable();
    // TikTok open_id is app-scoped. Use only the approved app, never the
    // rotating registration digest or a caller-supplied app ID as scope.
    let appId: string | undefined;
    if (provider === "tiktok") {
      const app = apps.attemptRegistration(stage);
      if (
        app.provider !== provider ||
        app.revisionId !== revisionId ||
        !app.appId
      )
        throw unavailable();
      appId = app.appId;
    }
    // accountProof validates the exact provider schema, linked ID, pinned
    // digest, consent and expiry, including on confirmation and release.
    const proof = apps.accountProof(registration, id);
    if (
      proof.registrationVersion !== stage.version ||
      !uuid(proof.approvalId) ||
      !Number.isSafeInteger(proof.expiresAtMs) ||
      proof.expiresAtMs <= Date.now()
    )
      throw unavailable();
    return messagingAccountDigest(provider, id, appId);
  } catch {
    throw unavailable();
  }
}

function identityDigest(
  binding: MessagingIdentityBinding,
  identity: VerifiedMessagingIdentity,
) {
  if (identity?.provider === "x" || identity?.provider === "tiktok")
    return approvedAccountDigest(binding, identity);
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
  const digest = await identityDigest(binding, identity);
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
    // Row/unique-index waits can outlive approval. Abort the enclosing
    // transaction if the protected registration changed while blocked.
    if (
      (identity.provider === "x" || identity.provider === "tiktok") &&
      (await identityDigest(binding, identity)) !== digest
    )
      throw unavailable();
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
