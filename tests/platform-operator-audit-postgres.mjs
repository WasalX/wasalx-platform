import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  auditRequestMetadata,
  recordPlatformSecurityEventBestEffort,
} from "../services/control-api/dist/audit.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { PlatformOperationsRepository } from "../services/control-api/dist/platform-operations.repository.js";

const apiDenial = "SELECT app.record_api_denial($1,$2,$3,$4,$5)";
const operatorDenial = "SELECT app.record_operator_denial($1,$2,$3,$4,$5)";
const forbidden = { code: "42501" };

async function verifyGrants(client, allowed) {
  const { rows } = await client.query(`SELECT
    has_schema_privilege(current_user,'app','USAGE') AS schema_usage,
    has_any_column_privilege(current_user,'public.platform_operations_audit_events','INSERT') AS insert_allowed,
    has_any_column_privilege(current_user,'public.platform_operations_audit_events','SELECT') AS select_allowed,
    has_any_column_privilege(current_user,'public.platform_operations_audit_events','UPDATE') AS update_allowed,
    has_table_privilege(current_user,'public.platform_operations_audit_events','DELETE') AS delete_allowed`);
  assert.deepEqual(rows, [
    {
      schema_usage: true,
      insert_allowed: false,
      select_allowed: false,
      update_allowed: false,
      delete_allowed: false,
    },
  ]);
  await assert.rejects(
    client.query(
      `INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,request_id,outcome)
    VALUES ('forged','operator.permission_denied','platform_operator','unknown',$1,'DENIED')`,
      [randomUUID()],
    ),
    forbidden,
  );
  await assert.rejects(
    client.query(
      "UPDATE public.platform_operations_audit_events SET action='tampered'",
    ),
    forbidden,
  );
  await assert.rejects(
    client.query("SELECT * FROM app.operator_resolution_key"),
    forbidden,
  );
  await assert.rejects(
    client.query("SELECT app.operator_resolution_receipt('forged','request')"),
    forbidden,
  );
  if (allowed !== operatorDenial) {
    await assert.rejects(
      client.query(
        "SELECT * FROM app.resolve_operator_for_request('forged','a@example.test','Synthetic',false,'request')",
      ),
      forbidden,
    );
  }
  for (const [statement, action] of [
    [apiDenial, "auth.api_key_rejected"],
    [operatorDenial, "operator.permission_denied"],
  ]) {
    const args = [
      action,
      randomUUID(),
      randomUUID(),
      "203.0.113.0/24",
      "Synthetic",
    ];
    if (statement !== allowed) {
      await assert.rejects(client.query(statement, args), forbidden);
      continue;
    }
    for (const invalid of [
      null,
      "platform.meta_routing.reviewed",
      statement === apiDenial
        ? "operator.permission_denied"
        : "auth.api_key_rejected",
    ]) {
      await assert.rejects(
        client.query(statement, [invalid, ...args.slice(1)]),
        forbidden,
      );
    }
    for (const host of ["203.0.113.7/32", "2001:db8::1/128"]) {
      await assert.rejects(
        client.query(statement, [...args.slice(0, 3), host, null]),
        { code: "22023" },
      );
    }
    await assert.rejects(
      client.query(statement, [...args.slice(0, 4), "a".repeat(513)]),
      { code: "23514" },
    );
  }
}

async function verifyResolvedDenials(admin, platform, operations) {
  const subject = randomUUID();
  const identity = {
    subject,
    email: "operator@example.test",
    displayName: "Synthetic",
  };
  const action = "operator.permission_denied";
  const input = {
    action,
    actorType: "PLATFORM_OPERATOR",
    actorId: subject,
    metadata: { outcome: "DENIED" },
  };
  // The same subject is denied on first sign-in and again without a registration event.
  for (const id of [randomUUID(), randomUUID()]) {
    const roles = await operations.resolveOperatorRoles(identity, false, id);
    assert.deepEqual(roles, []);
    const request = { id, platformOperator: { subject, roles } };
    const event = {
      ...input,
      requestId: id,
      metadata: { ...auditRequestMetadata(request), ...input.metadata },
    };
    for (const [denial, evidence] of [
      [event, undefined],
      [event, [...roles]],
      [{ ...event, actorId: randomUUID() }, roles],
      [{ ...event, requestId: randomUUID() }, roles],
    ]) {
      await assert.rejects(
        operations.recordPlatformSecurityAudit(denial, evidence),
        forbidden,
      );
    }
    await recordPlatformSecurityEventBestEffort(operations, request, input);
    const { rows } = await admin.query(
      `SELECT operator_subject,action,trace_id,failure_code,safe_metadata FROM public.platform_operations_audit_events
        WHERE request_id=$1 AND outcome='DENIED'`,
      [id],
    );
    assert.deepEqual(rows, [
      {
        operator_subject: subject,
        action,
        trace_id: id,
        failure_code: "permission_denied",
        safe_metadata: {},
      },
    ]);
  }
  const id = randomUUID();
  const {
    rows: [{ receipt }],
  } = await platform.query(
    "SELECT receipt FROM app.resolve_operator_for_request($1,$2,$3,false,$4)",
    [subject, identity.email, identity.displayName, id],
  );
  for (const [denial, proof] of [
    ["operator.claims_rejected", receipt],
    ["operator.tenant_header_forbidden", receipt],
    [action, Buffer.alloc(receipt.length)],
  ]) {
    await assert.rejects(
      platform.query(
        "SELECT app.record_operator_denial($1,$2,$2,NULL,NULL,$3,$4)",
        [denial, id, subject, proof],
      ),
      forbidden,
    );
  }
}

