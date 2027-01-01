import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Header,
  Optional,
  Post,
  Req,
  ServiceUnavailableException,
} from "@nestjs/common";
import { messagingProviderDescriptor } from "@wasalx/core/messaging-providers";
import { SMS_PROVIDER_IDS } from "@wasalx/core/sms";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import {
  adoptMessagingCredentials,
  stageMessagingCredentials,
} from "./messaging-credentials.js";
import { reserveMessagingConnection } from "./messaging-provisioning.js";
import {
  preissueMessagingWebhookRoute,
  requiresRouteProof,
} from "./messaging-route-preissuance.js";
import {
  inspectMessagingWebhookRoute,
  issueMessagingWebhookRoute,
  type MessagingWebhookBinding,
  type MessagingWebhookContext,
} from "./messaging-webhook-routes.js";
import { Requires } from "./permission.guard.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { SecretProvisioningService } from "./secret-provisioning.service.js";
import type { AuthenticatedRequest } from "./types.js";
import { sha256Hex } from "./webhook-security.js";
import { WebhookSecretService } from "./webhook-secret.service.js";

type Provider = (typeof SMS_PROVIDER_IDS)[keyof typeof SMS_PROVIDER_IDS];
type Selection = {
  provider: Provider;
  connectionId: string;
  expectedVersion: number;
};
type Actor = { tenantId: string; actorId: string };
type Receipt = {
  connectionId: string;
  provider: Provider;
  version: number;
  channelType: "SMS";
  state: "PROVISIONING";
};
type Scope = Readonly<Actor & Receipt>;
type Verification = [scope: Scope, settings: object, credentials: object];
type Verifier = {
  verifySender(...input: Verification): Promise<object | null>;
  recheckForAdoption(...input: Verification): Promise<boolean>;
};
type Preissued = Awaited<
  ReturnType<typeof preissueMessagingWebhookRoute<Provider>>
>;

// Server-only connector ports. Leave unregistered until the control API ships
// the staging and verification modules and can securely hand off callbacks.
export abstract class SmsActivationRuntime {
  abstract ready(tenantId: string, provider: Provider): Promise<boolean>;
  abstract smsSenderVerifier(secrets: WebhookSecretService): Verifier;
  abstract stageSmsConnection(
    dependencies: {
      reserve(input: Selection): Promise<unknown>;
      verifySender: Verifier["verifySender"];
      preissueRoute(scope: Scope): Promise<Preissued>;
      stageCredentials(
        input: Selection,
        material: unknown,
      ): Promise<{ stageId: string; version: number }>;
    },
    actor: Actor,
    input: unknown,
  ): Promise<
    Readonly<
      Receipt & {
        stageId: string;
        configuration: object;
        routeTokenHash?: string;
      }
    >
  >;

  // SQL only. Verify callback readiness and retain the protected one-time
  // registration in this transaction. Never send or log the token here.
  abstract bindCallback(
    client: PoolClient,
    registration: Readonly<{
      context: MessagingWebhookContext;
      actorId: string;
      stageId: string;
      routeToken: string;
    }>,
  ): Promise<boolean>;
}

const unavailable = () =>
  new ServiceUnavailableException("SMS activation unavailable");
const conflict = () =>
  new ConflictException("SMS setup changed or is unavailable");

// Staging hides credential fields from spreads and JSON. Compare own data
// properties against the exact immutable payload passed to the shared writer.
function matchesPrimary(
  value: unknown,
  credentials: object,
  preissued?: Preissued,
) {
  if (!value || typeof value !== "object") return false;
  const keys = Reflect.ownKeys(credentials);
  if (Reflect.ownKeys(value).length !== keys.length + (preissued ? 1 : 0))
    return false;
  if (
    Object.getOwnPropertyDescriptor(value, "routeToken")?.value !==
    preissued?.routeToken
  )
    return false;
  return keys.every((key) => {
    const expected = Object.getOwnPropertyDescriptor(credentials, key)?.value;
    return (
      typeof expected === "string" &&
      expected === Object.getOwnPropertyDescriptor(value, key)?.value
    );
  });
}

