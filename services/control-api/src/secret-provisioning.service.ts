import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { SMS_PROVIDER_IDS } from "@wasalx/core/sms";
import { isUUID } from "class-validator";
import { consumeRouteClaim, matchesRouteClaim } from "./messaging-route-preissuance.js";

type ProvisionedWebhookSecret = {
  routeToken: string;
  hmacKey: string;
};

type ProvisionedMetaCredential = {
  accessToken: string;
  registrationPin?: string;
};
type ProvisionedRoutingCredential = { accessToken?: string;refreshToken?: string;hmacKey:string };

/**
 * Write-only client for the secret manager sidecar. Runtime secret resolution is
 * deliberately owned by WebhookSecretService and the connector worker instead.
 */
@Injectable()
export class SecretProvisioningService implements OnModuleDestroy {
  private readonly baseUrl: URL;
  private readonly bearerToken: string;
  private readonly controller = new AbortController();

  constructor() {
    this.baseUrl = new URL(required("SECRET_SIDECAR_URL"));
    this.bearerToken = secretSidecarWriteToken();
    if (process.env.NODE_ENV === "production" && this.baseUrl.protocol !== "https:") {
      throw new Error("Secret sidecar must use HTTPS in production");
    }
  }

  async storeWebhookSecret(reference: string, value: ProvisionedWebhookSecret) {
    validateReference(reference);
    validateSecret(value);
    await this.request("/v1/store", { reference, value }, false);
  }

  async storeMetaCredential(reference: string, value: ProvisionedMetaCredential) {
    validateReference(reference);
    validateMetaCredential(value);
    await this.request("/v1/store", { reference, value }, false);
  }

  async storeMessagingCredential(reference: string, payload: unknown, writeBefore: string, claim?: object) {
    validateReference(reference);
    const provider = stagedProvider(reference);
    const value = messagingCredentialPayload(payload, provider, "primary", claim);
    if (claim && (provider !== twilio || !consumeRouteClaim(claim, payload, reference, writeBefore)))
      throw new Error("Invalid messaging credential");
    const deadline = typeof writeBefore === "string" ? Date.parse(writeBefore) : NaN;
    if (!(deadline > Date.now()) || new Date(deadline).toISOString() !== writeBefore)
      throw new Error("Messaging credential write window closed");
    await this.request("/v1/store-staged", { reference, value, writeBefore }, false);
  }

  async storeBotActionCredential(reference: string, accessToken: string) {
    validateReference(reference);
    validateToken(accessToken, "action credential");
    await this.request("/v1/store", { reference, value: { accessToken } }, false);
  }

  async storeRoutingCredential(reference:string,value:ProvisionedRoutingCredential){validateReference(reference);if(value.accessToken!==undefined)validateToken(value.accessToken,"access token");validateToken(value.hmacKey,"HMAC key");if(value.refreshToken!==undefined)validateToken(value.refreshToken,"refresh token");await this.request("/v1/store",{reference,value},false)}

  async storeWebhookSigningSecret(reference: string, hmacKey: string) {
    validateReference(reference);
    validateToken(hmacKey, "signing secret");
    await this.request("/v1/store", { reference, value: { hmacKey } }, false);
  }

  async storeZatcaUnit(reference: string, value: { privateKey: string; token: string; secret: string }) {
    validateReference(reference);
    for (const [label, part] of Object.entries(value)) validateToken(part, label);
    await this.request("/v1/store", { reference, value }, false);
  }

  /** Deletion is intentionally idempotent so compensation can be safely retried. */
  async deleteSecret(reference: string) {
    validateReference(reference);
    await this.request("/v1/delete", { reference }, true);
  }

