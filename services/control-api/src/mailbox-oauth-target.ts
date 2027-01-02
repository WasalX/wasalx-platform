import { isDeepStrictEqual } from "node:util";
import { isUUID } from "class-validator";
import {
  isMailboxOAuthAddress,
  isMailboxOAuthClientId,
  mailboxOAuthProviders,
  mailboxOAuthConfiguration,
  mailboxOAuthOpaque,
  type MailboxOAuthScope,
} from "./mailbox-oauth.js";
import type { PortalWorkspaceController } from "./portal-workspace.controller.js";
import type { AuthenticatedRequest } from "./types.js";
import type { WebhookSecretService } from "./webhook-secret.service.js";

type Options = {
  request: AuthenticatedRequest;
  workspace: Pick<PortalWorkspaceController, "mailboxOAuthSource">;
  secrets: Pick<WebhookSecretService, "resolveMailboxOAuthValue">;
};

type ApprovalOptions = {
  tenantId: string;
  actorId: string;
  secrets: Options["secrets"];
  readSource: (
    mailboxId: string,
  ) => ReturnType<Options["workspace"]["mailboxOAuthSource"]>;
};

// Native IDs are decimal strings. A valid 16-digit ID can exceed Number.MAX_SAFE_INTEGER.
export type NativeMailboxLookupId = string & {
  readonly nativeMailboxLookupId: unique symbol;
};
export const isNativeMailboxLookupId = (
  value: unknown,
): value is NativeMailboxLookupId =>
  typeof value === "string" && /^[1-9][0-9]{0,15}$/u.test(value);

type NativeOAuthMailbox = {
  oauth_provider: MailboxOAuthScope["provider"];
  config: { email: string; team_id: NativeMailboxLookupId };
  version: string;
};
const nativeVersion = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function mailboxOAuthCallback(provider: MailboxOAuthScope["provider"]) {
  const base = process.env.PUBLIC_PORTAL_BASE_URL;
  if (!base) return null;
  const { origin, protocol } = new URL(base);
  if (protocol !== "https:" || (base !== origin && base !== origin + "/"))
    return null;
  return `${origin}/api/mailbox-oauth/${provider}/callback`;
}

export function isNativeMailboxAddress(value: unknown): value is string {
  return isMailboxOAuthAddress(value) && !/[<>]/u.test(value);
}

/** Only an explicit package-owned OAuth transport may trigger the team read. */
export function isNativeOAuthMailbox(
  mailbox: unknown,
  mailboxId: NativeMailboxLookupId,
): mailbox is NativeOAuthMailbox {
  if (
    !record(mailbox) ||
    mailbox.id !== mailboxId ||
    !nativeVersion(mailbox.version) ||
    mailbox.editable !== false ||
    mailbox.inbound_credential_configured !== false ||
    mailbox.outbound_credential_configured !== false ||
    !record(mailbox.config)
  )
    return false;

  const provider = mailbox.oauth_provider;
  const { email: mailboxAddress, team_id: teamId } = mailbox.config;
  return (
    mailboxOAuthProviders.some((value) => value === provider) &&
    isNativeMailboxAddress(mailboxAddress) &&
    isNativeMailboxLookupId(teamId)
  );
}

export function managedTeamVersion(
  team: unknown,
  teamId: NativeMailboxLookupId,
) {
  return record(team) &&
    team.id === teamId &&
    team.active === true &&
    team.can_manage === true &&
    nativeVersion(team.version)
    ? team.version
    : null;
}

async function authorizedTarget(
  { tenantId, actorId, readSource, secrets }: ApprovalOptions,
  mailboxId: string,
) {
  if (
    !isUUID(tenantId) ||
    !isUUID(actorId) ||
    !isNativeMailboxLookupId(mailboxId)
  )
    return null;

  // Preserve the signed workspace's authorization and reauthentication failures.
  const source = await readSource(mailboxId);
  if (!source) return null;
  const {
    instanceId,
    membershipRevision,
    teamId,
    mailboxVersion,
    mailboxAddress,
    provider,
    teamVersion,
  } = source;
  if (!isUUID(instanceId)) return null;

  try {
    const redirectUri = mailboxOAuthCallback(provider);
    if (!redirectUri) return null;
    const approval: unknown = JSON.parse(
      await secrets.resolveMailboxOAuthValue({
        tenantId,
        instanceId,
        mailboxId,
      }),
    );
    if (!record(approval)) return null;
    const { revision, clientId, accountId, directoryId } = approval;
    // The native version covers address, sender, team and both transports.
    // No caller-supplied secret references, redirects or account aliases.
    if (
      typeof revision !== "string" ||
      !isUUID(revision) ||
      !isMailboxOAuthClientId(provider, clientId) ||
      typeof accountId !== "string" ||
      typeof directoryId !== "string" ||
      !isDeepStrictEqual(approval, {
        schema: 1,
        approved: true,
        revision,
        tenantId,
        instanceId,
        mailboxId,
        teamId,
        mailboxVersion,
        provider,
        clientId,
        accountId,
        directoryId,
        redirectUri,
      })
    )
      return null;
    const { scope } = mailboxOAuthConfiguration({
      tenantId,
      actorId,
      mailboxId,
      provider,
      clientId,
      accountId,
      directoryId,
      mailboxAddress,
      redirectUri,
    });
    return Object.freeze({
      scope,
      instanceId,
      teamId,
      membershipRevision,
      configurationRevision: `${mailboxVersion}:${teamVersion}:${revision}`,
    });
  } catch {
    // Invalid records and sidecar errors must not expose identifiers or provider material.
    return null;
  }
}

export function mailboxOAuthTargets({ request, workspace, secrets }: Options) {
  return approvedMailboxOAuthTargets({
    get tenantId() {
      return request.principal.tenantId;
    },
    get actorId() {
      return request.principal.userId;
    },
    secrets,
    readSource: (id) => workspace.mailboxOAuthSource(request, id),
  });
}

/** Pin the first successful read per request. Each caller must supply a fresh
 * authorized native read, including the applied membership and team version. */
export function approvedMailboxOAuthTargets(options: ApprovalOptions) {
  let initial: Awaited<ReturnType<typeof authorizedTarget>> = null;
  async function resolveTarget(mailboxId: string) {
    const current = await authorizedTarget(options, mailboxId);
    if (!current) return null;
    initial ??= current;
    return isDeepStrictEqual(initial, current) ? current : null;
  }
  async function clientSecret(scope: MailboxOAuthScope) {
    if (
      initial &&
      isDeepStrictEqual(initial.scope, scope) &&
      (await resolveTarget(initial.scope.mailboxId))
    ) {
      const { tenantId, provider, clientId } = initial.scope;
      try {
        const value = await options.secrets.resolveMailboxOAuthValue({
          tenantId,
          provider,
          clientId,
        });
        if (mailboxOAuthOpaque(value, 4096) && value.length >= 16) return value;
      } catch {
        // The OAuth boundary reports one safe outcome for all secret failures.
      }
    }
    throw new Error("Mailbox client credentials are unavailable");
  }
  return { resolveTarget, clientSecret };
}
