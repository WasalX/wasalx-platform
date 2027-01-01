import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isUUID } from "class-validator";
import {
  cancelResponseBody,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "@wasalx/core/http-pool";
import type { DatabaseService } from "./database.service.js";
import {
  isNativeMailboxLookupId as nativeId,
  managedTeamVersion,
  type NativeMailboxLookupId,
} from "./mailbox-oauth-target.js";
import {
  isMailboxOAuthAddress,
  type MailboxOAuthScope,
} from "./mailbox-oauth.js";
import { can, type TenantRole } from "./rbac.js";
import type { ZammadClaims } from "./service-auth.service.js";
import type { ZammadServiceSecretService } from "./zammad-service-secret.service.js";

const path = "/api/v1/wasalx/mailbox-oauth/target";
const purpose = "wasalx.mailbox-oauth-target.v1";
const unavailable = () => new Error("Mailbox access unavailable");

type Binding = {
  tenant_id: string;
  instance_id: string;
  mailbox_id: NativeMailboxLookupId;
  team_id: NativeMailboxLookupId;
  configuration_revision: string;
  mailbox_address: string;
  provider: MailboxOAuthScope["provider"];
  protocol: "imap" | "smtp";
};

export function mailboxBinding(
  bytes: Uint8Array,
  claims: ZammadClaims,
): Binding {
  const value = JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
  if (
    !value ||
    Object.keys(value).length !== 8 ||
    value.tenant_id !== claims.tenantId ||
    value.instance_id !== claims.instanceId ||
    !nativeId(value.mailbox_id) ||
    !nativeId(value.team_id) ||
    typeof value.configuration_revision !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.configuration_revision) ||
    !isMailboxOAuthAddress(value.mailbox_address) ||
    /[<>]/u.test(value.mailbox_address) ||
    (value.protocol !== "imap" && value.protocol !== "smtp") ||
    (value.provider !== "google_workspace" &&
      value.provider !== "microsoft_365")
  )
    throw unavailable();
  return Object.freeze(value);
}

type Slot = {
  actor_id: string;
  native_user_id: string;
  revision: string;
  role: TenantRole;
  base_url: string;
  service_secret_reference: string;
  grant_id: string;
  generation: number;
  connection_operation_days: number;
  retain_until: Date;
};

// Resolve the original grant owner. A service assertion cannot nominate an operator.
export async function mailboxSlot(
  database: DatabaseService,
  { tenantId, instanceId }: ZammadClaims,
  mailboxId: string,
) {
  const [slot] = await database.rows<Slot>(
    tenantId,
    `SELECT g.actor_id,g.grant_id,g.generation,g.retain_until,r.connection_operation_days,
            z.base_url,z.service_secret_reference,p.native_user_id,p.revision,p.role
       FROM mailbox_oauth_grants g
       JOIN retention_policies r ON r.tenant_id=g.tenant_id
       JOIN zammad_instances z ON z.tenant_id=g.tenant_id AND z.id=g.instance_id
       JOIN tenant_settings s ON s.tenant_id=g.tenant_id
       JOIN native_membership_projections p ON p.tenant_id=g.tenant_id
         AND p.zammad_instance_id=g.instance_id AND p.user_id=g.actor_id
      WHERE g.tenant_id=$1 AND g.instance_id=$2 AND g.mailbox_id=$3
        AND g.retain_until>clock_timestamp() AND g.sealed_grant IS NOT NULL
        AND z.state='WORKING' AND s.native_membership_sync_enabled
        AND p.member_state='ACTIVE' AND p.sync_state='READY' AND p.revision=p.applied_revision
        AND (p.requested_native_user_id IS NULL OR p.requested_native_user_id=p.native_user_id)
        AND app.lock_current_operator_principal(p.user_id,p.oidc_subject,p.email,p.role)=p.role
        AND app.lock_current_working_zammad_instance(z.id)
        AND app.lock_current_active_tenant_for_event_admission()`,
    [tenantId, instanceId, mailboxId],
  );
  if (
    !slot ||
    !isUUID(slot.actor_id) ||
    !isUUID(slot.grant_id) ||
    !Number.isSafeInteger(slot.generation) ||
    slot.generation < 1 ||
    !nativeId(slot.native_user_id) ||
    !Number.isSafeInteger(Number(slot.revision)) ||
    Number(slot.revision) < 1 ||
    !can(slot.role, "settings:write") ||
    !can(slot.role, "ticket:write") ||
    !Number.isSafeInteger(slot.connection_operation_days) ||
    slot.connection_operation_days < 1 ||
    slot.connection_operation_days > 3650 ||
    !(slot.retain_until.getTime() > Date.now())
  )
    throw unavailable();
  return slot;
}

/** Independent signed read. Send only the selection and the applied grant
 * owner, so the native service must reconstruct the actual channel binding. */
export async function readMailboxTarget(
  secrets: ZammadServiceSecretService,
  slot: Slot,
  binding: Binding,
  expiresAt: number,
) {
  const { tenant_id, instance_id, mailbox_id, protocol } = binding;
  const actor = {
    user_id: slot.actor_id,
    native_user_id: slot.native_user_id,
    revision: Number(slot.revision),
  };
  const target = new URL(path, slot.base_url);
  if (target.username || target.password || target.protocol !== "https:")
    throw unavailable();
  const { apiToken, jwtSecret } = await secrets.resolveCredentials(
    slot.service_secret_reference,
    { tenantId: tenant_id, instanceId: instance_id },
  );
  const now = Date.now();
  if (now >= expiresAt) throw unavailable();
  const body = JSON.stringify({
    purpose,
    tenant_id,
    instance_id,
    actor,
    mailbox_id,
    protocol,
  });
  const timestamp = String(Math.floor(now / 1000));
  const signature = createHmac("sha256", jwtSecret)
    .update(`${purpose}\nPOST\n${path}\n${timestamp}\n${body}`)
    .digest("hex");
  const signal = AbortSignal.timeout(Math.min(8000, expiresAt - now));
  const response = await fetch(target, {
    method: "POST",
    body,
    signal,
    redirect: "error",
    cache: "no-store",
    headers: {
      authorization: `Token token=${apiToken}`,
      "content-type": "application/json",
      "x-wasalx-timestamp": timestamp,
      "x-wasalx-signature": signature,
    },
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    !/^application\/json(?:\s*;|$)/iu.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    cancelResponseBody(response);
    throw unavailable();
  }
  const bytes = await readBoundedBytes(response, 4096, unavailable, signal);
  const result = JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
  const teamId = binding.team_id;
  const teamVersion = managedTeamVersion(result?.team, teamId);
  const team = {
    id: teamId,
    version: teamVersion,
    active: true,
    can_manage: true,
  };
  if (
    Date.now() >= expiresAt ||
    !teamVersion ||
    !isDeepStrictEqual(result, { binding, actor, team })
  )
    throw unavailable();
  return {
    instanceId: instance_id,
    membershipRevision: actor.revision,
    teamVersion,
    teamId,
    mailboxVersion: binding.configuration_revision,
    mailboxAddress: binding.mailbox_address,
    provider: binding.provider,
  };
}
