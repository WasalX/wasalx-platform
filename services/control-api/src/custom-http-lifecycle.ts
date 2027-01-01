import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { isUUID } from "class-validator";
import { isDeepStrictEqual } from "node:util";
import type { ChannelCapabilitiesInput } from "@wasalx/core/messaging-contract";
import { appendAudit } from "./audit.js";
import {
  authFields,
  parseCustomHttpConfiguration,
  primaryReference,
  type CredentialField,
} from "./custom-http-configuration.js";
import type {
  CustomHttpBinding,
  CustomHttpConfiguration,
} from "@wasalx/core/custom-http";
import type { DatabaseService } from "./database.service.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { can, isTenantRole } from "./rbac.js";
import type { Principal } from "./types.js";

type Target = { connectionId: string; expectedVersion: number };
type Draft = Target & {
  configuration: CustomHttpBinding;
};
export type CustomHttpChange = Target &
  (
    | (Draft & { action: "draft" })
    | { action: "publish" | "activate"; revisionId: string }
    | { action: "rollback"; revisionId: string }
    | { action: "pause" }
    | { action: "rotate"; field: CredentialField; reference: string }
  );
type Connection = {
  state: "PROVISIONING" | "WORKING" | "PAUSED";
  active_revision_id: string | null;
  channel_key: string;
  version: string;
};
type Revision = {
  id: string;
  state: "DRAFT" | "RETIRED" | "ACTIVE";
  published: boolean;
  configuration: unknown;
  capability_snapshot: unknown;
  revision_no: string;
};
type Database = Pick<DatabaseService, "withTenant">;

function conflict(): never {
  throw new ConflictException("Provider version or revision state changed");
}

function snapshot({
  definition: { capabilities },
}: CustomHttpConfiguration): ChannelCapabilitiesInput {
  // The delivery outbox accepts the original ten-field capability projection.
  return {
    text: capabilities.sendText,
    media: capabilities.media,
    groups: capabilities.groups,
    direct: true,
    choices: "NONE",
    location: false,
    templates: false,
    flows: false,
    reactions: false,
    customerServiceWindowSeconds: null,
  };
}

/** Generic onboarding owns the connection, adapter and hashed, paused route. */
export function createCustomHttpDraft(
  db: Database,
  principal: Principal,
  requestId: string,
  input: Draft,
) {
  return changeCustomHttpProvider(db, principal, requestId, {
    ...input,
    action: "create",
  });
}

