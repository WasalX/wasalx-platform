import { ChannelOAuthReceipt } from "@wasalx/core/messaging-providers";
import { isUUID } from "class-validator";
import { isDeepStrictEqual as equal } from "node:util";
import type { PoolClient } from "pg";
import {
  bindChannelOAuthAttempts,
  claimChannelOAuthProof,
  type ChannelOAuthOptions,
  type ChannelOAuthProof,
} from "./channel-oauth-attempts.js";
import { conflict } from "./messaging-setup.js";

type Attempts = ReturnType<typeof bindChannelOAuthAttempts>;
type Scope = ChannelOAuthOptions["scope"];
type Database = ChannelOAuthOptions["db"];
type Actor = ChannelOAuthOptions["principal"];
type Binding = Parameters<Attempts["consumeState"]>[0];
type Account = Binding & { businessId: string };
type XGrant = {
  accountId: string;
  clientId: string;
  mode: "public" | "confidential";
  scopes: string[];
};
type TikTokGrant = {
  expiresAtMs: number;
  refreshTokenExpiresAtMs: number;
  scope: string;
  hasAdvancedAccess: true;
};
type Tokens = { accessToken: string; refreshToken?: string };
type Approval = {
  registrationVersion: number;
  approvalId: string;
  expiresAtMs: number;
};
type Authority = {
  attemptRegistration(
    receipt: Omit<Scope, "revisionId">,
  ): NonNullable<ReturnType<ChannelOAuthOptions["registration"]>>;
  accountProof(scope: Scope, linkedId: string): Approval;
};
type Dependencies = { scope: Scope; authorize(): Promise<Scope> };

// The composition root binds only the worker's secret resolver and transport.
// Neither a request nor the transaction-local publisher can supply a grant.
type Apps = Authority & {
  x(
    deps: Dependencies & {
      store: Pick<Attempts, "create" | "consume"> & {
        commit(
          proof:
            | { callback: Parameters<Attempts["consume"]>[0] }
            | { claimId: string },
          credentials: Tokens &
            XGrant &
            Pick<Scope, "tenantId" | "connectionId"> & {
              revision: string;
              expiresAt: number;
            },
        ): Promise<boolean>;
      };
    },
  ): {
    start(): Promise<string>;
    callback(params: URLSearchParams): Promise<unknown>;
  };
  tiktok(
    deps: Dependencies & {
      lifecycle: Pick<Attempts, "issueState" | "consumeState"> & {
        claimExchange(
          binding: Binding,
        ): Promise<{ binding: Binding; claimId: string } | null>;
        allowsBusiness(account: Account): Promise<boolean>;
        acceptGrant(
          account: Account,
          grant: Required<Tokens> & TikTokGrant,
          claimId: string,
        ): Promise<boolean>;
      };
    },
  ): {
    begin(): Promise<string>;
    complete(params: URLSearchParams): Promise<unknown>;
  };
};

type Verified =
  | (XGrant & { provider: "x"; expiresAtMs: number })
  | (TikTokGrant & { provider: "tiktok"; appId: string; businessId: string });
type References = Readonly<Record<string, string>>;
type Reservation = Pick<Scope, "connectionId" | "provider"> & {
  expectedVersion: number;
};
export type ChannelOAuthPublication = Readonly<{
  scope: Scope;
  refs: References;
  oauth: Verified & {
    registrationDigest: string;
    registrationVersion: number;
    approvalId: string;
    primaryId: string;
    refreshId?: string;
  };
  identity: { registration: Scope; apps: Authority } & (
    | { provider: "x"; accountId: string }
    | { provider: "tiktok"; businessId: string }
  );
}>;

export type ChannelOAuthStartOptions = Omit<
  ChannelOAuthOptions,
  "registration" | "withReservation"
