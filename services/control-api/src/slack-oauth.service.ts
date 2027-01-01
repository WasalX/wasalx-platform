import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  MessagingConnectionVersion,
  SlackIdentitySchema,
  SlackOAuthCallbackRequest,
} from "@wasalx/core/messaging-providers";
import { isUUID } from "class-validator";
import type { PoolClient } from "pg";
import { DatabaseService } from "./database.service.js";
import { bindSlackOAuthAttempts } from "./messaging-oauth-attempts.js";
import { reserveMessagingProviderIdentity } from "./messaging-provider-identity.js";
import { reserveMessagingConnection } from "./messaging-provisioning.js";
import { requireSetupPermission } from "./messaging-setup.js";
import type { Principal } from "./types.js";

export const SLACK_OAUTH = Symbol("slack-oauth");
type Attempts = Awaited<ReturnType<typeof bindSlackOAuthAttempts>>;
type Identity = ReturnType<typeof SlackIdentitySchema.parse>;
type Material = { primary: { accessToken: string } };
type Stage = Readonly<{ stageId: string; version: number }>;
type Recovery = Stage &
  Identity &
  Readonly<{
    tenantId: string;
    actorId: string;
    connectionId: string;
    claimId: string;
  }>;

// Only the staging surface of loadSlackApps().oauth. Keep connector-worker
// imports and direct provisioning out of Control's runtime dependency graph.
type Hooks = Pick<Attempts, "issue" | "consume"> & {
  secrets: {
    resolveHmac(
      reference: string,
      owner: { kind: "exact"; expectedReference: string },
    ): Promise<string>;
  };
  stage(
    installation: Identity,
    credentials: Material,
  ): Promise<{ stageId: string }>;
};
type Apps = {
  oauth(
    appId: string,
    deps: Hooks,
  ): {
    start(context: Attempts["context"]): Promise<{ authorizationUrl: string }>;
    completeAndStage(
      context: Attempts["context"],
      callback: URLSearchParams,
    ): Promise<Identity & { stageId: string }>;
  };
};

export type SlackOAuthLifecycle = {
  // Synchronous, immutable server snapshot. Replace apps on config reload.
  registration(
    tenantId: string,
    connectionId: string,
  ): { apps: Apps; appId: string };
  secrets: Hooks["secrets"];
  // stageMessagingCredentials with db and writer bound. Must re-lock the
  // reservation and commit WRITING + bind before any sidecar request.
  stageCredentials(
    actor: Principal,
    requestId: string,
    reservation: Readonly<{
      provider: "slack";
      connectionId: string;
      expectedVersion: number;
    }>,
    material: Material,
    bind: (client: PoolClient, stage: Stage) => Promise<void>,
  ): Promise<Stage>;
  // SQL only, in the same transaction. Persist the exact recovery binding.
  retain(client: PoolClient, binding: Recovery): Promise<true>;
};

const unavailable = () => new ConflictException("Slack setup unavailable");
const disabled = async (): Promise<never> => {
  throw unavailable();
};

async function stageVerifiedInstallation(
  lifecycle: SlackOAuthLifecycle,
  actor: Principal,
  requestId: string,
  binding: Attempts["binding"],
  identity: Identity,
  material: Material,
  current: () => void,
) {
  const { tenantId, connectionId } = binding;
  const version = Number(binding.connectionVersion);
  const provider = "slack";
  let retained: Recovery | undefined;
  const receipt = await lifecycle.stageCredentials(
    actor,
    requestId,
    { connectionId, expectedVersion: version, provider },
    material,
    async (client, stage) => {
      current();
      if (retained || stage.version !== version || !isUUID(stage.stageId, "4"))
        throw unavailable();
      const claim = await reserveMessagingProviderIdentity(
        client,
        binding,
        { provider, appId: identity.appId, teamId: identity.teamId },
        { action: "BIND" },
      );
      if (claim.status !== "STARTED" || !isUUID(claim.claimId, "4"))
        throw unavailable();
      const recovery = Object.freeze({
        tenantId,
        actorId: actor.userId,
        connectionId,
        ...identity,
        stageId: stage.stageId,
        version: stage.version,
        claimId: claim.claimId,
      });
      if ((await lifecycle.retain(client, recovery)) !== true)
        throw unavailable();
      current();
      retained = recovery;
    },
  );
  if (
    !retained ||
    receipt.stageId !== retained.stageId ||
    receipt.version !== retained.version
  )
    throw unavailable();
  return retained;
}

@Injectable()
export class SlackOAuthService {
  constructor(
    private readonly db: DatabaseService,
    @Optional()
    @Inject(SLACK_OAUTH)
    private readonly lifecycle?: SlackOAuthLifecycle,
  ) {}