async function publishRevision(
  locked: PoolClient,
  scope: Scope,
  staged: Awaited<ReturnType<SmsActivationRuntime["stageSmsConnection"]>>,
  reference: string,
) {
  const { tenantId, connectionId, actorId, version, provider } = scope;
  const { configuration, stageId } = staged;
  const { capabilities } = messagingProviderDescriptor({ provider });
  // The shared reservation locks an empty parent, its actor, membership
  // and catalog. Publish exactly the connector's frozen projection.
  const result = await locked.query<{
    revision_id: string;
    version: string;
  }>(
    `WITH revision AS (
       INSERT INTO messaging_connection_revisions
         (tenant_id,connection_id,revision_no,state,configuration,capability_snapshot,
          created_by,activated_at,published_at)
       SELECT $1,$2,1,'ACTIVE',$3,$4,$5,now(),now()
        WHERE NOT EXISTS (SELECT FROM privacy_jobs WHERE tenant_id=$1
          AND job_type='DELETE' AND state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
       RETURNING id
     )
     UPDATE messaging_connections c
        SET active_revision_id=revision.id,state='WORKING',secret_reference=$6,
            provisioning_binding_sha256=NULL,version=c.version+1,updated_at=now()
       FROM revision
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$7 AND c.state='PROVISIONING'
     RETURNING revision.id AS revision_id,c.version::text`,
    [
      tenantId,
      connectionId,
      { ...configuration, stageId },
      capabilities,
      actorId,
      reference,
      version,
    ],
  );
  const active = result.rows[0];
  if (!active || active.version !== String(version + 1)) throw conflict();
  return active.revision_id;
}

async function bindRegistration(
  client: PoolClient,
  runtime: SmsActivationRuntime,
  binding: MessagingWebhookBinding,
  actorId: string,
  stageId: string,
  preissued?: Preissued,
) {
  // Adoption itself publishes Twilio's preissued route. A new token here
  // would leave the provider and the stored primary pointing elsewhere.
  const registration =
    preissued ?? (await issueMessagingWebhookRoute(client, binding));
  const route =
    "context" in registration
      ? registration
      : await inspectMessagingWebhookRoute(client, binding);
  if (!route) throw conflict();
  Object.freeze(route.context);
  const callback = Object.defineProperty(
    { context: route.context, actorId, stageId },
    "routeToken",
    { value: registration.routeToken },
  ) as Parameters<SmsActivationRuntime["bindCallback"]>[1];
  if ((await runtime.bindCallback(client, Object.freeze(callback))) !== true)
    throw conflict();
  const current = await inspectMessagingWebhookRoute(client, binding);
  if (
    !current ||
    current.context.routeId !== route.context.routeId ||
    current.context.routeVersion !== route.context.routeVersion ||
    current.routeTokenHash !== (await sha256Hex(registration.routeToken))
  )
    throw conflict();
}

@Controller("v1/messaging/connections/sms")
export class SmsActivationController {
  constructor(
    private readonly db: DatabaseService,
    private readonly writer: SecretProvisioningService,
    private readonly secrets: WebhookSecretService,
    @Optional() private readonly runtime?: SmsActivationRuntime,
  ) {}

