import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { createMetaSimulation } from "../../scripts/contracts/meta-simulation-server.mjs";
import { metaInput } from "../../scripts/release/simulation-meta-input.mjs";
import {
  adapterUrl,
  testTls,
  undiciUrl,
} from "../helpers/meta-simulation-fixture.mjs";
import {
  observeRoutingFixture,
  routingFixtureEnvironment,
  withFixtureTenant,
} from "../meta-routing-fixture.mjs";
import { metaAccountFundingProof } from "../../packages/core/dist/meta-account-policy.js";
import { verifyMetaCredentialMetadata } from "../../packages/core/dist/meta-account-relation.js";
import { metaBillingDiagnosticBinding } from "../../packages/core/dist/meta-billing-diagnostic.js";
import { ConnectionOperationRepository } from "../../services/connector-worker/dist/services/connector-worker/src/connection-operation-repository.js";
import { InboundProcessor } from "../../services/connector-worker/dist/services/connector-worker/src/inbound-processor.js";
import { InboundRepository } from "../../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";
import { bindMetaPrimaryRouting } from "../../services/connector-worker/dist/services/connector-worker/src/meta-routing.js";
import { DeliveryProcessor } from "../../services/connector-worker/dist/services/connector-worker/src/processor.js";
import { OutboxRepository } from "../../services/connector-worker/dist/services/connector-worker/src/repository.js";
import { Module } from "../../services/control-api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { wahaWebhookSecretReference } from "../../services/control-api/dist/connection-secret-reference.js";
import { DatabaseService } from "../../services/control-api/dist/database.service.js";
import { requestMetaCustomerPolicy } from "../../services/control-api/dist/meta-account-policy.js";
import { MetaCredentialService } from "../../services/control-api/dist/meta-credential.service.js";
import { MetaGroupsClientFactory } from "../../services/control-api/dist/meta-groups.client.js";
import { migrate } from "../../services/control-api/dist/migrate.js";
import { RoutingConnectorsConfig } from "../../services/control-api/dist/routing-connectors.config.js";
import { SecretProvisioningService } from "../../services/control-api/dist/secret-provisioning.service.js";
import { ServiceAuthService } from "../../services/control-api/dist/service-auth.service.js";
import { TenantDrainService } from "../../services/control-api/dist/tenant-drain.service.js";
import { WebhookIngressController } from "../../services/control-api/dist/webhook-ingress.controller.js";
import { WebhookSecretService } from "../../services/control-api/dist/webhook-secret.service.js";
import { ZammadInternalController } from "../../services/control-api/dist/zammad-internal.controller.js";

const appId = "10031";
const phoneId = "10032";
const wabaId = "10033";
const businessId = "10034";
const graphVersion = "v24.0";
const token = "synthetic-ticket-template-access";
const appSecret = "synthetic-ticket-template-webhook";
const webhookSecretReference = "secret://platform/meta-webhook";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const template = {
  id: "341",
  name: "order_update",
  language: "ar",
  status: "APPROVED",
  category: "UTILITY",
  parameter_format: "POSITIONAL",
  components: [{ type: "BODY", text: "طلب {{1}}" }],
};

