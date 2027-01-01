import { Injectable } from "@nestjs/common";
import { X509Certificate } from "node:crypto";
import { publicAddress, publicJson } from "./public-https.js";
import {
  boundedJson,
  IdentityAccountsService,
  unavailable,
} from "./identity-accounts.service.js";

/** Asks people who sign in through their company for WasalX's own second step when an action needs it. */
const STEP_UP_FLOW = "wasalx-company-step-up";
/** Keycloak keeps the stored secret when it receives this value. */
const KEEP_SECRET = "**********";

export type ProviderMetadata = {
  protocol?: "oidc";
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint?: string;
  clientAuthentication: "client_secret_post" | "client_secret_basic";
  pkce: boolean;
};

export type SamlProviderMetadata = {
  protocol: "saml";
  issuer: string;
  entityId: string;
  singleSignOnServiceUrl: string;
  signingCertificate: string;
};

export type CompanyProvider = {
  protocol?: "oidc" | "saml";
  alias: string;
  generation: string;
  name: string;
  clientId: string;
  /** Left out to keep the stored secret. */
  clientSecret?: string;
  metadata: ProviderMetadata | SamlProviderMetadata;
  /** Verified email domains. Without one, nobody can sign in through the provider. */
  domains: string[];
};

type Instance = {
  enabled?: boolean;
  config?: Record<string, string>;
} & Record<string, unknown>;

/** Configures each workspace's own sign-in provider in the identity provider. */
@Injectable()
export class IdentityProvidersService {
  constructor(private readonly accounts: IdentityAccountsService) {}

  get enabled() {
    return this.accounts.enabled;
  }

  /** Validates a SAML 2.0 entity, SSO endpoint and signing certificate. */
  discoverSaml(entityId: string, singleSignOnServiceUrl: string, signingCertificate: string): SamlProviderMetadata | null {
    const entity = safeHttps(entityId);
    const endpoint = safeHttps(singleSignOnServiceUrl);
    const certificate = normalizePemCertificate(signingCertificate);
    if (!entity || !endpoint || !certificate) return null;
    return { protocol: "saml", issuer: entity, entityId: entity, singleSignOnServiceUrl: endpoint, signingCertificate: certificate };
  }

  /** Reads a company's OpenID Connect configuration, or null when the address does not serve a usable one. */
  async discover(issuer: string): Promise<ProviderMetadata | null> {
    try {
      const metadata = providerMetadata(
        issuer,
        await publicJson(
          new URL(
            `${issuer.replace(/\/$/u, "")}/.well-known/openid-configuration`,
          ),
        ),
      );
      if (!metadata) return null;
      const hosts = new Set(
        [
          metadata.tokenEndpoint,
          metadata.jwksUri,
          metadata.userinfoEndpoint,
        ].flatMap((value) => (value ? [new URL(value).hostname] : [])),
      );
      await Promise.all([...hosts].map((host) => publicAddress(host)));
      return metadata;
    } catch {
      return null;
    }
  }

  async save(provider: CompanyProvider) {
    const existing = await this.read(provider.alias);
    const protocol = provider.protocol ?? "oidc";
    if (!existing && protocol === "oidc" && !provider.clientSecret) throw unavailable("provider_secret_missing");
    if (protocol === "saml") {
      const metadata = provider.metadata as SamlProviderMetadata;
      const signingCertificate = brokerCertificate(metadata.signingCertificate);
      if (!signingCertificate) throw unavailable("provider_certificate_invalid");
      await this.write(existing ? "PUT" : "POST", existing ? instancePath(provider.alias) : "/identity-provider/instances", {
        alias: provider.alias, displayName: provider.name, providerId: "saml", ...access(provider.domains),
        trustEmail: true, storeToken: false, hideOnLogin: true,
        firstBrokerLoginFlowAlias: "first broker login", postBrokerLoginFlowAlias: STEP_UP_FLOW,
        config: { entityId: metadata.entityId, singleSignOnServiceUrl: metadata.singleSignOnServiceUrl,
          signingCertificate, validateSignature: "true", wantAssertionsSigned: "true", principalType: "SUBJECT",
          ...emailFilter(provider.domains) },
      }, "provider_save");
      await this.saveSamlEmailMappers(provider.alias);
      await this.saveBrokerMappers(provider);
      return;
    }
    const metadata = provider.metadata as ProviderMetadata;
    const body = {
      alias: provider.alias, displayName: provider.name, providerId: "oidc", ...access(provider.domains),
      trustEmail: true, storeToken: false, hideOnLogin: true,
      firstBrokerLoginFlowAlias: "first broker login", postBrokerLoginFlowAlias: STEP_UP_FLOW,
      config: {
        issuer: metadata.issuer, authorizationUrl: metadata.authorizationEndpoint, tokenUrl: metadata.tokenEndpoint, jwksUrl: metadata.jwksUri,
        ...(metadata.userinfoEndpoint ? { userInfoUrl: metadata.userinfoEndpoint } : { disableUserInfo: "true" }),
        useJwksUrl: "true", validateSignature: "true", clientId: provider.clientId,
        clientSecret: provider.clientSecret ?? KEEP_SECRET, clientAuthMethod: metadata.clientAuthentication,
        defaultScope: "openid profile email", pkceEnabled: String(metadata.pkce), ...(metadata.pkce ? { pkceMethod: "S256" } : {}),
        syncMode: "IMPORT", ...emailFilter(provider.domains),
      },
    };
    await this.write(existing ? "PUT" : "POST", existing ? instancePath(provider.alias) : "/identity-provider/instances", body, "provider_save");
    await this.saveBrokerMappers(provider);
  }