> & {
  apps: Apps;
};
export type ChannelOAuthCallbackOptions = ChannelOAuthStartOptions & {
  writer: {
    storeMessagingCredential(
      reference: string,
      payload: unknown,
      writeBefore: string,
    ): Promise<void>;
  };
  stageMessagingCredentials(
    db: Database,
    writer: ChannelOAuthCallbackOptions["writer"],
    actor: Actor,
    requestId: string,
    reservation: Reservation,
    input: { primary: { accessToken: string }; refresh?: { value: string } },
  ): Promise<{ stageId: string; version: number }>;
  adoptMessagingCredentials(
    db: Database,
    actor: Actor,
    requestId: string,
    reservation: Reservation,
    stageId: string,
    activate: (client: PoolClient, refs: References) => Promise<void>,
  ): Promise<void>;
  /** In this transaction require prior confirmed subscription and identity for
   * the same reservation before activation. Throw on failure. No external I/O. */
  publish(
    client: PoolClient,
    publication: ChannelOAuthPublication,
  ): Promise<void>;
};

function check(value: unknown): asserts value {
  if (!value) throw conflict();
}

function slots(scope: Scope, refs: References, refresh: boolean) {
  const prefix = `secret://${scope.tenantId}/connections/${scope.connectionId}/${scope.provider}/`;
  function id(field: string) {
    const reference = refs[field];
    check(Object.hasOwn(refs, field) && reference.startsWith(prefix));
    const value = reference.slice(prefix.length);
    check(isUUID(value, "4") && value === value.toLowerCase());
    return value;
  }
  check(Reflect.ownKeys(refs).length === (refresh ? 2 : 1));
  const primaryId = id("primary");
  if (!refresh) return { primaryId };
  const refreshId = id("refresh");
  check(primaryId !== refreshId);
  return { primaryId, refreshId };
}

function bind(options: ChannelOAuthStartOptions) {
  const { apps, db, secrets, requestId } = options;
  const principal = structuredClone(options.principal);
  const scope = Object.freeze(ChannelOAuthReceipt.parse(options.scope));
  const authority = Object.freeze({
    attemptRegistration: apps.attemptRegistration,
    accountProof: apps.accountProof,
  });
  const context = {
    db,
    principal,
    requestId,
    scope,
    secrets,
    registration: authority.attemptRegistration,
  };
  const attempts = bindChannelOAuthAttempts(context);
  const deps = { scope, authorize: attempts.authorize };
  async function allowsBusiness({ businessId }: Account) {
    return (
      authority.accountProof(scope, businessId).registrationVersion ===
      scope.version
    );
  }
  return { context, authority, attempts, deps, allowsBusiness };
}

/** Return the provider redirect only. A start cannot consume or adopt a grant. */
export async function startChannelOAuth(options: ChannelOAuthStartOptions) {
  try {
    const { attempts, deps, allowsBusiness } = bind(options);
    const reject = async (): Promise<never> => {
      throw conflict();
    };
    if (deps.scope.provider === "x")
      return await options.apps
        .x({
          ...deps,
          store: { create: attempts.create, consume: reject, commit: reject },
        })
        .start();
    return await options.apps
      .tiktok({
        ...deps,
        lifecycle: {
          issueState: attempts.issueState,
          allowsBusiness,
          consumeState: reject,
          claimExchange: reject,
          acceptGrant: reject,
        },
      })
      .begin();
  } catch {
    throw conflict();
  }
}

/** Initial callback only. Discard protocol summaries, including linked account IDs. */
export async function completeChannelOAuth(
  options: ChannelOAuthCallbackOptions,
  params: URLSearchParams,
) {
  try {
    await complete(options, new URLSearchParams(params));
  } catch {
    // Provider, storage and publication errors can all include secrets.
    throw conflict();
  }
}

