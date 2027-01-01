import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  providerCapabilities,
  xApprovedCapabilities,
} from "../../packages/core/dist/messaging-providers.js";
import { bindChannelOAuthPublication } from "../../services/control-api/dist/channel-oauth-publication.js";
import { refreshFixture } from "./channel-refresh.fixture.mjs";

export function publicationFixture(principal, receipt, now, offline = false) {
  const { connectionId, tenantId, provider, version } = receipt;
  const { oauth: base } = refreshFixture(principal, connectionId, now);
  const scope = Object.freeze({
    ...receipt,
    revisionId: base.registrationDigest,
  });
  const { registrationDigest, registrationVersion, approvalId, primaryId } =
    base;
  const expiresAtMs = now + 120000;
  const x = provider === "x";
  const oauth = x
    ? {
        provider,
        registrationDigest,
        registrationVersion,
        approvalId,
        primaryId,
        accountId: "12345",
        clientId: "synthetic",
        mode: "confidential",
        scopes: [
          "dm.read",
          ...(offline ? ["offline.access"] : []),
          "tweet.read",
          "users.read",
        ],
        ...(offline ? { refreshId: base.refreshId } : {}),
        expiresAtMs,
      }
    : { ...base, expiresAtMs };
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  const refs = Object.freeze({
    primary: prefix + primaryId,
    ...(oauth.refreshId ? { refresh: prefix + oauth.refreshId } : {}),
  });
  const consent = { approvalId, registrationVersion, expiresAtMs };
  const app = {
    provider,
    revisionId: registrationDigest,
    ...(x
      ? { configHash: "c".repeat(64) }
      : { appId: oauth.appId, businessId: oauth.businessId }),
  };
  const linkedId = x ? oauth.accountId : oauth.businessId;
  const identity = {
    provider,
    registration: scope,
    ...(x ? { accountId: linkedId } : { businessId: linkedId }),
    apps: {
      attemptRegistration(stage) {
        assert.deepEqual(stage, receipt);
        return app;
      },
      accountProof(target, id) {
        assert.deepEqual(target, scope);
        assert.equal(id, linkedId);
        return consent;
      },
    },
  };
  const subscription = { model: "XAA", events: ["dm.received"] };
  const proof = {
    provider,
    subscriptionDigest: "a".repeat(64),
    expiresAtMs,
    ...(x
      ? {
          appId: "987",
          signingKind: "oauth2",
          subscription,
          capabilities: xApprovedCapabilities({
            subscription,
            scopes: oauth.scopes,
            meteredApproved: true,
            subscriptionVerified: true,
          }),
        }
      : {
          appId: oauth.appId,
          level: "APP",
          eventType: "DIRECT_MESSAGE",
          capabilities: providerCapabilities.tiktok,
        }),
  };
  const publication = { scope, refs, identity, oauth };
  const reservation = { connectionId, provider, expectedVersion: version };
  const options = {
    principal,
    requestId: randomUUID(),
    claimId: randomUUID(),
    routeTokenHash: "e".repeat(64),
    subscriptionProof(input) {
      assert.deepEqual(input, {
        scope,
        oauth,
        claimId: options.claimId,
        routeTokenHash: options.routeTokenHash,
      });
      return proof;
    },
  };
  const stageId = randomUUID();
  const start = (
    db,
    ports = bindChannelOAuthPublication(options),
    callback = ports.publish,
  ) =>
    ports.adoptMessagingCredentials(
      db,
      structuredClone(principal),
      options.requestId,
      reservation,
      stageId,
      (client, locked) => callback(client, { ...publication, refs: locked }),
    );
  return {
    app,
    consent,
    proof,
    publication,
    options,
    reservation,
    stageId,
    start,
  };
}