  /** Applies the verified domains to a saved provider. */
  async setDomains(alias: string, domains: string[]) {
    const existing = await this.read(alias);
    if (!existing) throw unavailable("provider_missing");
    const config: Record<string, string> = {
      ...existing.config,
      ...emailFilter(domains),
    };
    // Older WasalX versions sent PEM. Repair it on the next domain write.
    if (existing.providerId === "saml") {
      const certificate = brokerCertificate(config.signingCertificate);
      if (certificate) config.signingCertificate = certificate;
      // A broken legacy value must never prevent disabling the provider.
      else if (domains.length) throw unavailable("provider_certificate_invalid");
      if (domains.length) await this.saveSamlEmailMappers(alias);
    }
    await this.write(
      "PUT",
      instancePath(alias),
      {
        ...existing,
        ...access(domains),
        config,
      },
      "provider_domains",
    );
  }

  /** Also removes every link between a WasalX account and the provider. */
  async remove(alias: string) {
    const response = await this.accounts.admin("DELETE", instancePath(alias));
    await response.body?.cancel();
    if (response.status !== 204 && response.status !== 404)
      throw unavailable(`provider_remove_${response.status}`);
  }

  /** A provider chooses its own user names, so they must not collide with other accounts. */
  private async saveBrokerMappers({ alias, protocol = "oidc", generation }: CompanyProvider) {
    const path = `${instancePath(alias)}/mappers`;
    const response = await this.accounts.admin("GET", path);
    const mappers = await boundedJson(response);
    if (response.status !== 200 || !Array.isArray(mappers))
      throw unavailable(`provider_mappers_${response.status}`);
    if (!mappers.some((mapper) => mapper?.name === "username"))
      await this.saveUsernameMapper(alias, protocol);
    // Keycloak sets this session note independently of upstream usernames. Repair a
    // stale mapper if a previous Keycloak write outlived its database transaction.
    const binding = mappers.find((mapper) => mapper?.name === "company-binding");
    const value = `${protocol}:${generation}`;
    const type = "hardcoded-user-session-attribute-idp-mapper";
    if (binding?.identityProviderMapper === type && binding.config?.attribute === "company_binding" &&
        binding.config["attribute.value"] === value) return;
    if (binding && !binding.id) throw unavailable("provider_binding_missing_id");
    await this.write(binding ? "PUT" : "POST", binding ? `${path}/${encodeURIComponent(binding.id)}` : path, {
      ...(binding && { id: binding.id }), name: "company-binding", identityProviderAlias: alias, identityProviderMapper: type,
      config: { syncMode: "INHERIT", attribute: "company_binding", "attribute.value": value },
    }, "provider_binding_mapper");
  }

  private async saveUsernameMapper(alias: string, protocol: "oidc" | "saml") {
    const path = `${instancePath(alias)}/mappers`;
    await this.write(
      "POST",
      path,
      protocol === "saml"
        ? { name: "username", identityProviderAlias: alias, identityProviderMapper: "saml-username-idp-mapper", config: { syncMode: "INHERIT", template: "${ALIAS}.${ATTRIBUTE.email}", target: "LOCAL" } }
        : { name: "username", identityProviderAlias: alias, identityProviderMapper: "oidc-username-idp-mapper", config: { syncMode: "INHERIT", template: "${ALIAS}.${CLAIM.sub}", target: "LOCAL" } },
      "provider_mapper",
    );
  }