export async function startTicketTemplateFixture(
  t,
  {
    adminUrl,
    directory,
    tenantId,
    instanceId,
    connectionId,
    recipient,
    zammadOrigin,
    serviceToken,
    signingSecret,
  },
) {
  const restoreRouting = routingFixtureEnvironment(appId);
  const overrides = {
    DATABASE_ADMIN_URL: adminUrl,
    META_APP_SECRET_REFERENCE: webhookSecretReference,
    WASALX_TEST_RECIPIENT_ALLOWLIST: JSON.stringify([recipient]),
    // The existing simulator terminates TLS for the same origin used by both production clients.
    META_GRAPH_BASE_URL: "https://graph.facebook.com",
  };
  const oldEnv = Object.fromEntries(
    Object.keys(overrides).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, overrides);
  const admin = new Client({
    connectionString: adminUrl,
    statement_timeout: 15_000,
  });
  let database, worker, simulator, api, graphFetch, dispatcher, closing;
  const close = () =>
    (closing ??= (async () => {
      graphFetch?.mock.restore();
      const results = await Promise.allSettled([
        api ? api.close() : database?.onModuleDestroy(),
        worker?.end(),
        admin.end(),
        dispatcher?.close(),
        simulator?.listening &&
          new Promise((resolve, reject) =>
            simulator.close((error) => (error ? reject(error) : resolve())),
          ),
      ]);
      for (const [key, value] of Object.entries(oldEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      restoreRouting();
      const errors = results
        .filter((result) => result.status === "rejected")
        .map(({ reason }) => reason);
      if (errors.length)
        throw new AggregateError(errors, "Ticket template fixture cleanup");
    })());
  t.after(close);

  await migrate("services/control-api/migrations");
  await admin.connect();
  const fixturePassword = randomUUID();
  await admin.query(`CREATE ROLE wasalx_runtime LOGIN PASSWORD '${fixturePassword}' IN ROLE wasalx_app;
    CREATE ROLE wasalx_connector_worker_runtime LOGIN PASSWORD '${fixturePassword}' IN ROLE wasalx_connector_worker;`);
  const roleUrl = (role) => {
    const url = new URL(adminUrl);
    url.username = role;
    url.password = fixturePassword;
    return url.href;
  };
  const oldDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = roleUrl("wasalx_runtime");
  try {
    database = new DatabaseService();
  } finally {
    if (oldDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldDatabaseUrl;
  }
  worker = new Pool({
    connectionString: roleUrl("wasalx_connector_worker_runtime"),
    statement_timeout: 15_000,
  });
  const outbox = new OutboxRepository(worker);
  const operations = new ConnectionOperationRepository(worker);
  const inbound = new InboundRepository(worker);
  const tx = (work) => database.withTenant(tenantId, work);
  const sessionId = randomUUID();
  const userId = randomUUID();
  const familyId = randomUUID();
  const versionId = randomUUID();
  const assignmentId = randomUUID();
  const secretReference = `secret://${tenantId}/connections/${connectionId}/meta`;
  const zammadSecretRef = `secret://tenants/${tenantId}/zammad/service`;
  const asset = {
    providerSessionId: sessionId,
    phoneNumberId: phoneId,
    wabaId,
  };
  const credentialMetadata = verifyMetaCredentialMetadata(
    {
      data: {
        is_valid: true,
        app_id: appId,
        scopes: ["whatsapp_business_management", "whatsapp_business_messaging"],
        expires_at: 0,
      },
    },
    { appId },
  );
  const proof = {
    ...asset,
    schemaVersion: 1,
    claim: "PHONE_ACCOUNT_RELATION_VERIFIED",
    tenantId,
    connectionId,
    secretReference,
    graphVersion,
    verifiedAt: credentialMetadata.verifiedAt,
    responseSha256: sha256("synthetic-ticket-template-relationship"),
    credentialFingerprint: sha256(token),
    operationId: randomUUID(),
    fencingToken: 1,
    credentialMetadata,
  };
  const providerStateData = { wabaId, metaAccountProof: proof };
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Ticket template fixture','ticket-template-fixture','ACTIVE')",
      [tenantId],
    );
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,'template-owner','template-owner@example.test','Template owner')",
      [userId],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'tenant_owner')",
      [tenantId, userId],
    );
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,
      service_secret_reference,privacy_secret_reference) VALUES($1,$2,$3,'6.5.0','WORKING','fixture://db','template','template',$4,$5)`,
      [
        instanceId,
        tenantId,
        zammadOrigin,
        zammadSecretRef,
        `secret://tenants/${tenantId}/zammad/privacy`,
      ],
    );
    await admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
      VALUES($1,$2,'Template fixture','META','CLOUD_API','WORKING',$3)`,
      [connectionId, tenantId, secretReference],
    );
    await admin.query(
      `INSERT INTO provider_sessions(id,tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state,provider_state_data)
      VALUES($1,$2,$3,$4,'WORKING',$5,'ACTIVE',$6)`,
      [
        sessionId,
        tenantId,
        connectionId,
        phoneId,
        `meta-cloud://${wabaId}/${phoneId}`,
        providerStateData,
      ],
    );
    await admin.query(
      `INSERT INTO webhook_routes(tenant_id,connection_id,provider,external_key,hmac_secret_reference,state)
      VALUES($1,$2,'META',$3,$4,'ACTIVE')`,
      [tenantId, connectionId, phoneId, webhookSecretReference],
    );
    await admin.query(
      "INSERT INTO bot_flow_families(id,tenant_id,name,created_by) VALUES($1,$2,'Template fixture',$3)",
      [familyId, tenantId, userId],
    );
    const definition = {
      schemaVersion: 1,
      name: "Template fixture",
      start: "done",
      maxSteps: 2,
      nodes: [{ id: "done", type: "end" }],
    };
    await admin.query(
      `INSERT INTO bot_flow_versions(id,tenant_id,family_id,version,state,definition,snapshot_sha256,created_by,activated_by,activated_at)
      VALUES($1,$2,$3,1,'ACTIVE',$4,$5,$6,$6,clock_timestamp())`,
      [
        versionId,
        tenantId,
        familyId,
        definition,
        sha256(JSON.stringify(definition)),
        userId,
      ],
    );
    await admin.query(
      `INSERT INTO bot_assignments(id,tenant_id,connection_id,flow_family_id,flow_version_id,zammad_group_id,state,created_by,updated_by)
      VALUES($1,$2,$3,$4,$5,'Operations','ACTIVE',$6,$6)`,
      [assignmentId, tenantId, connectionId, familyId, versionId, userId],
    );
  });
  await observeRoutingFixture(admin, {
    tenantId,
    connectionId,
    sessionId,
    appId,
  });
  const receivedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expiresAt = new Date(receivedAt.getTime() + 24 * 60 * 60_000);
  let clock = receivedAt;
  // Pass the controlled time to the same PostgreSQL expiry predicate as the API's default-clock call.
  const withTenant = database.withTenant.bind(database);
  database.withTenant = (scope, operation) =>
    withTenant(scope, (client) =>
      operation({
        query: (sql, values) =>
          sql === "SELECT app.meta_customer_window_open($1,$2) AS open"
            ? client.query(
                "SELECT app.meta_customer_window_open($1,$2,$3) AS open",
                [...values, clock],
              )
            : client.query(sql, values),
      }),
    );

  const tls = await testTls();
  simulator = createMetaSimulation({
    ...tls,
    appId,
    appSecret,
    phoneId,
    wabaId,
    token,
    phone: "12125550105",
    version: graphVersion,
    recipients: [recipient],
    stateFile: join(directory, "ticket-template-provider.json"),
    signupFixture: { businessId, userId: "10035" },
    templatePreparationFixture: {
      purpose: "TEMPLATE_PREPARATION",
      sourceAccountId: wabaId,
      targetAccountId: "10036",
      targetPhoneId: "10037",
      targetPhone: "12125550106",
      targetToken: "synthetic-template-target-token",
      businessId,
      source: [
        template,
        { ...template, id: "342", name: "paused_update", status: "PAUSED" },
      ],
      target: [],
      mapping: [
        { sourceId: "341", targetId: "343" },
        { sourceId: "342", targetId: "344" },
      ],
      responseMode: "FULL",
    },
  });
  simulator.listen(0, "127.0.0.1");
  await once(simulator, "listening");
  const graphOrigin = `https://graph.facebook.com:${simulator.address().port}`;
  const { Agent } = await import(undiciUrl);
  dispatcher = new Agent({
    connect: {
      ca: tls.ca,
      lookup(host, options, callback) {
        assert.equal(host, "graph.facebook.com");
        callback(
          null,
          options.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1",
          4,
        );
      },
    },
  });
  const networkFetch = globalThis.fetch;
  graphFetch = t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "graph.facebook.com")
      return networkFetch(new URL(url.pathname + url.search, graphOrigin), {
        ...init,
        dispatcher,
      });
    assert.equal(
      url.origin,
      zammadOrigin,
      "Unexpected outbound request from the ticket-template fixture",
    );
    return networkFetch(input, init);
  });

  const credential = async (reference) => {
    assert.equal(reference, secretReference);
    return token;
  };
  const verifySigningSecret = async (reference) => {
    assert.equal(reference, zammadSecretRef);
    return signingSecret;
  };
  class TicketTemplateModule {}
  Module({
    controllers: [ZammadInternalController, WebhookIngressController],
    providers: [
      { provide: DatabaseService, useValue: database },
      {
        provide: ServiceAuthService,
        useValue: new ServiceAuthService(database, {
          resolveSigningSecret: verifySigningSecret,
        }),
      },
      {
        provide: WebhookSecretService,
        useValue: {
          resolveHmac: async (reference) => {
            assert.equal(reference, webhookSecretReference);
            return appSecret;
          },
        },
      },
      {
        provide: TenantDrainService,
        useValue: { wake: async () => {}, wakeInbound: async () => {} },
      },
      {
        provide: MetaCredentialService,
        useValue: { resolveAccessToken: credential },
      },
      { provide: RoutingConnectorsConfig, useValue: {} },
      { provide: SecretProvisioningService, useValue: {} },
      MetaGroupsClientFactory,
    ],
  })(TicketTemplateModule);
  api = await NestFactory.create(TicketTemplateModule, new FastifyAdapter(), {
    logger: false,
    rawBody: true,
  });
  await api.init();
  await api.getHttpAdapter().getInstance().ready();
  const { MetaGroupsAdapter } = await import(adapterUrl);
  const adapter = new MetaGroupsAdapter({
    accessToken: token,
    graphVersion,
    phoneNumberIdFor: () => phoneId,
  });
  const processor = new DeliveryProcessor(
    outbox,
    {
      resolve: async (reference) => {
        if (reference === zammadSecretRef) return { token: serviceToken };
        return { accessToken: await credential(reference) };
      },
    },
    { metaAppId: appId, metaGraphVersion: graphVersion },
  );
  const ingest = async (payload) => {
    const bytes = JSON.stringify(payload);
    const response = await api.inject({
      method: "POST",
      url: "/webhooks/meta",
      payload: bytes,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256":
          "sha256=" +
          createHmac("sha256", appSecret).update(bytes).digest("hex"),
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const admission = response.json();
    assert.equal(
      admission.count,
      1,
      `Expected one new signed Meta webhook event for the fixture route (duplicates=${admission.duplicates}, unrouted=${admission.unrouted})`,
    );
    const lease = randomUUID();
    const events = await inbound.claim(tenantId, lease);
    assert.equal(
      events.length,
      1,
      "Expected the worker to claim one admitted Meta event for the fixture tenant",
    );
    return { event: events[0], lease };
  };
  return {
    close,
    receivedAt,
    expiresAt,
    template,
    advanceToExpiry: () => {
      clock = expiresAt;
    },
    inject: (request) => api.inject(request),
    receipts: () => simulator.receipts(),
    deliveries: async () =>
      (
        await admin.query(
          `SELECT id,idempotency_key,state,attempts,external_message_id
      FROM delivery_outbox WHERE tenant_id=$1 ORDER BY created_at,id`,
          [tenantId],
        )
      ).rows,
    async seedTicket({ id, customer_id, number, article }) {
      const participantId = randomUUID();
      await withFixtureTenant(admin, tenantId, async () => {
        await admin.query(
          `INSERT INTO participant_identities(id,tenant_id,connection_id,external_participant_id,normalized_phone)
          VALUES($1,$2,$3,$4,$5)`,
          [participantId, tenantId, connectionId, recipient, "+" + recipient],
        );
        const reference =
          "BOT-" +
          sha256(`${tenantId}:${assignmentId}:${recipient}`)
            .slice(0, 12)
            .toUpperCase();
        await admin.query(
          `INSERT INTO bot_conversations(tenant_id,assignment_id,connection_id,flow_version_id,external_chat_id,state,
          current_node_id,zammad_ticket_id,zammad_ticket_number,last_activity_at,normalized_reference,zammad_customer_id)
          VALUES($1,$2,$3,$4,$5,'HUMAN','done',$6,$7,$8,$9,$10)`,
          [
            tenantId,
            assignmentId,
            connectionId,
            versionId,
            recipient,
            String(id),
            String(number),
            receivedAt,
            reference,
            customer_id,
          ],
        );
      });
      const payload = metaInput({
        wabaId,
        phoneId,
        customer: recipient,
        id: "wamid.SIM.inbound.template",
        timestamp: receivedAt.getTime() / 1000,
        kind: "text",
        text: article,
      });
      const { event, lease } = await ingest(payload);
      assert.equal(event.eventType, "messages");
      await tx((client) =>
        client.query(
          `INSERT INTO meta_direct_identity_aliases(tenant_id,connection_id,participant_identity_id,
        provider_session_id,phone_number_id,waba_id,kind,value,source_event_id,source_payload_sha256)
        SELECT $1,$2,$3,$4,$5,$6,'PHONE',$7,id,payload_sha256 FROM event_inbox WHERE id=$8`,
          [
            tenantId,
            connectionId,
            participantId,
            sessionId,
            phoneId,
            wabaId,
            recipient,
            event.id,
          ],
        ),
      );
      const client = await worker.connect();
      try {
        await withFixtureTenant(client, tenantId, () =>
          bindMetaPrimaryRouting(client, event, asset, participantId, appId),
        );
      } finally {
        client.release();
      }
      // The native fixture already persisted the customer article on this same ticket.
      await withFixtureTenant(admin, tenantId, () =>
        admin.query(
          `INSERT INTO normalized_messages(tenant_id,event_inbox_id,connection_id,
        external_message_id,external_group_id,external_participant_id,message_text,provider_timestamp,provider_metadata)
        VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
          [
            tenantId,
            event.id,
            connectionId,
            event.providerEventId,
            recipient,
            article,
            receivedAt,
            { direct: true, zammad_customer_id: customer_id },
          ],
        ),
      );
      await inbound.complete(event, lease, "PROCESSED", false);
      assert.equal(
        await tx(
          async (c) =>
            (
              await c.query(
                "SELECT app.meta_customer_window_open($1,$2,$3) AS open",
                [connectionId, recipient, clock],
              )
            ).rows[0].open,
        ),
        true,
      );
    },
    async verifyGroupCalendarRouting({
      externalGroupId,
      calendarId,
      normalGroupId,
      afterHoursGroupId,
    }) {
      const wahaConnectionId = randomUUID();
      const wahaSessionId = randomUUID();
      const groupId = randomUUID();
      const ruleFamilyId = randomUUID();
      const ruleSetId = randomUUID();
      const name = "Calendar routing fixture";
      const normalAcknowledgement = "Received";
      const afterHoursAcknowledgement = "After hours";
      // Both UTC instants are still Saturday in New York.
      const firstArrival = "2026-03-08T04:31:00Z";
      const arrivals = [
        {
          instant: firstArrival,
          groupId: normalGroupId,
          acknowledgement: normalAcknowledgement,
        },
        {
          instant: "2026-03-08T04:46:00Z",
          groupId: afterHoursGroupId,
          acknowledgement: afterHoursAcknowledgement,
        },
      ];

      await withFixtureTenant(admin, tenantId, async () => {
        await admin.query(
          "UPDATE tenant_settings SET group_disclosure_enabled=false WHERE tenant_id=$1",
          [tenantId],
        );
        await admin.query(
          `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
          VALUES($1,$2,$3,'WAHA','GOWS','WORKING','secret://fixture/calendar/waha')`,
          [wahaConnectionId, tenantId, name],
        );
        await admin.query(
          `INSERT INTO provider_sessions(id,tenant_id,connection_id,opaque_session_id,state,session_storage_reference)
          VALUES($1,$2,$3,'calendar-waha','WORKING','fixture://calendar/session')`,
          [wahaSessionId, tenantId, wahaConnectionId],
        );
        await admin.query(
          `SELECT worker_key FROM app.report_waha_worker_heartbeat(
            'calendar-waha','GOWS','http://waha.example.invalid:3000',
            'secret://fixture/calendar/worker',100,'STABLE',NULL,300,true,now(),NULL)`,
        );
        const assignment = await admin.query(
          "SELECT worker_key FROM app.acquire_waha_session_assignment($1,'GOWS',interval '5 minutes')",
          [wahaSessionId],
        );
        assert.deepEqual(assignment.rows, [{ worker_key: "calendar-waha" }]);
        await admin.query(
          `INSERT INTO webhook_routes(tenant_id,connection_id,provider,route_token_sha256,
            hmac_secret_reference,state,admission_opened_at)
          VALUES($1,$2,'WAHA',$3,$4,'ACTIVE',$5)`,
          [
            tenantId,
            wahaConnectionId,
            sha256(name),
            wahaWebhookSecretReference(tenantId, wahaConnectionId),
            firstArrival,
          ],
        );
        await admin.query(
          `INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name,sync_state,last_synced_at)
          VALUES($1,$2,$3,$4,$5,'ACTIVE',now())`,
          [groupId, tenantId, wahaConnectionId, externalGroupId, name],
        );
        await admin.query(
          "INSERT INTO rule_families(id,tenant_id,name,created_by) VALUES($1,$2,$3,$4)",
          [ruleFamilyId, tenantId, name, userId],
        );
        await admin.query(
          `INSERT INTO rule_sets(id,tenant_id,family_id,name,version,state,revision,snapshot_sha256,created_by,activated_by,activated_at)
          VALUES($1,$2,$3,$4,1,'ACTIVE',1,$5,$6,$6,now())`,
          [ruleSetId, tenantId, ruleFamilyId, name, sha256(name), userId],
        );
        await admin.query(
          `INSERT INTO trigger_rules(tenant_id,rule_set_id,name,matcher_type,pattern,matcher_options,priority,enabled)
          VALUES($1,$2,'Ten digits','exact_length',$3,'{"digitLength":10}',1,true)`,
          [tenantId, ruleSetId, "\\b\\d{10}\\b"],
        );
        await admin.query(
          `INSERT INTO group_bindings(tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,
            default_priority,assignment_mode,business_hours_mode,business_hours_calendar_id,
            after_hours_zammad_group_id,acknowledgement_template,after_hours_acknowledgement_template,
            agent_prefix,retention_days,state)
          VALUES($1,$2,$3,$4,'normal','zammad_auto','ZAMMAD_CALENDAR',$5,$6,$7,$8,'Agent:',30,'ACTIVE')`,
          [
            tenantId,
            groupId,
            ruleSetId,
            normalGroupId,
            calendarId,
            afterHoursGroupId,
            normalAcknowledgement + " {{tickets}}",
            afterHoursAcknowledgement + " {{tickets}}",
          ],
        );
      });

      const routing = new InboundProcessor(inbound, {
        resolve: async (reference) => {
          assert.equal(reference, zammadSecretRef);
          return { token: serviceToken };
        },
      });
      const ticketIds = new Set();
      const ticketCalendarIds = [];
      for (const [index, arrival] of arrivals.entries()) {
        const id = `calendar-boundary-${index}`;
        const payload = {
          event: "message",
          payload: {
            id,
            chatId: externalGroupId,
            participant: "447700900002@c.us",
            body: `Shipment ${1000000001 + index}`,
            source: "app",
            fromMe: false,
            timestamp: Date.parse(arrival.instant) / 1000,
          },
        };
        await withFixtureTenant(admin, tenantId, () =>
          admin.query(
            `INSERT INTO event_inbox(tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at)
            VALUES($1,$2,'WAHA',$3,'message',$4,$5,'ACCEPTED',$6)`,
            [
              tenantId,
              wahaConnectionId,
              id,
              payload,
              sha256(JSON.stringify(payload)),
              arrival.instant,
            ],
          ),
        );
        const drained = await routing.drainTenant(tenantId);
        const result = await admin.query(
          `SELECT event.status, event.safe_error, delivery.zammad_ticket_id, delivery.message_body, delivery.state
            FROM event_inbox event LEFT JOIN delivery_outbox delivery
              ON delivery.tenant_id=event.tenant_id AND delivery.connection_id=event.connection_id
              AND delivery.reply_to_message_id=event.provider_event_id
            WHERE event.tenant_id=$1 AND event.connection_id=$2 AND event.provider_event_id=$3`,
          [tenantId, wahaConnectionId, id],
        );
        assert.equal(result.rows.length, 1, arrival.instant);
        const delivery = result.rows[0];
        assert.equal(
          delivery.status,
          "PROCESSED",
          delivery.safe_error ?? arrival.instant,
        );
        assert.deepEqual(drained, { events: 1, acknowledgements: 1 });
        assert.equal(delivery.state, "QUEUED", arrival.instant);
        assert.match(delivery.zammad_ticket_id, /^[1-9]\d*$/u);
        const response = await fetch(
          `${zammadOrigin}/api/v1/tickets/${delivery.zammad_ticket_id}`,
          {
            headers: { Authorization: `Token token=${serviceToken}` },
            signal: AbortSignal.timeout(15_000),
          },
        );
        assert.equal(response.status, 200, "Read the routed Zammad ticket");
        const ticket = await response.json();
        assert.deepEqual(
          {
            groupId: String(ticket.group_id),
            acknowledgement: delivery.message_body,
          },
          {
            groupId: arrival.groupId,
            acknowledgement: `${arrival.acknowledgement} ${ticket.number}`,
          },
          `Group routing at ${arrival.instant}`,
        );
        ticketIds.add(ticket.id);
        ticketCalendarIds.push(
          String(ticket.wasalx_business_hours_calendar_id),
        );
      }
      assert.equal(
        ticketIds.size,
        arrivals.length,
        "Each inbound message opens a new ticket",
      );
      assert.deepEqual(ticketCalendarIds, [calendarId, calendarId]);
    },
    async selectPaymentResponsibility() {
      const binding = metaBillingDiagnosticBinding(
        secretReference,
        { id: sessionId, opaqueSessionId: phoneId, providerStateData },
        appId,
      );
      const { operation } = await tx((client) =>
        requestMetaCustomerPolicy(client, {
          tenantId,
          connectionId,
          userId,
          binding,
          proof,
          idempotencyKey: randomUUID(),
          expectedRevision: 0,
          requestId: "ticket-template-payment",
        }),
      );
      const lease = randomUUID();
      const [job] = await operations.claim(tenantId, lease, 1);
      assert.equal(job.id, operation.id);
      const funding = metaAccountFundingProof(
        wabaId,
        { id: wabaId, owner_business: { id: businessId } },
        { id: wabaId, primary_funding_id: "synthetic-funding" },
      );
      await operations.completeMetaBillingDiagnostic(
        job,
        lease,
        appId,
        funding.diagnostic,
        funding.funding,
      );
    },
    drain: () => processor.drainTenant(tenantId),
    async deliver(receipt) {
      assert.equal(receipt.acceptance, "ACCEPTED");
      const payload = {
        object: "whatsapp_business_account",
        entry: [
          {
            id: wabaId,
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { phone_number_id: phoneId },
                  statuses: [
                    {
                      id: receipt.id,
                      status: "delivered",
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      recipient_id: receipt.to,
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      const { event, lease } = await ingest(payload);
      assert.equal(event.eventType, "message.status");
      const [status] = await adapter.normalizeReceipts(
        connectionId,
        event.payload,
      );
      assert.equal(status.externalMessageId, receipt.id);
      assert.equal(
        await inbound.applyDeliveryReceipt(event, status),
        "APPLIED",
      );
      await inbound.complete(event, lease, "PROCESSED", false);
      await processor.drainTenant(tenantId);
    },
  };
}