  async start(actor: Principal, requestId: string, body: unknown) {
    const parsed = MessagingConnectionVersion.safeParse(body);
    if (!parsed.success || parsed.data.expectedVersion !== 1)
      throw new BadRequestException("Invalid Slack setup");
    return this.run(actor, requestId, parsed.data);
  }

  async callback(actor: Principal, requestId: string, body: unknown) {
    const parsed = SlackOAuthCallbackRequest.safeParse(body);
    if (!parsed.success || parsed.data.expectedVersion !== 1)
      throw new BadRequestException("Invalid Slack setup");
    const { callback, ...target } = parsed.data;
    return this.run(actor, requestId, target, new URLSearchParams(callback));
  }

  private async run(
    principal: Principal,
    requestId: string,
    target: ReturnType<typeof MessagingConnectionVersion.parse>,
    callback?: URLSearchParams,
  ) {
    requireSetupPermission(principal);
    const lifecycle = this.lifecycle;
    if (
      typeof lifecycle?.registration !== "function" ||
      typeof lifecycle.secrets?.resolveHmac !== "function" ||
      typeof lifecycle.stageCredentials !== "function" ||
      typeof lifecycle.retain !== "function"
    )
      throw new ServiceUnavailableException("Slack setup disabled");

    const actor = Object.freeze(structuredClone(principal));
    const { tenantId } = actor;
    const { connectionId, expectedVersion } = target;
    const provider = "slack";
    const reserved = Object.freeze({
      connectionId,
      expectedVersion: expectedVersion + 1,
    });
    const bind = async () => {
      const attempts = await bindSlackOAuthAttempts(
        this.db,
        actor,
        requestId,
        reserved,
      );
      // This entry point never reconnects or overwrites a working installation.
      if (attempts.context.previous || attempts.binding.revisionId !== null)
        throw unavailable();
      return attempts;
    };

    try {
      const select = () => lifecycle.registration(tenantId, connectionId);
      const { apps, appId } = select();
      function current() {
        const registration = select();
        if (registration.apps !== apps || registration.appId !== appId)
          throw unavailable();
      }

      if (!callback) {
        // Resolve an enabled registration before consuming the stage. Start
        // gets neither secret access nor a callable credential writer.
        let issued = false;
        const oauth = apps.oauth(appId, {
          secrets: { resolveHmac: disabled },
          consume: disabled,
          stage: disabled,
          async issue(attempt) {
            if (issued) throw unavailable();
            current();
            await attempts.issue(attempt);
            issued = true;
          },
        });
        const receipt = await reserveMessagingConnection(
          this.db,
          actor,
          requestId,
          { ...target, provider },
        );
        if (receipt.version !== reserved.expectedVersion) throw unavailable();
        const attempts = await bind();
        const { authorizationUrl } = await oauth.start(attempts.context);
        current();
        if (!issued) throw unavailable();
        return { authorizationUrl };
      }

      const attempts = await bind();
      let consumed = false;
      let staged: Recovery | undefined;
      const oauth = apps.oauth(appId, {
        issue: disabled,
        async consume(attempt) {
          current();
          const expiry = await attempts.consume(attempt);
          consumed = expiry !== null && !callback.has("error");
          return expiry;
        },
        secrets: {
          async resolveHmac(reference, owner) {
            if (!consumed) throw unavailable();
            current();
            return lifecycle.secrets.resolveHmac(reference, owner);
          },
        },
        async stage(installation, material) {
          if (!consumed) throw unavailable();
          consumed = false;
          const identity = SlackIdentitySchema.parse(installation);
          if (identity.appId !== appId) throw unavailable();
          // Reauthorize after exchange + auth.test, then let the shared
          // writer fence the same actor/version again under its own lock.
          const { binding } = await bind();
          current();
          staged = await stageVerifiedInstallation(
            lifecycle,
            actor,
            requestId,
            binding,
            identity,
            material,
            current,
          );
          return { stageId: staged.stageId };
        },
      });
      const result = await oauth.completeAndStage(attempts.context, callback);
      if (
        !staged ||
        result.stageId !== staged.stageId ||
        result.appId !== staged.appId ||
        result.teamId !== staged.teamId ||
        result.botUserId !== staged.botUserId
      )
        throw unavailable();
      return { status: "pending" } as const;
    } catch (error) {
      if (error instanceof ForbiddenException) throw new ForbiddenException();
      // Never forward provider, database or sidecar messages or causes.
      throw unavailable();
    }
  }
}
