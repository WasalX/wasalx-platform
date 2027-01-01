import { BadRequestException, Injectable } from "@nestjs/common";
import { isUUID } from "class-validator";
import { isDeepStrictEqual } from "node:util";
import {
  isMailboxOAuthClientId,
  mailboxOAuthProviders,
  type MailboxOAuthScope,
} from "./mailbox-oauth.js";
import {
  isNativeMailboxAddress,
  isNativeMailboxLookupId,
  mailboxOAuthCallback,
} from "./mailbox-oauth-target.js";
import { can } from "./rbac.js";
import type { Principal } from "./types.js";
import { WebhookSecretService } from "./webhook-secret.service.js";

type Provider = MailboxOAuthScope["provider"];
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// An OAuth profile is created inactive. It cannot include passwords, supply
// transports or convert an existing mailbox. Native still owns team access.
export function mailboxEnrollmentProvider(
  operation: string,
  input: Record<string, unknown>,
) {
  if (operation !== "MAILBOX_CREATE" && operation !== "MAILBOX_SAVE") return;
  const { config, operation_id } = input;
  const invalid = () => new BadRequestException("Invalid mailbox enrollment");
  if ("oauth_provider" in input || "oauth_providers" in input) throw invalid();
  if (!record(config) || !("oauth_provider" in config)) return;
  const { email, name, team_id, oauth_provider } = config;
  const provider = mailboxOAuthProviders.find(
    (value) => value === oauth_provider,
  );
  if (
    operation !== "MAILBOX_CREATE" ||
    !provider ||
    typeof operation_id !== "string" ||
    !isUUID(operation_id) ||
    !isNativeMailboxLookupId(team_id) ||
    !isNativeMailboxAddress(email) ||
    typeof name !== "string" ||
    !name.trim() ||
    [...name.trim()].length > 160 ||
    /\p{Cc}/u.test(name) ||
    !isDeepStrictEqual(input, {
      operation_id,
      config: { email, name, team_id, oauth_provider },
    })
  )
    throw invalid();
  return provider;
}

// Register only alongside the interactive callback and native access broker.
// Registration metadata confers no mailbox approval or access to credentials.
@Injectable()
export class MailboxOAuthEnrollment {
  constructor(private readonly secrets: WebhookSecretService) {}

  async registered(tenantId: string, instanceId: string, provider: Provider) {
    try {
      const redirectUri = mailboxOAuthCallback(provider);
      if (!redirectUri) return false;
      const row: unknown = JSON.parse(
        await this.secrets.resolveMailboxOAuthValue({
          tenantId,
          registration: provider,
        }),
      );
      if (!record(row)) return false;
      const { revision, clientId } = row;
      return (
        typeof revision === "string" &&
        isUUID(revision) &&
        isMailboxOAuthClientId(provider, clientId) &&
        isDeepStrictEqual(row, {
          schema: 1,
          approved: true,
          revision,
          tenantId,
          instanceId,
          provider,
          clientId,
          redirectUri,
        })
      );
    } catch {
      // Invalid origins, missing registrations and sidecar outages disable
      // only this provider. Never echo a record or exception to the operator.
      return false;
    }
  }
}

export function mailboxListProviders(page: unknown): Provider[] {
  if (!record(page) || page.can_create !== true) return [];
  const offered = page.oauth_providers;
  if (!Array.isArray(offered) || offered.length > mailboxOAuthProviders.length)
    return [];
  const providers = mailboxOAuthProviders.filter((id) => offered.includes(id));
  return providers.length === offered.length ? providers : [];
}

export async function mailboxListPage(
  result: unknown,
  principal: Principal,
  instanceId: string,
  enrollment?: MailboxOAuthEnrollment,
) {
  if (!record(result)) return result;
  const { items, next_cursor, can_create, mail_ready } = result;
  const page = { items, next_cursor, can_create, mail_ready };
  const offered = mailboxListProviders(result);
  const { role, sessionId, tenantId, userId } = principal;
  if (
    !enrollment ||
    !offered.length ||
    !Array.isArray(items) ||
    items.length > 100 ||
    (next_cursor !== null && !isNativeMailboxLookupId(next_cursor)) ||
    typeof mail_ready !== "boolean" ||
    !sessionId ||
    !isUUID(tenantId) ||
    !isUUID(instanceId) ||
    !isUUID(userId) ||
    !can(role, "ticket:read") ||
    !can(role, "ticket:write") ||
    !can(role, "settings:write")
  )
    return page;
  const ready = await Promise.all(
    offered.map((provider) =>
      enrollment.registered(tenantId, instanceId, provider),
    ),
  );
  const providers = offered.filter((_, index) => ready[index]);
  return providers.length ? { ...page, oauth_providers: providers } : page;
}