export async function changeCustomHttpProvider(
  db: Database,
  principal: Principal,
  requestId: string,
  input: CustomHttpChange | (Draft & { action: "create" }),
) {
  const { tenantId, userId } = principal;
  const { connectionId, expectedVersion, action } = input;
  if (!isTenantRole(principal.role) || !can(principal.role, "connection:write"))
    throw new ForbiddenException();
  if (
    !isUUID(connectionId) ||
    connectionId !== connectionId.toLowerCase() ||
    (action === "rollback" && !isUUID(input.revisionId))
  )
    throw new BadRequestException("Invalid provider identifier");
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion === Number.MAX_SAFE_INTEGER
  )
    conflict();
  return db.withTenant(tenantId, async (client) => {
    await requirePrivilegedAuthentication(
      client,
      principal,
      "changing a custom messaging provider",
    );
    const args = [tenantId, connectionId];
    const connection = (
      await client.query<Connection>(
        `
      SELECT c.state,c.active_revision_id,c.version,t.channel_key
        FROM messaging_connections c
        JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
        JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.id=a.channel_type_id
       WHERE c.tenant_id=$1 AND c.id=$2 AND c.legacy_connection_id IS NULL
         AND a.provider_key='custom_http' AND a.state='ACTIVE' AND t.state='ACTIVE'
         AND c.state IN ('PROVISIONING','WORKING','PAUSED')
       FOR UPDATE OF c FOR SHARE OF a,t`,
        args,
      )
    ).rows[0];
    if (!connection) throw new NotFoundException();
    if (
      Number(connection.version) !== expectedVersion ||
      (connection.state === "PROVISIONING") !== !connection.active_revision_id
    )
      conflict();

    const activeId = connection.active_revision_id;
    // Lock at most three revisions in a consistent order: latest, active and rollback target.
    const { rows } = await client.query<Revision>(
      `
      SELECT id,state,revision_no,configuration,capability_snapshot,published_at IS NOT NULL AS published
        FROM messaging_connection_revisions WHERE tenant_id=$1 AND connection_id=$2
         AND (id IN ($3,$4) OR revision_no=(
           SELECT max(revision_no) FROM messaging_connection_revisions WHERE tenant_id=$1 AND connection_id=$2))
       ORDER BY revision_no DESC FOR UPDATE`,
      [...args, activeId, action === "rollback" ? input.revisionId : null],
    );
    const latest = rows[0];
    const parse = (value: unknown) => {
      const config = parseCustomHttpConfiguration(
        tenantId,
        connectionId,
        value,
      );
      if (config.definition.channelKind !== connection.channel_key) conflict();
      return config;
    };
    function load(id: string, state: Revision["state"], published = true) {
      const row = rows.find((row) => row.id === id);
      if (!row || row.state !== state || row.published !== published)
        conflict();
      const config = parse(row.configuration);
      if (!isDeepStrictEqual(row.capability_snapshot, snapshot(config)))
        conflict();
      return config;
    }
    async function append(config: CustomHttpConfiguration, published: boolean) {
      const last = latest?.revision_no ?? "0";
      const inserted = await client.query<{ id: string }>(
        `
        INSERT INTO messaging_connection_revisions
          (tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by,published_at)
        SELECT $1,$2,$3::bigint+1,$4::jsonb,$5,$6,CASE WHEN $7 THEN now() END
        WHERE octet_length($4::jsonb::text)<=65536 RETURNING id`,
        [...args, last, config, snapshot(config), userId, published],
      );
      if (!inserted.rowCount)
        throw new BadRequestException(
          "Provider configuration exceeds the storage limit",
        );
      return inserted.rows[0].id;
    }

    let state = connection.state;
    let revisionId = activeId;
    let nextActive = activeId;
    let binding: CustomHttpConfiguration | undefined;
    switch (action) {
      case "create":
      case "draft": {
        if (action === "create" ? latest || activeId : !latest) conflict();
        const config = parse({ schemaVersion: 1, ...input.configuration });
        if (activeId) {
          const active = load(activeId, "ACTIVE").definition;
          const next = config.definition;
          // Changing the destination must never forward a previously bound key to another host.
          const changedOrigin =
            new URL(next.outbound.url).origin !==
            new URL(active.outbound.url).origin;
          const changedIssuer = next.auth.tokenUrl !== active.auth.tokenUrl;
          if (
            (changedOrigin || changedIssuer) &&
            authFields.some(
              (field) =>
                active.auth[field] && active.auth[field] === next.auth[field],
            )
          )
            conflict();
        }
        revisionId = await append(config, false);
        if (!activeId) binding = config;
        break;
      }
      case "publish":
        if (latest?.id !== input.revisionId) conflict();
        load(input.revisionId, "DRAFT", false);
        revisionId = latest.id;
        await client.query(
          "UPDATE messaging_connection_revisions SET published_at=now() WHERE tenant_id=$1 AND connection_id=$2 AND id=$3",
          [...args, revisionId],
        );
        break;
      case "activate":
        if (input.revisionId === activeId && state === "PAUSED") {
          binding = load(activeId, "ACTIVE");
        } else {
          if (!latest || latest.id !== input.revisionId) conflict();
          binding = load(latest.id, "DRAFT");
          nextActive = revisionId = latest.id;
        }
        state = "WORKING";
        break;
      case "pause":
        if (!activeId || state !== "WORKING") conflict();
        state = "PAUSED";
        break;
      case "rollback":
      case "rotate": {
        if (!activeId || state === "PROVISIONING") conflict();
        const current = load(activeId, "ACTIVE");
        if (action === "rollback") {
          const previous = load(input.revisionId, "RETIRED");
          // Never resurrect a superseded credential or send one to a different origin.
          if (
            previous.definition.auth.scheme !==
              current.definition.auth.scheme ||
            new URL(previous.definition.outbound.url).origin !==
              new URL(current.definition.outbound.url).origin
          )
            conflict();
          previous.definition.auth = current.definition.auth;
          previous.webhookSecretRef = current.webhookSecretRef;
          binding = parse(previous);
        } else {
          if (input.field === "webhook") {
            if (input.reference === current.webhookSecretRef) conflict();
            current.webhookSecretRef = input.reference;
          } else {
            const auth = current.definition.auth;
            if (
              !authFields.includes(input.field) ||
              !auth[input.field] ||
              auth[input.field] === input.reference
            )
              conflict();
            auth[input.field] = input.reference;
          }
          binding = parse(current);
        }
        nextActive = revisionId = await append(binding, true);
        break;
      }
      default:
        throw new BadRequestException("Invalid provider action");
    }
    const reference = binding ? primaryReference(binding) : null;
    const changed = await client.query<{ version: string }>(
      `
      UPDATE messaging_connections SET version=version+1,updated_at=now(),state=$3,active_revision_id=$4,
             secret_reference=coalesce($5,secret_reference)
       WHERE tenant_id=$1 AND id=$2 AND version=$6 RETURNING version`,
      [...args, state, nextActive, reference, expectedVersion],
    );
    if (!changed.rowCount) conflict();
    if (nextActive && nextActive !== activeId) {
      if (activeId) await transition(activeId, "RETIRED");
      await transition(nextActive, "ACTIVE");
    }
    async function transition(id: string, state: "ACTIVE" | "RETIRED") {
      const updated = await client.query(
        `
        UPDATE messaging_connection_revisions SET state=$4,activated_at=CASE WHEN $4='ACTIVE' THEN now() END
         WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND state=$5 AND published_at IS NOT NULL`,
        [...args, id, state, state === "ACTIVE" ? "DRAFT" : "ACTIVE"],
      );
      if (!updated.rowCount) conflict();
    }
    if (action === "pause" || (binding && nextActive)) {
      const routes = await client.query<{ id: string; state: string }>(
        `
        SELECT id,state FROM messaging_webhook_routes WHERE tenant_id=$1 AND connection_id=$2
          AND state<>'REVOKED' LIMIT 2 FOR UPDATE`,
        args,
      );
      if (
        routes.rowCount !== 1 ||
        routes.rows[0].state !==
          (connection.state === "WORKING" ? "ACTIVE" : "PAUSED")
      )
        conflict();
      await client.query(
        `
        UPDATE messaging_webhook_routes SET version=version+1,updated_at=now(),state=$3,provider_path=coalesce($4,provider_path)
         WHERE tenant_id=$1 AND connection_id=$2 AND id=$5`,
        [
          ...args,
          state === "WORKING" ? "ACTIVE" : "PAUSED",
          binding?.definition.inbound.path ?? null,
          routes.rows[0].id,
        ],
      );
    }
    const result = {
      connectionId,
      version: Number(changed.rows[0].version),
      state,
      revisionId,
      activeRevisionId: nextActive,
    };
    await appendAudit(client, principal, {
      action: `custom_http.${action}`,
      targetType: "messaging_connection",
      targetId: connectionId,
      requestId,
      previousValue: {
        version: expectedVersion,
        state: connection.state,
        activeRevisionId: activeId,
      },
      newValue: result,
    });
    return result;
  });
}
