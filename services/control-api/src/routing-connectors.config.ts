import { Injectable } from "@nestjs/common";
import { productFeatureEnabled } from "@wasalx/core/product-features";
import { DatabaseService } from "./database.service.js";
import { PolicyResolverService } from "./policy-resolver.service.js";

@Injectable()
export class RoutingConnectorsConfig {
  readonly notionOAuthClientId = process.env.NOTION_OAUTH_CLIENT_ID?.trim() ?? "";
  readonly notionOAuthClientSecretReference = process.env.NOTION_OAUTH_CLIENT_SECRET_REFERENCE?.trim() ?? "";
  readonly portalBaseUrl = portalBaseUrl(process.env.PUBLIC_PORTAL_BASE_URL);
  private readonly notionOAuthConfigured = Boolean(this.notionOAuthClientId && this.notionOAuthClientSecretReference && this.portalBaseUrl);
  readonly notionOAuthRedirectUri = this.portalBaseUrl ? new URL("/api/client-routing/oauth/notion/callback", this.portalBaseUrl).toString() : "";

  constructor(private readonly database:DatabaseService,private readonly policies:PolicyResolverService){if(this.notionOAuthClientSecretReference&&!/^secret:\/\/[A-Za-z0-9][A-Za-z0-9._~:/-]*$/u.test(this.notionOAuthClientSecretReference))throw new Error("NOTION_OAUTH_CLIENT_SECRET_REFERENCE is invalid")}

  async externalConnectorsEnabled(tenantId: string) {
    const configured = await this.policies.resolve(tenantId, "routing.policy");
    const value = configured.value.externalConnectorsEnabled;
    if (typeof value === "boolean") return value;
    return this.database.withTenant(tenantId, client => productFeatureEnabled(client, "routing.external-connectors"));
  }

  async notionOAuthEnabled(tenantId: string) {
    return this.notionOAuthConfigured && await this.externalConnectorsEnabled(tenantId);
  }
}

function portalBaseUrl(value:string|undefined){if(!value)return"";const url=new URL(value);if(process.env.NODE_ENV==="production"&&url.protocol!=="https:")throw new Error("PUBLIC_PORTAL_BASE_URL must use HTTPS in production");if(url.protocol!=="https:"&&!(url.protocol==="http:"&&(url.hostname==="localhost"||url.hostname==="127.0.0.1")))throw new Error("PUBLIC_PORTAL_BASE_URL is invalid");url.pathname="/";url.search="";url.hash="";return url.toString()}