  @Post("activate")
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  async activate(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    if (request.query && Object.keys(request.query).length)
      throw new BadRequestException("Invalid SMS setup");
    const { runtime, db, writer } = this;
    if (!runtime || typeof runtime.bindCallback !== "function")
      throw unavailable();
    const { id: requestId, principal } = request;
    const actor = Object.freeze({
      ...principal,
      authenticationMethods: principal.authenticationMethods?.slice(),
    });
    const { tenantId, userId: actorId } = actor;
    const owner = { tenantId, actorId };
    let denied:
      | ForbiddenException
      | ConflictException
      | ServiceUnavailableException
      | undefined;
    let verified: Verification | undefined;
    let preissued: Preissued | undefined;
    let written: string | undefined;
    try {
      const verifier = runtime.smsSenderVerifier(this.secrets);
      if (
        typeof verifier?.recheckForAdoption !== "function" ||
        typeof verifier.verifySender !== "function"
      )
        throw unavailable();
      const staged = await runtime.stageSmsConnection(
        {
          reserve: async (selection) => {
            // A disabled provider must not consume the single-use reservation.
            if ((await runtime.ready(tenantId, selection.provider)) !== true) {
              denied = unavailable();
              throw denied;
            }
            try {
              return await reserveMessagingConnection(
                db,
                actor,
                requestId,
                selection,
              );
            } catch (error) {
              if (
                error instanceof ForbiddenException ||
                error instanceof ConflictException
              )
                denied = error;
              throw error;
            }
          },
          verifySender: async (...input) => {
            const evidence = await verifier.verifySender(...input);
            if (evidence) verified = input;
            return evidence;
          },
          preissueRoute: async (scope) => {
            preissued = await preissueMessagingWebhookRoute(
              db,
              actor,
              requestId,
              scope,
            );
            return preissued;
          },
          stageCredentials: (selection, material) =>
            stageMessagingCredentials(
              db,
              {
                async storeMessagingCredential(reference, ...args) {
                  if (
                    written ||
                    !verified ||
                    !matchesPrimary(args[0], verified[2], preissued)
                  )
                    throw conflict();
                  written = reference;
                  await writer.storeMessagingCredential(reference, ...args);
                },
              },
              actor,
              requestId,
              selection,
              material,
            ),
        },
        owner,
        body,
      );

      const { provider, connectionId, version, stageId, routeTokenHash } =
        staged;
      const { channelType } = messagingProviderDescriptor({
        provider,
      });
      if (
        !verified ||
        !written ||
        channelType !== "SMS" ||
        requiresRouteProof(provider) !== Boolean(preissued) ||
        routeTokenHash !== preissued?.routeTokenHash
      )
        throw conflict();
      const [scope, settings, credentials] = verified;
      if (
        scope.tenantId !== tenantId ||
        scope.actorId !== actorId ||
        scope.connectionId !== connectionId ||
        scope.version !== version ||
        scope.provider !== provider
      )
        throw conflict();

      // Keep the adopter SQL-only. Its locks cover route readback and the final
      // uncached approval read, even after a wait on a conflicting publication.
      return await db.withTenant(tenantId, async (client) => {
        const tx: Pick<DatabaseService, "withTenant"> = {
          async withTenant(tenant, operation) {
            if (tenant !== tenantId || client.getTransactionStatus() !== "T")
              throw conflict();
            return operation(client);
          },
        };
        let revisionId: string | undefined;
        await adoptMessagingCredentials(
          tx,
          actor,
          requestId,
          { provider, connectionId, expectedVersion: version },
          stageId,
          async (locked, refs) => {
            if (refs.primary !== written || Object.keys(refs).length !== 1)
              throw conflict();
            revisionId = await publishRevision(
              locked,
              scope,
              staged,
              refs.primary,
            );
          },
          routeTokenHash,
        );
        if (!revisionId) throw conflict();
        const publication = {
          provider,
          channelType,
          revisionId,
          connectionVersion: String(version + 1),
        };
        const binding = { tenantId, connectionId, ...publication };
        await bindRegistration(
          client,
          runtime,
          binding,
          actorId,
          stageId,
          preissued,
        );
        await appendAudit(client, actor, {
          action: "messaging.connection.activated",
          targetType: "messaging_connection",
          targetId: connectionId,
          requestId,
          newValue: publication,
        });
        if (
          (await verifier.recheckForAdoption(scope, settings, credentials)) !==
          true
        )
          throw conflict();
        await requirePrivilegedAuthentication(client, actor, "activating SMS");
        return { connectionId, version: version + 1, state: "ACTIVE" as const };
      });
    } catch (error) {
      if (denied) throw denied;
      if (error instanceof ForbiddenException) throw new ForbiddenException();
      if (error instanceof ConflictException) throw conflict();
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : undefined;
      if (code === "SMS_SETUP_INVALID")
        throw new BadRequestException("Invalid SMS setup");
      if (code === "SMS_SENDER_UNVERIFIED") throw conflict();
      throw unavailable();
    }
  }
}
