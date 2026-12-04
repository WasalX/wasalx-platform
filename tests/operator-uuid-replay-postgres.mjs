import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { metaRoutingRuntime } from "../packages/core/dist/meta-routing.js";
import {
  MetaRoutingService,
  routingHash,
} from "../services/control-api/dist/meta-routing.service.js";
import { PlatformOperationsRepository } from "../services/control-api/dist/platform-operations.repository.js";
import {
  PlatformOperationsService,
  operationHash,
} from "../services/control-api/dist/platform-operations.service.js";
import { SupportAccessRepository } from "../services/control-api/dist/support-access.repository.js";
import { SupportAccessService } from "../services/control-api/dist/support-access.service.js";
import { TenantProvisioningRepository } from "../services/control-api/dist/tenant-provisioning.repository.js";
import { TenantProvisioningService } from "../services/control-api/dist/tenant-provisioning.service.js";
import {
  routingFixtureEnvironment,
  withFixtureTenant,
} from "./meta-routing-fixture.mjs";

const mixed = (id) => id.slice(0, -2) + id.at(-2).toUpperCase() + id.at(-1);
const fixtureId = (suffix) => randomUUID().slice(0, -2) + suffix;

export async function verifyOperatorUuidReplays(adminUrl, urls) {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  const tenantId = fixtureId("ab"),
    otherTenantId = fixtureId("cd");
  const supportId = fixtureId("ab"),
    otherSupportId = fixtureId("cd");
  const connectionId = fixtureId("ab"),
    sessionId = fixtureId("ab");
  const operator = {
    subject: "synthetic-uuid-operator",
    email: "operator@example.invalid",
    displayName: "Synthetic operator",
  };
  const { subject, email, displayName } = operator;
  const appId = "12025550130",
    reason = "Synthetic replay fixture",
    durationSeconds = 900;
  const quota = { meter: "MEDIA_BYTES", period: "MONTH", softLimit: "100" };
  const result = { receipt_id: randomUUID(), duplicate: true };
  const restoreRouting = routingFixtureEnvironment(appId);
  const environment = Object.fromEntries(
    Object.keys(urls).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, urls);
  const provisioningRepo = new TenantProvisioningRepository();
  const supportRepo = new SupportAccessRepository();
  const platformRepo = new PlatformOperationsRepository();
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const provisioning = new TenantProvisioningService(
    provisioningRepo,
    { isConfigured: () => true },
    { isOperational: () => true, kick: () => {} },
  );
  const support = new SupportAccessService({}, supportRepo);
  const platform = new PlatformOperationsService(platformRepo);
  const routing = new MetaRoutingService({}, platformRepo);
  const failures = [];
  async function check(name, run) {
    try {
      await run();
    } catch (error) {
      failures.push(new Error(name, { cause: error }));
    }
  }
  try {
    for (const [tenant, requestId] of [
      [tenantId, supportId],
      [otherTenantId, otherSupportId],
    ]) {
      await withFixtureTenant(admin, tenant, async () => {
        await admin.query(
          "INSERT INTO tenants(id,name,slug,state) VALUES($1,'UUID replay',$2,'ACTIVE')",
          [tenant, `replay-${tenant}`],
        );
        await admin.query(
          `INSERT INTO platform_support_access_requests
          (id,tenant_id,operator_subject,operator_email,operator_display_name,reason,requested_duration_seconds)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            requestId,
            tenant,
            subject,
            email,
            displayName,
            reason,
            durationSeconds,
          ],
        );
      });
    }

    const provisioningReceipt = (key, digest, action) =>
      admin.query(
        `INSERT INTO provisioning_operator_requests
      (idempotency_key,request_sha256,action,tenant_id,actor_subject,response) VALUES($1,$2,$3,$4,$5,$6)`,
        [key, digest, action, tenantId, subject, result],
      );
    const supportReceipt = (key, digest, action, target) =>
      admin.query(
        `INSERT INTO platform_support_operator_requests
      (idempotency_key,request_sha256,action,tenant_id,operator_subject,response,support_request_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [key, digest, action, tenantId, subject, result, target],
      );
    const cases = [
      [
        "retry provisioning",
        tenantId,
        otherTenantId,
        (id) => ({ action: "RETRY", tenantId: id }),
        (key, digest) => provisioningReceipt(key, digest, "RETRY"),
        (id, call) => provisioning.retry(id, call),
      ],
      [
        "suspend tenant",
        tenantId,
        otherTenantId,
        (id) => ({ action: "SUSPEND", tenantId: id, reason }),
        (key, digest) => provisioningReceipt(key, digest, "SUSPEND"),
        (id, call) => provisioning.suspend(id, reason, call),
      ],
      [
        "resume tenant",
        tenantId,
        otherTenantId,
        (id) => ({ action: "RESUME", tenantId: id, reason }),
        (key, digest) => provisioningReceipt(key, digest, "RESUME"),
        (id, call) => provisioning.resume(id, reason, call),
      ],
      [
        "request support access",
        tenantId,
        otherTenantId,
        (id) => ({
          action: "REQUEST",
          tenantId: id,
          reason,
          durationSeconds,
          operatorSubject: subject,
        }),
        (key, digest) => supportReceipt(key, digest, "REQUEST", null),
        (id, call) => support.request(id, reason, durationSeconds, call),
      ],
      [
        "cancel support access",
        supportId,
        otherSupportId,
        (id) => ({ action: "CANCEL", id, operatorSubject: subject }),
        (key, digest) => supportReceipt(key, digest, "CANCEL", supportId),
        (id, call) => support.cancel(id, call),
      ],
      [
        "set tenant meter quota",
        tenantId,
        otherTenantId,
        (id) => ({
          action: "SET_QUOTA",
          tenantId: id,
          ...quota,
          hardLimit: null,
          expectedVersion: null,
        }),
        (key, digest) =>
          admin.query(
            `INSERT INTO platform_metering_operator_requests
          (idempotency_key,request_sha256,action,tenant_id,operator_subject,response) VALUES($1,$2,'SET_QUOTA',$3,$4,$5)`,
            [key, digest, tenantId, subject, result],
          ),
        (id, call) => platform.setQuota({ ...call, ...quota, tenantId: id }),
      ],
    ];
    for (const [name, target, other, input, seed, call] of cases) {
      for (const stored of [target, mixed(target)]) {
        await check(
          `${name} with ${stored === target ? "canonical" : "legacy"} receipt`,
          async () => {
            const key = randomUUID();
            await withFixtureTenant(admin, tenantId, () =>
              seed(key, operationHash(input(stored))),
            );
            const request = { idempotencyKey: key, requestId: key, operator };
            assert.deepEqual(await call(mixed(target), request), result);
            await assert.rejects(() => call(other, request), { status: 409 });
          },
        );
      }
    }

    await withFixtureTenant(admin, tenantId, async () => {
      await admin.query(
        `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
        VALUES($1,$2,'UUID replay','META','CLOUD_API','WORKING',$3)`,
        [
          connectionId,
          tenantId,
          `secret://${tenantId}/connections/${connectionId}/meta`,
        ],
      );
      await admin.query(
        `INSERT INTO provider_sessions
        (id,tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state,provider_state_data)
        VALUES($1,$2,$3,'1','WORKING','meta-cloud://2/1','ACTIVE',$4)`,
        [
          sessionId,
          tenantId,
          connectionId,
          {
            wabaId: "2",
            metaRouting: {
              version: 1,
              fallback: "HOLD",
              declaredAt: "2026-01-01T00:00:00.000Z",
            },
          },
        ],
      );
    });
    const runtime = metaRoutingRuntime(process.env);
    const body = {
      expectedSessionId: sessionId,
      expectedConfigurationVersion: 1,
      expectedReviewVersion: 0,
      disposition: "REVIEWED",
      observedAt: "2026-01-02T00:00:00.000Z",
      evidenceSha256: "a".repeat(64),
      evidenceReference: "synthetic/replay",
      scope: "PHONE_OVERRIDE",
      roles: ["customer_service"],
      targets: [],
      fields: ["messages", "messaging_handovers"],
      termsAccepted: true,
      threadControlEnabled: false,
      personallyObserved: true,
    };
    const mixedBody = { ...body, expectedSessionId: mixed(sessionId) };
    for (const [index, stored] of [false, true].entries()) {
      await check(
        `record Meta routing review with ${stored ? "legacy" : "canonical"} receipt`,
        async () => {
          const key = randomUUID(),
            receiptId = randomUUID();
          const input = {
            ...(stored ? mixedBody : body),
            expectedReviewVersion: index,
          };
          const digest = routingHash({
            tenantId: stored ? mixed(tenantId) : tenantId,
            connectionId: stored ? mixed(connectionId) : connectionId,
            input,
            appId,
            runtime,
          });
          await withFixtureTenant(admin, tenantId, () =>
            admin.query(
              `INSERT INTO meta_routing_reviews
          (id,tenant_id,connection_id,provider_session_id,phone_number_id,account_id,app_id,configuration_version,
           review_version,disposition,runtime_binding,observation,observed_at,operator_subject,idempotency_key,request_sha256)
          VALUES($1,$2,$3,$4,'1','2',$5,1,$6,'REVIEWED',$7,$8,$9,$10,$11,$12)`,
              [
                receiptId,
                tenantId,
                connectionId,
                sessionId,
                appId,
                index + 1,
                runtime,
                body,
                body.observedAt,
                subject,
                key,
                digest,
              ],
            ),
          );
          const request = { id: key, platformOperator: operator };
          const retry = { ...mixedBody, expectedReviewVersion: index };
          // This also reaches recordMetaRoutingReview using its real execute-only connection.
          assert.deepEqual(
            await routing.operatorReview(
              request,
              mixed(tenantId),
              mixed(connectionId),
              key,
              retry,
            ),
            {
              id: receiptId,
              version: index + 1,
              disposition: "REVIEWED",
              duplicate: true,
            },
          );
          await assert.rejects(
            () =>
              routing.operatorReview(
                request,
                mixed(tenantId),
                mixed(connectionId),
                key,
                { ...retry, expectedSessionId: otherTenantId },
              ),
            { status: 409 },
          );
        },
      );
    }
    if (failures.length)
      throw new AggregateError(failures, "Operator UUID replay regressions");
    return { selectors: 7, receiptSpellings: 2 };
  } finally {
    restoreRouting();
    await Promise.all([
      provisioningRepo.onModuleDestroy(),
      supportRepo.onModuleDestroy(),
      platformRepo.onModuleDestroy(),
      admin.end(),
    ]);
  }
}
