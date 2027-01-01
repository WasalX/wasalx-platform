import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Header,
  Post,
  Req,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  messagingProviderDescriptor,
  ReserveMessagingConnection,
} from "@wasalx/core/messaging-providers";
import { webChatSessionPolicy } from "@wasalx/core/web-chat-session";
import { randomBytes } from "node:crypto";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import {
  adoptMessagingCredentials,
  stageMessagingCredentials,
} from "./messaging-credentials.js";
import { reserveMessagingConnection } from "./messaging-provisioning.js";
import { issueMessagingWebhookRoute } from "./messaging-webhook-routes.js";
import { Requires } from "./permission.guard.js";
import { SecretProvisioningService } from "./secret-provisioning.service.js";
import type { AuthenticatedRequest } from "./types.js";
import { WebhookSecretService } from "./webhook-secret.service.js";

// Existing sessions may lack branding. New frames require a public name.
const activation = webChatSessionPolicy
  .required({ publicBrand: true })
  .safeExtend({
    connectionId: ReserveMessagingConnection.shape.connectionId,
    expectedVersion: ReserveMessagingConnection.shape.expectedVersion,
  });

// The site's server and secret administrator share a fresh key for this
// staged connection. The browser cannot select its path or supply material.
async function siteSigningKey(
  reader: WebhookSecretService,
  reserved: Awaited<ReturnType<typeof reserveMessagingConnection>>,
) {
  const reference = `secret://tenants/${reserved.tenantId}/web-chat/${reserved.connectionId}/site-signing`;
  const unavailable = () =>
    new ServiceUnavailableException("Website signing key unavailable");
  let key: string;
  try {
    key = await reader.resolveHmac(reference, {
      kind: "exact",
      expectedReference: reference,
    });
  } catch {
    throw unavailable();
  }
  // The site and the visitor verifier use the UTF-8 encoding of this text.
  if (
    typeof key !== "string" ||
    key.length !== 43 ||
    Buffer.from(key, "base64url").toString("base64url") !== key
  )
    throw unavailable();
  return key;
}

@Controller("v1/messaging/connections/web-chat")
export class WebChatActivationController {
  constructor(
    private readonly db: DatabaseService,
    private readonly secrets: SecretProvisioningService,
    private readonly reader: WebhookSecretService,
  ) {}

  @Post("activate")
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  async activate(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const parsed = activation.safeParse(body);
    if (!parsed.success || (request.query && Object.keys(request.query).length))
      throw new BadRequestException("Invalid web chat setup");

    const { connectionId, expectedVersion, ...configuration } = parsed.data;
    // Bound the expanded JSON before consuming the stage. Migration 0288
    // limits the revision's jsonb text, including separator whitespace.
    if (Buffer.byteLength(JSON.stringify(configuration, null, 1)) > 65_536)
      throw new BadRequestException("Web chat configuration is too large");

    const { principal, id } = request;
    const { provider, channelType, capabilities } = messagingProviderDescriptor(
      {
        provider: "web-chat",
      },
    );
    const reserved = await reserveMessagingConnection(this.db, principal, id, {
      connectionId,
      expectedVersion,
      provider,
    });
    const reservation = {
      connectionId,
      provider,
      expectedVersion: reserved.version,
    };
    const { stageId } = await stageMessagingCredentials(
      this.db,
      this.secrets,
      principal,
      id,
      reservation,
      {
        primary: {
          hmacKey: configuration.allowAnonymous
            ? randomBytes(32).toString("base64url")
            : await siteSigningKey(this.reader, reserved),
        },
      },
    );

    let receipt:
      { connectionId: string; version: number; widgetId: string } | undefined;
    await adoptMessagingCredentials(
      this.db,
      principal,
      id,
      reservation,
      stageId,
      async (client, refs) => {
        // Adoption re-locks the original operator, catalog and empty reservation.
        // Publish the first revision and its route in that same transaction.
        const { rows } = await client.query<{
          revision_id: string;
          version: string;
        }>(
          `WITH revision AS (
             INSERT INTO messaging_connection_revisions
               (tenant_id,connection_id,revision_no,state,configuration,capability_snapshot,
                created_by,activated_at,published_at)
             VALUES ($1,$2,1,'ACTIVE',$3,$4,$5,now(),now()) RETURNING id
           )
           UPDATE messaging_connections c
              SET active_revision_id=revision.id, state='WORKING', secret_reference=$6,
                  provider_connection_id=c.id::text, provisioning_binding_sha256=NULL,
                  version=c.version+1, updated_at=now()
             FROM revision
            WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$7 AND c.state='PROVISIONING'
           RETURNING revision.id AS revision_id,c.version::text`,
          [
            principal.tenantId,
            connectionId,
            configuration,
            capabilities,
            principal.userId,
            refs.primary,
            reserved.version,
          ],
        );
        const active = rows[0];
        if (!active || active.version !== String(reserved.version + 1))
          throw new ConflictException("Web chat setup changed");
        const publication = {
          provider,
          channelType,
          revisionId: active.revision_id,
          connectionVersion: active.version,
        };
        const route = await issueMessagingWebhookRoute(client, {
          tenantId: principal.tenantId,
          connectionId,
          ...publication,
        });
        await appendAudit(client, principal, {
          action: "messaging.connection.activated",
          requestId: id,
          targetType: "messaging_connection",
          targetId: connectionId,
          newValue: publication,
        });
        // The public widget ID is a locator. Visitor proofs use a separate key.
        receipt = {
          connectionId,
          version: Number(active.version),
          widgetId: route.routeToken,
        };
      },
    );
    if (!receipt) throw new ConflictException("Web chat setup changed");
    return receipt;
  }
}