  async ready() {
    try {
      const response = await fetch(new URL("/health", this.baseUrl), {
        headers: { authorization: `Bearer ${this.bearerToken}`, accept: "application/json" },
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(2_000)]),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  private async request(path: string, body: unknown, notFoundIsSuccess: boolean) {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(5_000)]);
    let response: Response;
    try {
      response = await fetch(new URL(path, this.baseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.bearerToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
    } catch {
      throw new SecretSidecarWriteError(
        "SECRET_SIDECAR_UNAVAILABLE",
        "The secret manager is temporarily unavailable.",
        true,
      );
    }
    if (notFoundIsSuccess && response.status === 404) return;
    if (!response.ok || (path === "/v1/store-staged" && response.status !== 204)) {
      const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
      throw new SecretSidecarWriteError(
        retryable ? "SECRET_SIDECAR_TEMPORARY_FAILURE" : "SECRET_SIDECAR_REQUEST_REJECTED",
        retryable
          ? "The secret manager is temporarily unavailable."
          : "The secret manager rejected the cleanup request.",
        retryable,
      );
    }
  }

  onModuleDestroy() {
    this.controller.abort();
  }
}

export class SecretSidecarWriteError extends Error {
  constructor(
    readonly code: string,
    readonly safeError: string,
    readonly retryable: boolean,
  ) {
    super(safeError);
    this.name = "SecretSidecarWriteError";
  }
}

function validateReference(reference: string) {
  if (Buffer.byteLength(reference, "utf8") > 512 || !/^secret:\/\/[A-Za-z0-9][A-Za-z0-9._~:/-]*$/.test(reference)) {
    throw new Error("Invalid secret reference");
  }
}

function validateSecret(value: ProvisionedWebhookSecret) {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(value.routeToken) || !/^[A-Za-z0-9_-]{32,256}$/.test(value.hmacKey)) {
    throw new Error("Invalid generated webhook secret");
  }
}

function validateMetaCredential(value: ProvisionedMetaCredential) {
  validateToken(value.accessToken,"access token");
  if (value.registrationPin !== undefined && !/^\d{6}$/u.test(value.registrationPin)) throw new Error("Invalid registration PIN");
}

function validateToken(value:string,label:string){if(!value||value.length<16||value.length>4_096||Array.from(value).some(character=>{const code=character.codePointAt(0)??0;return code<32||code===127}))throw new Error(`Invalid ${label}`)}

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function secretSidecarWriteToken() {
  const dedicated = process.env.SECRET_SIDECAR_WRITE_TOKEN;
  if (dedicated) {
    if (process.env.NODE_ENV === "production" && dedicated === process.env.SECRET_SIDECAR_TOKEN) {
      throw new Error("Secret sidecar read and write credentials must be distinct in production");
    }
    return dedicated;
  }
  if (process.env.NODE_ENV !== "production") return required("SECRET_SIDECAR_TOKEN");
  throw new Error("SECRET_SIDECAR_WRITE_TOKEN is required in production");
}

const { twilio, vonage, unifonic } = SMS_PROVIDER_IDS;

// Recheck against the generated destination, never a provider in the payload.
// Adapter-local selectors are not credential IDs.
function stagedProvider(reference: string) {
  const [, , tenant, namespace, connection, provider, id, extra] = reference.split("/");
  if (provider === twilio || provider === vonage || provider === unifonic) {
    if (namespace !== "connections" || !isUUID(tenant) || !isUUID(connection)
      || !isUUID(id, "4") || extra !== undefined)
      throw new Error("Invalid messaging credential reference");
  }
  return provider;
}

// The worker resolves flat string records only. Native SMS uses one primary.
function validFields(provider: string | undefined, field: string, keys: PropertyKey[]) {
  if (provider === twilio)
    return field === "primary" && keys.includes("token") && keys.includes("routeToken")
      && (keys.length === 2 || (keys.length === 3 && keys.includes("hmacKey")));
  if (provider === vonage || provider === unifonic) {
    return field === "primary" && keys.includes("token") && keys.includes("hmacKey")
      && (provider === vonage ? keys.length === 3 && keys.includes("apiKey") : keys.length === 2);
  }
  return keys.length === 1 || (keys.length === 2 && keys.includes("accessToken") && keys.includes("hmacKey"));
}

export function messagingCredentialPayload(input: unknown, provider?: string, field = "primary", claim?: object) {
  if (!input || typeof input !== "object" || Object.getPrototypeOf(input) !== Object.prototype)
    throw new Error("Invalid messaging credential");
  const keys = Reflect.ownKeys(input);
  if (!validFields(provider, field, keys))
    throw new Error("Invalid messaging credential");
  const result: Record<string, string> = {};
  for (const key of keys) {
    const value: unknown = Object.getOwnPropertyDescriptor(input, key)?.value;
    if (typeof key !== "string" || (!(provider === twilio && key === "routeToken") && !["accessToken", "hmacKey", "apiKey", "token", "value"].includes(key))
      || typeof value !== "string" || Buffer.byteLength(value) > 4096
      || /[\p{Cc}\p{Cf}\p{Cs}]|secret:\/\//iu.test(value) || !value.trim())
      throw new Error("Invalid messaging credential");
    // Only the Vonage account identifier is shorter than a secret.
    if (provider === vonage && key === "apiKey") {
      if (!/^[a-zA-Z0-9]{8}$/u.test(value)) throw new Error("Invalid messaging credential");
    } else {
      validateToken(value, "messaging credential");
    }
    result[key] = value;
  }
  if (provider === twilio) {
    const { token, hmacKey, routeToken } = result;
    if (!matchesRouteClaim(claim, input, result) || !/^[!-~]+$/u.test(token) || token.includes("://")
      || token === routeToken || (hmacKey !== undefined && (hmacKey === token || hmacKey === routeToken
        || hmacKey.trim() !== hmacKey || hmacKey.includes("://"))))
      throw new Error("Invalid messaging credential");
  }
  if (provider === vonage || provider === unifonic) {
    const { token, hmacKey } = result;
    if (!/^[!-~]+$/u.test(token) || token.includes("://") || token === hmacKey
      || (provider === vonage
        ? hmacKey.length > 512 || hmacKey.trim() !== hmacKey || hmacKey.includes("://")
        : !/^[A-Za-z0-9._~+/=-]{16,256}$/u.test(hmacKey)))
      throw new Error("Invalid messaging credential");
  }
  // Both sidecars cap the complete UTF-8 request at 16 KiB.
  if (Buffer.byteLength(JSON.stringify(result)) > 16_384 - 512 - 80)
    throw new Error("Invalid messaging credential");
  return Object.freeze(result);
}
