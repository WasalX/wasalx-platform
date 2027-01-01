import { Injectable } from "@nestjs/common";
import { productFeatureEnabled } from "@wasalx/core/product-features";
import { DatabaseService } from "./database.service.js";
import { PolicyResolverService } from "./policy-resolver.service.js";
import type { Principal } from "./types.js";

@Injectable()
export class RoutingConnectorsConfig {
  readonly notionOAuthClientId =
    process.env.NOTION_OAUTH_CLIENT_ID?.trim() ?? "";
  readonly notionOAuthClientSecretReference =
    process.env.NOTION_OAUTH_CLIENT_SECRET_REFERENCE?.trim() ?? "";
  readonly portalBaseUrl = portalBaseUrl(process.env.PUBLIC_PORTAL_BASE_URL);
  private readonly notionOAuthConfigured = Boolean(
    this.notionOAuthClientId &&
    this.notionOAuthClientSecretReference &&
    this.portalBaseUrl,
  );
  readonly notionOAuthRedirectUri = this.portalBaseUrl
    ? new URL(
        "/api/client-routing/oauth/notion/callback",
        this.portalBaseUrl,
      ).toString()
    : "";

  constructor(
    private readonly database: DatabaseService,
    private readonly policies: PolicyResolverService,
  ) {
    if (
      this.notionOAuthClientSecretReference &&
      !/^secret:\/\/[A-Za-z0-9][A-Za-z0-9._~:/-]*$/u.test(
        this.notionOAuthClientSecretReference,
      )
    )
      throw new Error("NOTION_OAUTH_CLIENT_SECRET_REFERENCE is invalid");
  }

  async externalConnectorsEnabled(context: Principal | string) {
    const tenantId = typeof context === "string" ? context : context.tenantId;
    const available = await this.database.withTenant(tenantId, (client) =>
      productFeatureEnabled(client, "routing.external-connectors"),
    );
    if (!available) return false;

    const configured =
      typeof context === "string"
        ? await this.policies.resolve(tenantId, "routing.policy")
        : await this.policies.resolveForMember(context, "routing.policy");
    const value = configured.value.externalConnectorsEnabled;
    return value === undefined || value === true;
  }

  async capabilities(principal: Principal) {
    const externalConnectorsEnabled =
      await this.externalConnectorsEnabled(principal);
    return {
      externalConnectorsEnabled,
      notionOAuthEnabled:
        this.notionOAuthConfigured && externalConnectorsEnabled,
    };
  }

  async notionOAuthEnabled(principal: Principal) {
    return (
      this.notionOAuthConfigured &&
      (await this.externalConnectorsEnabled(principal))
    );
  }
}

function portalBaseUrl(value: string | undefined) {
  if (!value) return "";
  const url = new URL(value);
  if (process.env.NODE_ENV === "production" && url.protocol !== "https:")
    throw new Error("PUBLIC_PORTAL_BASE_URL must use HTTPS in production");
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    )
  )
    throw new Error("PUBLIC_PORTAL_BASE_URL is invalid");
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}