async function complete(
  options: ChannelOAuthCallbackOptions,
  params: URLSearchParams,
) {
  const {
    apps,
    db,
    requestId,
    writer,
    stageMessagingCredentials,
    adoptMessagingCredentials,
    publish,
  } = options;
  const { context, authority, attempts, deps, allowsBusiness } = bind(options);
  const { scope, principal } = context;
  const { tenantId, connectionId, provider, revisionId, version } = scope;
  const reservation = Object.freeze({
    provider,
    connectionId,
    expectedVersion: version,
  });
  let adopted = false;

  async function save(
    proof: ChannelOAuthProof,
    grant: Verified,
    { accessToken, refreshToken }: Tokens,
  ) {
    const linkedId =
      grant.provider === "x" ? grant.accountId : grant.businessId;
    const approval = authority.accountProof(scope, linkedId);
    const refresh =
      grant.provider === "tiktok" || grant.scopes.includes("offline.access");
    check(
      grant.provider === provider && approval.registrationVersion === version,
    );
    check(
      (refresh ? Boolean(refreshToken) : refreshToken === undefined) &&
        accessToken &&
        accessToken !== refreshToken,
    );
    const deadline = Math.min(
      approval.expiresAtMs,
      grant.expiresAtMs,
      grant.provider === "tiktok" ? grant.refreshTokenExpiresAtMs : Infinity,
    );
    check(Number.isSafeInteger(deadline) && deadline > Date.now());
    function current() {
      check(equal(approval, authority.accountProof(scope, linkedId)));
      check(deadline > Date.now());
    }
    const stage = await stageMessagingCredentials(
      db,
      writer,
      principal,
      requestId,
      reservation,
      {
        primary: { accessToken },
        ...(refreshToken ? { refresh: { value: refreshToken } } : {}),
      },
    );
    check(stage.version === version);
    // Adoption verifies activation and binds the stage after publish returns.
    // Recheck consent after those waits, before the same transaction commits.
    const adoption: Database = {
      withTenant(tenant, operation) {
        check(tenant === tenantId);
        return db.withTenant(tenant, async (client) => {
          const result = await operation(client);
          check(adopted);
          current();
          return result;
        });
      },
    };
    await adoptMessagingCredentials(
      adoption,
      principal,
      requestId,
      reservation,
      stage.stageId,
      async (client, refs) => {
        check(!adopted);
        await claimChannelOAuthProof(client, context, proof);
        current();
        const identity =
          grant.provider === "x"
            ? { provider: grant.provider, accountId: grant.accountId }
            : { provider: grant.provider, businessId: grant.businessId };
        await publish(client, {
          scope,
          refs,
          identity: { ...identity, registration: scope, apps: authority },
          oauth: {
            ...grant,
            ...slots(scope, refs, refresh),
            registrationDigest: revisionId,
            registrationVersion: approval.registrationVersion,
            approvalId: approval.approvalId,
          },
        });
        current();
        adopted = true;
      },
    );
    check(adopted);
    return true;
  }

  if (provider === "x") {
    const client = apps.x({
      ...deps,
      store: {
        create: attempts.create,
        consume: attempts.consume,
        async commit(key, credentials) {
          check("callback" in key);
          const proof = attempts.takeProof(key.callback);
          check(
            proof &&
              credentials.tenantId === tenantId &&
              credentials.connectionId === connectionId &&
              credentials.revision === revisionId,
          );
          const { accountId, clientId, mode, scopes, expiresAt } = credentials;
          return save(
            proof,
            {
              provider,
              accountId,
              clientId,
              mode,
              scopes: [...scopes].sort(),
              expiresAtMs: expiresAt,
            },
            credentials,
          );
        },
      },
    });
    await client.callback(params);
  } else {
    let pending: { proof: ChannelOAuthProof; binding: Binding } | undefined;
    const client = apps.tiktok({
      ...deps,
      lifecycle: {
        issueState: attempts.issueState,
        consumeState: attempts.consumeState,
        async claimExchange(binding) {
          const proof = attempts.takeProof(binding);
          if (!proof || pending) return null;
          pending = { proof, binding: Object.freeze({ ...binding }) };
          return { binding: pending.binding, claimId: proof.claimId };
        },
        allowsBusiness,
        async acceptGrant(account, grant, claimId) {
          const claimed = pending;
          pending = undefined;
          check(claimed && claimed.proof.claimId === claimId);
          const { businessId, appId } = account;
          check(
            equal(account, {
              ...claimed.binding,
              businessId: claimed.binding.businessId ?? businessId,
            }),
          );
          const {
            expiresAtMs,
            refreshTokenExpiresAtMs,
            scope: granted,
            hasAdvancedAccess,
          } = grant;
          check(hasAdvancedAccess === true);
          return save(
            claimed.proof,
            {
              provider,
              businessId,
              appId,
              expiresAtMs,
              refreshTokenExpiresAtMs,
              scope: granted.split(",").sort().join(","),
              hasAdvancedAccess,
            },
            grant,
          );
        },
      },
    });
    await client.complete(params);
  }
  check(adopted);
}
