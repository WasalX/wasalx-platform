import { Injectable } from "@nestjs/common";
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
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint?: string;
  clientAuthentication: "client_secret_post" | "client_secret_basic";
  pkce: boolean;
};

export type CompanyProvider = {
  alias: string;
  name: string;
  clientId: string;
  /** Left out to keep the stored secret. */
  clientSecret?: string;
  metadata: ProviderMetadata;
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
    // The stored secret was lost with the provider, so the owner has to enter it again.
    if (!existing && !provider.clientSecret)
      throw unavailable("provider_secret_missing");
    const body = {
      alias: provider.alias,
      displayName: provider.name,
      providerId: "oidc",
      ...access(provider.domains),
      // The email claim filter below admits only addresses at verified domains.
      trustEmail: true,
      storeToken: false,
      // Other customers' names must not appear on the shared sign-in page.
      hideOnLogin: true,
      firstBrokerLoginFlowAlias: "first broker login",
      postBrokerLoginFlowAlias: STEP_UP_FLOW,
      config: {
        issuer: provider.metadata.issuer,
        authorizationUrl: provider.metadata.authorizationEndpoint,
        tokenUrl: provider.metadata.tokenEndpoint,
        jwksUrl: provider.metadata.jwksUri,
        ...(provider.metadata.userinfoEndpoint
          ? { userInfoUrl: provider.metadata.userinfoEndpoint }
          : { disableUserInfo: "true" }),
        useJwksUrl: "true",
        validateSignature: "true",
        clientId: provider.clientId,
        clientSecret: provider.clientSecret ?? KEEP_SECRET,
        clientAuthMethod: provider.metadata.clientAuthentication,
        defaultScope: "openid profile email",
        pkceEnabled: String(provider.metadata.pkce),
        ...(provider.metadata.pkce ? { pkceMethod: "S256" } : {}),
        syncMode: "IMPORT",
        ...emailFilter(provider.domains),
      },
    };
    await this.write(
      existing ? "PUT" : "POST",
      existing ? instancePath(provider.alias) : "/identity-provider/instances",
      body,
      "provider_save",
    );
    await this.saveUsernameMapper(provider.alias);
  }

  /** Applies the verified domains to a saved provider. */
  async setDomains(alias: string, domains: string[]) {
    const existing = await this.read(alias);
    if (!existing) throw unavailable("provider_missing");
    await this.write(
      "PUT",
      instancePath(alias),
      {
        ...existing,
        ...access(domains),
        config: { ...existing.config, ...emailFilter(domains) },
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
  private async saveUsernameMapper(alias: string) {
    const path = `${instancePath(alias)}/mappers`;
    const response = await this.accounts.admin("GET", path);
    const mappers = await boundedJson(response);
    if (response.status !== 200 || !Array.isArray(mappers))
      throw unavailable(`provider_mappers_${response.status}`);
    if (mappers.some((mapper) => mapper?.name === "username")) return;
    await this.write(
      "POST",
      path,
      {
        name: "username",
        identityProviderAlias: alias,
        identityProviderMapper: "oidc-username-idp-mapper",
        config: {
          syncMode: "INHERIT",
          template: "${ALIAS}.${CLAIM.sub}",
          target: "LOCAL",
        },
      },
      "provider_mapper",
    );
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