export async function verifyPlatformOperatorAudit(
  adminUrl,
  appUrl,
  platformUrl,
  workerConfig,
) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const platform = new Client({ connectionString: platformUrl });
  const worker = new Client(workerConfig);
  const clients = [admin, app, platform, worker];
  const saved = {
    DATABASE_URL: process.env.DATABASE_URL,
    PLATFORM_OPERATIONS_DATABASE_URL:
      process.env.PLATFORM_OPERATIONS_DATABASE_URL,
  };
  process.env.DATABASE_URL = appUrl;
  process.env.PLATFORM_OPERATIONS_DATABASE_URL = platformUrl;
  const database = new DatabaseService();
  const operations = new PlatformOperationsRepository();
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const chain = async () =>
      (
        await platform.query(
          "SELECT app.verify_platform_audit_chain() AS result",
        )
      ).rows[0].result;
    const before = await chain();
    assert.equal(before.valid, true);
    await verifyGrants(app, apiDenial);
    await verifyGrants(platform, operatorDenial);
    await verifyGrants(worker, null);
    assert.deepEqual(await chain(), before);

    const cases = [
      [
        database,
        "auth.missing_or_invalid_credentials",
        "auth.guard",
        "authentication",
        "unknown",
        "missing_or_invalid_credentials",
      ],
      [
        database,
        "auth.api_key_rejected",
        "auth.guard",
        "authentication",
        "unknown",
        "api_key_rejected",
      ],
      [
        database,
        "api_key.scope_denied",
        "unknown",
        "authorization",
        "api_key",
        "api_key_scope_denied",
      ],
      [
        database,
        "permission.denied",
        "unknown",
        "authorization",
        "route",
        "permission_denied",
      ],
      [
        database,
        "rate_limit.public_denied",
        "public-rate-limit",
        "rate_limit",
        "203.0.113.0/24",
        "rate_limited",
      ],
      [
        operations,
        "operator.tenant_header_forbidden",
        "anonymous",
        "platform_operator",
        "unknown",
        "tenant_header_forbidden",
      ],
      [
        operations,
        "operator.claims_rejected",
        "anonymous",
        "platform_operator",
        "unknown",
        "claims_rejected",
      ],
      [
        operations,
        "operator.permission_denied",
        "anonymous",
        "platform_operator",
        "unknown",
        "permission_denied",
      ],
    ];
    for (const [sink, action, actor, targetType, targetId, reason] of cases) {
      const requestId = randomUUID();
      const trace = randomUUID();
      const metadata = auditRequestMetadata({
        id: trace,
        ip: sink === database ? "203.0.113.45" : "2001:db8:1:2::7",
        headers: { "user-agent": "Synthetic" },
      });
      const input = {
        action,
        requestId,
        actorType: "PLATFORM_OPERATOR",
        actorId:
          action === "operator.permission_denied" ? "anonymous" : "forged",
        targetType: "tenant",
        targetId: randomUUID(),
        newValue: { tenantId: randomUUID() },
        metadata: {
          ...metadata,
          failureCode: "forged",
          eventSource: "forged",
          impersonatorSubject: "forged",
        },
      };
      await assert.rejects(
        sink.recordPlatformSecurityAudit(input),
        /Expected a security denial/u,
      );
      await sink.recordPlatformSecurityAudit({
        ...input,
        metadata: { ...input.metadata, outcome: "DENIED" },
      });
      const { rows } = await admin.query(
        `SELECT operator_subject,action,target_type,target_id,safe_metadata,
        request_id,trace_id,client_ip,user_agent,outcome,failure_code,event_source,impersonator_subject
        FROM public.platform_operations_audit_events WHERE request_id=$1`,
        [requestId],
      );
      assert.deepEqual(rows, [
        {
          operator_subject: actor,
          action,
          target_type: targetType,
          target_id: targetId,
          safe_metadata: {},
          request_id: requestId,
          trace_id: trace,
          client_ip: metadata.clientIp,
          user_agent: "Synthetic",
          outcome: "DENIED",
          failure_code: reason,
          event_source: "control_api",
          impersonator_subject: null,
        },
      ]);
      await assert.rejects(
        admin.query(
          "UPDATE public.platform_operations_audit_events SET action='tampered' WHERE request_id=$1",
          [requestId],
        ),
        { code: "42501", message: /append-only/u },
      );
    }
    await verifyResolvedDenials(admin, platform, operations);
    const after = await chain();
    assert.equal(after.valid, true);
    assert.equal(after.entries, before.entries + cases.length + 3); // Registration and two verified denials.
    return {
      insert_allowed: false,
      durable: true,
      append_only: true,
      denials: cases.length + 2,
    };
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([
      database.onModuleDestroy(),
      operations.onModuleDestroy(),
      ...clients.map((client) => client.end()),
    ]);
  }
}
