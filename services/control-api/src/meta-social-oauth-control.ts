import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import {
  MessagingStageReceipt,
  ReserveMessagingConnection,
} from "@wasalx/core/messaging-providers";
import type { MetaSocialApps } from "@wasalx/core/meta-social-apps";
import { MetaSocialSetupSelection } from "@wasalx/core/meta-social-setup";
import {
  reserveMessagingConnection,
  withProvisioningBinding,
} from "./messaging-provisioning.js";
import { createMetaSocialActivation } from "./meta-social-activation.js";
import {
  completeMetaSocialOAuth,
  metaSocialOAuthContext,
  resolveMetaSocialAppSecret,
  startMetaSocialOAuth,
  type Attempt,
} from "./meta-social-oauth-callback.js";
import {
  reserveMetaSocialSetup,
  type MetaSocialSetup,
} from "./meta-social-setup.js";
import type { Principal } from "./types.js";

const setup = MessagingStageReceipt.pick({ connectionId: true }).extend({
  expectedVersion: ReserveMessagingConnection.shape.expectedVersion,
  selection: MetaSocialSetupSelection,
});

type Actor = Pick<Principal, "tenantId" | "userId">;
type IssueRoute = Parameters<typeof createMetaSocialActivation>[0];
type Registration = { readonly routeToken: string };
type Action = { expiresAt: number } | { callbackHash?: never };

export type MetaSocialControlDependencies<T extends Registration> = Pick<
  MetaSocialSetup,
  "db" | "credentials" | "provisioning"
> & {
  // Read the current in-memory server snapshot. No I/O under SQL locks.
  apps(): MetaSocialApps;
  secrets: Parameters<typeof resolveMetaSocialAppSecret>[2];
  recordAttempt(
    client: PoolClient,
    actor: Principal,
    requestId: string,
    connectionId: string,
    bindingHash: string,
    stateHash: string,
    action: Action,
  ): Promise<number | null>;
  issueMessagingWebhookRoute(...args: Parameters<IssueRoute>): Promise<T>;
  onCommitted(registration: T): Promise<void>;
};

function unavailable(): never {
  throw new Error("META_SOCIAL_UNAVAILABLE");
}

/** Bind per authenticated Control request. The Portal actor is a cross-check only. */
export function createMetaSocialOAuthControl<T extends Registration>(
  deps: MetaSocialControlDependencies<T>,
  principal: Principal,
  requestId: string,
) {
  const actor = structuredClone(principal);
  const { db, provisioning, credentials } = deps;

  function bind(portal: Actor, input: unknown) {
    const parsed = setup.safeParse(input);
    if (
      !parsed.success ||
      parsed.data.expectedVersion !== 1 ||
      portal?.tenantId !== actor.tenantId ||
      portal.userId !== actor.userId ||
      !requestId?.trim() ||
      requestId.length > 255
    )
      unavailable();
    const { connectionId, expectedVersion, selection } = parsed.data;
    const target = {
      connectionId,
      expectedVersion,
      provider: selection.provider,
    };
    const authorized = {
      ...target,
      tenantId: actor.tenantId,
      actorId: actor.userId,
    };
    const context = metaSocialOAuthContext(deps.apps(), authorized, selection);

    function currentApps() {
      const apps = deps.apps();
      if (
        !isDeepStrictEqual(
          context,
          metaSocialOAuthContext(apps, authorized, selection),
        )
      )
        unavailable();
      return apps;
    }

    // The locked stage digest covers the membership incarnation and catalog.
    // The callback's state digest also binds the account and app registration.
    function record({ stateHash }: Attempt, action: Action) {
      return withProvisioningBinding(
        db,
        actor,
        requestId,
        target,
        false,
        async (client, [, , , , bindingHash]) => {
          currentApps();
          const expiry = await deps.recordAttempt(
            client,
            actor,
            requestId,
            connectionId,
            bindingHash,
            stateHash,
            action,
          );
          if ("expiresAt" in action && expiry !== action.expiresAt)
            unavailable();
          return expiry;
        },
      );
    }
    return { context, target, currentApps, record };
  }

  return {
    async start(portal: Actor, input: unknown): Promise<string> {
      const { context, record } = bind(portal, input);
      return startMetaSocialOAuth(context, {
        async issue(attempt) {
          await record(attempt, { expiresAt: attempt.expiresAt });
        },
      });
    },

    async complete(
      portal: Actor,
      input: unknown,
      callback: URLSearchParams,
    ): Promise<void> {
      const { context, target, currentApps, record } = bind(portal, input);
      let registration: T | undefined;
      await completeMetaSocialOAuth(context, callback, {
        consume: (attempt) => record(attempt, {}),
        async reserve(attempt) {
          currentApps();
          const receipt = await reserveMessagingConnection(
            db,
            actor,
            requestId,
            target,
          );
          const activate = createMetaSocialActivation(
            async (client, binding) => {
              currentApps();
              const issued = await deps.issueMessagingWebhookRoute(
                client,
                binding,
              );
              const token = Object.getOwnPropertyDescriptor(
                issued,
                "routeToken",
              );
              if (token?.enumerable !== false || !token.value) unavailable();
              registration = issued;
              return true;
            },
          );
          return reserveMetaSocialSetup(
            {
              db,
              actor,
              requestId,
              provisioning,
              credentials,
              activate,
              appSecret: () =>
                resolveMetaSocialAppSecret(
                  currentApps(),
                  attempt,
                  deps.secrets,
                ),
            },
            attempt,
            receipt,
          );
        },
      });
      // A rollback or lost commit acknowledgement must never release the token.
      // This trusted handoff is outside the reservation's abort path.
      if (!registration) unavailable();
      try {
        await deps.onCommitted(registration);
      } catch {
        throw new Error("META_SOCIAL_HANDOFF");
      }
    },
  };
}