  private async saveSamlEmailMappers(alias: string) {
    const path = `${instancePath(alias)}/mappers`;
    const response = await this.accounts.admin("GET", path);
    const mappers = await boundedJson(response);
    if (response.status !== 200 || !Array.isArray(mappers)) throw unavailable(`provider_mappers_${response.status}`);
    // The local profile is editable and imported only once. Keep the assertion's
    // email on the broker session independently without changing the linked subject.
    if (!mappers.some((mapper) => mapper?.name === "asserted-email")) {
      await this.write("POST", path, {
        name: "asserted-email", identityProviderAlias: alias, identityProviderMapper: "saml-username-idp-mapper",
        config: { syncMode: "INHERIT", template: "saml:${ATTRIBUTE.email}", target: "BROKER_USERNAME" },
      }, "provider_asserted_email_mapper");
    }
    if (mappers.some((mapper) => mapper?.name === "email")) return;
    await this.write("POST", path, { name: "email", identityProviderAlias: alias, identityProviderMapper: "saml-user-attribute-idp-mapper", config: { syncMode: "INHERIT", "attribute.name": "email", "user.attribute": "email" } }, "provider_email_mapper");
  }

  private async read(alias: string) {
    const response = await this.accounts.admin("GET", instancePath(alias));
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (response.status !== 200)
      throw unavailable(`provider_read_${response.status}`);
    return (await boundedJson(response)) as Instance;
  }

  private async write(
    method: "POST" | "PUT",
    path: string,
    body: unknown,
    reason: string,
  ) {
    const response = await this.accounts.admin(method, path, body);
    await response.body?.cancel();
    if (response.status !== (method === "POST" ? 201 : 204))
      throw unavailable(`${reason}_${response.status}`);
  }
}

export function providerMetadata(
  issuer: string,
  document: unknown,
): ProviderMetadata | null {
  const value = (document ?? {}) as Record<string, unknown>;
  const endpoint = (name: string) => {
    const candidate = value[name];
    if (typeof candidate !== "string" || candidate.length > 2_000)
      return undefined;
    try {
      const url = new URL(candidate);
      return url.protocol === "https:" && !url.username && !url.password
        ? candidate
        : undefined;
    } catch {
      return undefined;
    }
  };
  const published = endpoint("issuer");
  const authorizationEndpoint = endpoint("authorization_endpoint");
  const tokenEndpoint = endpoint("token_endpoint");
  const jwksUri = endpoint("jwks_uri");
  // A shared, multi-company address publishes a different issuer than the one it is asked for.
  if (
    published?.replace(/\/$/u, "") !== issuer.replace(/\/$/u, "") ||
    !authorizationEndpoint ||
    !tokenEndpoint ||
    !jwksUri
  )
    return null;
  const includes = (name: string, item: string) =>
    Array.isArray(value[name]) && (value[name] as unknown[]).includes(item);
  return {
    issuer: published!,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    userinfoEndpoint: endpoint("userinfo_endpoint"),
    clientAuthentication: includes(
      "token_endpoint_auth_methods_supported",
      "client_secret_post",
    )
      ? "client_secret_post"
      : "client_secret_basic",
    pkce: includes("code_challenge_methods_supported", "S256"),
  };
}

function access(domains: string[]) {
  return { enabled: domains.length > 0 };
}

function emailFilter(domains: string[]) {
  const names = domains.map((domain) => domain.replaceAll(".", "\\."));
  return {
    filteredByClaim: "true",
    claimFilterName: "email",
    // Without a verified domain the pattern matches nothing.
    claimFilterValue: names.length
      ? `(?i)[^@]+@(?:${names.join("|")})`
      : "(?!)",
  };
}

function instancePath(alias: string) {
  return `/identity-provider/instances/${encodeURIComponent(alias)}`;
}

function safeHttps(value: string) { try { const url = new URL(value.trim()); return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url.toString().replace(/\/$/u, "") : null; } catch { return null; } }

/** Accept exactly one certificate, including one-line PEM from API clients. */
function pemBody(value: unknown) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^-----BEGIN CERTIFICATE-----([\s\S]+)-----END CERTIFICATE-----$/u);
  return match?.[1].replace(/\s/gu, "") ?? null;
}

function parseCertificate(body: string | null | undefined) {
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/u.test(body)) return null;
  try {
    const certificate = new X509Certificate(Buffer.from(body, "base64"));
    // Reject trailing data or a second certificate ignored by the decoder.
    return certificate.raw.toString("base64") === body ? certificate : null;
  } catch {
    return null;
  }
}

/** WasalX stores canonical PEM. */
export function normalizePemCertificate(value: unknown) {
  return parseCertificate(pemBody(value))?.toString().trim() ?? null;
}

/** Keycloak's SAML reader adds its own PEM armor around compact base64 DER. */
function brokerCertificate(value: string | undefined) {
  return parseCertificate(pemBody(value) ?? value)?.raw.toString("base64");
}
