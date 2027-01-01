const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CREDENTIAL_VERSION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MESSAGING_PROVIDER = /^[a-z][a-z0-9_-]{0,63}$/u;
const OWNED_PATH = /^[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/u;

export type MessagingSecretBinding = Omit<MessagingSecretOwner, "kind">;

// Keep the owner local to the process. A serialized job or a spread with a
// substituted revision must never be usable as the authority for a lookup.
class MessagingSecretOwner {
  readonly kind = "messaging-connection";
  readonly tenantId: string;
  readonly connectionId: string;
  readonly provider: string;
  readonly revisionId: string;
  readonly secretReference: string;

  constructor(binding: MessagingSecretBinding) {
    this.tenantId = binding.tenantId;
    this.connectionId = binding.connectionId;
    this.provider = binding.provider;
    this.revisionId = binding.revisionId;
    this.secretReference = binding.secretReference;
    Object.freeze(this);
  }
}

/** Supply only the server's locked active revision. Its reference is reserved
 * independently of the revision ID and must match down to the credential UUID. */
export function messagingSecretOwner(binding: MessagingSecretBinding) {
  return new MessagingSecretOwner(binding);
}

function ownsMessagingSecret(reference: string, owner: MessagingSecretOwner) {
  if (!(owner instanceof MessagingSecretOwner) || typeof reference !== "string" || reference !== owner.secretReference)
    return false;
  const { tenantId, connectionId, provider, revisionId } = owner;
  if (![tenantId, connectionId, revisionId].every(id => typeof id === "string" && UUID.test(id)))
    return false;
  if (typeof provider !== "string" || !MESSAGING_PROVIDER.test(provider) || provider === "waha" || provider === "meta")
    return false;
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  return reference.startsWith(prefix) && CREDENTIAL_VERSION.test(reference.slice(prefix.length));
}

export type SecretOwner =
  | MessagingSecretOwner
  | { kind: "meta-signup"; tenantId: string; attemptId: string }
  | { kind: "meta-connection"; tenantId: string; connectionId: string }
  | { kind: "waha-webhook"; tenantId: string; connectionId: string }
  | { kind: "zammad"; tenantId: string; purpose: "service" | "privacy" }
  | { kind: "custom-http"; tenantId: string; connectionId: string; field: string }
  | { kind: "routing"; tenantId: string }
  | { kind: "webhook-endpoint"; tenantId: string; endpointId: string }
  | { kind: "bot-action"; tenantId: string; actionKey: string; actionKind: string }
  | { kind: "exact"; expectedReference: string };

export function isOwnedSecretReference(reference: string, owner: SecretOwner) {
  if (owner.kind === "messaging-connection") return ownsMessagingSecret(reference, owner);
  if (owner.kind === "meta-signup") return reference === `secret://${owner.tenantId}/meta-signup/${owner.attemptId}`;
  if (owner.kind === "exact") return reference === owner.expectedReference;
  if (owner.kind === "zammad") return reference === `secret://tenants/${owner.tenantId}/zammad/${owner.purpose}`;
  if (owner.kind === "waha-webhook") return reference === `secret://${owner.tenantId}/connections/${owner.connectionId}/webhook`;
  if (owner.kind === "meta-connection") {
    const base = `secret://${owner.tenantId}/connections/${owner.connectionId}/meta`;
    const rotation = `${base}/rotations/`;
    return reference === base || reference.startsWith(rotation) && /^[0-9a-f]{64}$/u.test(reference.slice(rotation.length));
  }
  if (owner.kind === "webhook-endpoint") {
    const prefix = `secret://tenants/${owner.tenantId}/webhook-endpoints/${owner.endpointId}/`;
    return reference.startsWith(prefix) && UUID.test(reference.slice(prefix.length));
  }
  if (owner.kind === "custom-http") {
    const prefix = `secret://tenants/${owner.tenantId.toLowerCase()}/custom-http/${owner.connectionId}/${owner.field}/`;
    return reference.startsWith(prefix) && UUID.test(reference.slice(prefix.length));
  }
  if (owner.kind === "routing") {
    const prefix = `secret://tenants/${owner.tenantId}/routing/`;
    return reference.startsWith(prefix) && OWNED_PATH.test(reference.slice(prefix.length));
  }
  const actionPrefix = `secret://tenants/${owner.tenantId}/bot-actions/${owner.actionKey}`;
  const ownedAction = reference === actionPrefix || reference.startsWith(`${actionPrefix}/credentials/`) &&
    /^[0-9a-f]{64}$/u.test(reference.slice(`${actionPrefix}/credentials/`.length));
  if (owner.actionKind === "HTTP_JSON") return ownedAction;
  const integrationPrefix = `secret://tenants/${owner.tenantId}/routing/integrations/`;
  return owner.actionKind === "NOTION_CREATE_PAGE" && (ownedAction ||
    reference.startsWith(integrationPrefix) && UUID.test(reference.slice(integrationPrefix.length)));
}
