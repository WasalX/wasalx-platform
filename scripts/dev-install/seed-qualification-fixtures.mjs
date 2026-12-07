import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const tenantId = "00000000-0000-4000-8000-000000000001";
const ownerId = "00000000-0000-4000-8000-000000000002";
const fixtureId = (sequence) =>
  `13170000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
const connectionId = fixtureId(1);
const ruleSetId = fixtureId(3);
const rules = [
  {
    name: "Synthetic order number",
    matcherType: "exact_length",
    pattern: "[0-9]{10}",
    matcherOptions: { digitLength: 10 },
    priority: 1,
    enabled: true,
    savedExamples: [],
  },
];
export const threads = [
  {
    groupId: fixtureId(11),
    bindingId: fixtureId(12),
    correlationId: fixtureId(13),
    externalGroup: "12025550141-1317@g.us",
    groupName: "Order updates / تحديثات الطلبات",
    reference: "1317000001",
    title: "Synthetic order status",
    question: "Can you check the status of sample order 1317000001?",
    replies: [
      {
        id: fixtureId(14),
        body: "Your sample order has been packed.",
        state: "DELIVERED",
      },
      {
        id: fixtureId(15),
        body: "The sample shipment is on its way.",
        state: "SENT",
      },
    ],
  },
  {
    groupId: fixtureId(21),
    bindingId: fixtureId(22),
    correlationId: fixtureId(23),
    externalGroup: "12025550142-1317@g.us",
    groupName: "Product support / دعم المنتجات",
    reference: "1317000002",
    title: "استفسار تجريبي عن المنتج",
    question: "هل يمكنكم مساعدتي في إعداد المنتج التجريبي؟",
    replies: [
      {
        id: fixtureId(24),
        body: "يمكننا مساعدتك في إعداد المنتج التجريبي.",
        state: "FAILED_TERMINAL",
      },
    ],
  },
];

const literal = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const nativeId = (value) =>
  typeof value === "string" && /^[1-9]\d{0,9}$/u.test(value);

export function parseSeedArgs(args) {
  const [guard, project, groupId] = args;
  if (
    args.length !== 3 ||
    guard !== "--synthetic-dev" ||
    !/^[a-z0-9][a-z0-9_-]{0,62}$/u.test(project ?? "") ||
    !nativeId(groupId)
  ) {
    throw new Error(
      "Usage: node scripts/dev-install/seed-qualification-fixtures.mjs --synthetic-dev <compose-project> <zammad-group-id>",
    );
  }
  return { project, groupId };
}

const scope = `SET LOCAL standard_conforming_strings = on;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';
SELECT set_config('app.tenant_id', ${literal(tenantId)}, true);`;

const readiness = `
  SELECT jsonb_build_object(
    'instanceId', z.id,
    'activated', COALESCE(z.state = 'WORKING' AND z.last_healthy_at IS NOT NULL, false),
    'nativeOwnerId', p.native_user_id,
    'ownerRevision', p.revision
  )
  FROM tenants t
  JOIN tenant_settings s ON s.tenant_id = t.id
  JOIN tenant_memberships m ON m.tenant_id = t.id AND m.role = 'tenant_owner' AND m.state = 'ACTIVE'
  JOIN users u ON u.id = m.user_id
  LEFT JOIN zammad_instances z ON z.tenant_id = t.id
  LEFT JOIN native_membership_projections p ON p.tenant_id = t.id AND p.zammad_instance_id = z.id
    AND p.user_id = u.id AND p.oidc_subject = u.oidc_subject AND p.email = u.email
    AND p.role = m.role AND p.member_state = m.state AND p.sync_state = 'READY'
    AND p.applied_revision = p.revision AND s.native_membership_sync_enabled
  WHERE t.id = app.current_tenant_id() AND t.slug = 'qualification-workspace' AND t.state = 'ACTIVE'
    AND u.id = ${literal(ownerId)} AND right(u.email, 13) = '@example.test'`;

export const readinessSql = `BEGIN READ ONLY; ${scope} ${readiness}; COMMIT;`;

function verifyNativeReceipt(result, groupId) {
  const tickets = result?.tickets;
  if (
    !nativeId(groupId) ||
    result?.groupId !== groupId ||
    !Array.isArray(tickets) ||
    tickets.length !== threads.length ||
    !threads.every((thread, index) => {
      const ticket = tickets[index];
      return (
        ticket?.reference === thread.reference &&
        nativeId(ticket.id) &&
        typeof ticket.number === "string" &&
        /^\d{1,32}$/u.test(ticket.number) &&
        Array.isArray(ticket.articleIds) &&
        ticket.articleIds.length === thread.replies.length &&
        Array.from(ticket.articleIds).every(nativeId)
      );
    }) ||
    new Set(tickets.map((ticket) => ticket.id)).size !== tickets.length ||
    new Set(tickets.flatMap((ticket) => ticket.articleIds)).size !==
      threads.reduce((count, thread) => count + thread.replies.length, 0)
  ) {
    throw new Error("The native qualification ticket receipt is invalid.");
  }
  return tickets;
}

export function fixtureSql(admission, groupId, receipt) {
  const tickets = verifyNativeReceipt(receipt, groupId);
  const { instanceId, activated, nativeOwnerId, ownerRevision } = admission;
  if (
    typeof instanceId !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(instanceId) ||
    typeof activated !== "boolean" ||
    !(nativeOwnerId === null || nativeId(nativeOwnerId)) ||
    !(ownerRevision === null || Number.isSafeInteger(ownerRevision))
  ) {
    throw new Error("The qualification database admission is invalid.");
  }
  const expectedAdmission = {
    instanceId,
    activated,
    nativeOwnerId,
    ownerRevision,
  };
  const owner = literal(ownerId);
  const connection = literal(connectionId);
  const ruleSet = literal(ruleSetId);
  const ruleFamily = literal(fixtureId(2));
  const group = literal(groupId);
  const tenant = "app.current_tenant_id()";
  const ruleName = "'Synthetic order routing'";
  const rule = rules[0];
  const ruleSnapshot = `${literal(JSON.stringify(rules))}::jsonb`;
  const requestId = "'synthetic-dev-qualification-v1'";

  return `BEGIN;
    ${scope}
    SELECT pg_advisory_xact_lock(hashtextextended(${requestId}, 0));
    DO $guard$
    DECLARE actual jsonb := (${readiness});
    BEGIN
      IF actual IS DISTINCT FROM ${literal(JSON.stringify(expectedAdmission))}::jsonb
         OR actual->>'activated' <> 'true' OR actual->>'nativeOwnerId' IS NULL THEN
        RAISE EXCEPTION 'Qualification tenant or verified operator changed';
      END IF;
    END
    $guard$;

    INSERT INTO connections (id, tenant_id, name, provider, engine, phone_e164, state, secret_reference)
    VALUES (${connection}, ${tenant}, 'Synthetic qualification snapshot', 'WAHA', 'GOWS', '+12025550143',
      'REVOKED', ${literal(`secret://tenants/${tenantId}/connections/${connectionId}/credentials`)})
    ON CONFLICT (id) DO NOTHING;
    DO $guard$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM connections WHERE id = ${connection} AND tenant_id = ${tenant}
          AND provider = 'WAHA' AND state = 'REVOKED'
      ) OR EXISTS (SELECT 1 FROM provider_sessions WHERE connection_id = ${connection})
        OR EXISTS (SELECT 1 FROM webhook_routes WHERE connection_id = ${connection}) THEN
        RAISE EXCEPTION 'The fixture connection must be inert';
      END IF;
    END
    $guard$;

    INSERT INTO rule_families (id, tenant_id, name, created_by)
    VALUES (${ruleFamily}, ${tenant}, ${ruleName}, ${owner})
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO rule_sets (id, tenant_id, family_id, name, version, state, revision,
      snapshot_sha256, created_by, activated_by, activated_at)
    VALUES (${ruleSet}, ${tenant}, ${ruleFamily}, ${ruleName}, 1, 'ACTIVE', 2,
      encode(digest(${ruleSnapshot}::text, 'sha256'), 'hex'), ${owner}, ${owner}, now())
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO trigger_rules (id, tenant_id, rule_set_id, name, matcher_type, pattern,
      matcher_options, priority, enabled, saved_examples)
    VALUES (${literal(fixtureId(4))}, ${tenant}, ${ruleSet}, ${literal(rule.name)},
      ${literal(rule.matcherType)}, ${literal(rule.pattern)}, ${literal(JSON.stringify(rule.matcherOptions))},
      ${rule.priority}, ${rule.enabled}, ${literal(JSON.stringify(rule.savedExamples))})
    ON CONFLICT (id) DO NOTHING;

    ${threads
      .map((thread, index) => {
        const binding = literal(thread.bindingId);
        const whatsappGroup = literal(thread.groupId);
        const ticket = tickets[index];
        const ticketId = literal(ticket.id);
        return `
    INSERT INTO whatsapp_groups (id, tenant_id, connection_id, external_group_id, display_name,
      participant_count, participant_count_known, last_synced_at)
    VALUES (${whatsappGroup}, ${tenant}, ${connection}, ${literal(thread.externalGroup)},
      ${literal(thread.groupName)}, 3, true, now())
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO group_bindings (id, tenant_id, whatsapp_group_id, rule_set_id, zammad_group_id,
      default_priority, assignment_mode, acknowledgement_template, agent_prefix, retention_days, state)
    VALUES (${binding}, ${tenant}, ${whatsappGroup}, ${ruleSet}, ${group},
      'normal', 'zammad_auto', 'Sample order received / تم استلام الطلب التجريبي', 'Support', 30, 'ACTIVE')
    ON CONFLICT (id) DO NOTHING;
    SELECT app.record_group_binding_version(${binding}, 1, ${owner}, ${requestId})
    WHERE NOT EXISTS (
      SELECT 1 FROM group_binding_versions WHERE tenant_id = ${tenant} AND group_binding_id = ${binding}
    );
    INSERT INTO case_correlations (id, tenant_id, group_binding_id, normalized_reference,
      zammad_ticket_id, zammad_ticket_number, state)
    VALUES (${literal(thread.correlationId)}, ${tenant}, ${binding}, ${literal(thread.reference)},
      ${ticketId}, ${literal(ticket.number)}, 'OPEN')
    ON CONFLICT (id) DO NOTHING;

    DO $guard$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM case_correlations c
        JOIN group_bindings b ON b.tenant_id = c.tenant_id AND b.id = c.group_binding_id
        WHERE c.tenant_id = ${tenant} AND c.id = ${literal(thread.correlationId)}
          AND c.zammad_ticket_id = ${ticketId} AND c.zammad_ticket_number = ${literal(ticket.number)}
          AND b.id = ${binding} AND b.zammad_group_id = ${group}
      ) THEN
        RAISE EXCEPTION 'The qualification ticket or routing team changed';
      END IF;
    END
    $guard$;

    ${thread.replies
      .map(
        (reply, replyIndex) => `
    INSERT INTO delivery_outbox (id, tenant_id, connection_id, group_binding_id, zammad_ticket_id,
      zammad_article_id, message_body, content_type, idempotency_key, state, attempts,
      external_message_id, safe_error)
    VALUES (${literal(reply.id)}, ${tenant}, ${connection}, ${binding}, ${ticketId},
      ${literal(ticket.articleIds[replyIndex])}, ${literal(reply.body)}, 'text/plain',
      ${literal(`synthetic-dev:${reply.id}`)}, ${literal(reply.state)}, 1,
      ${reply.state === "FAILED_TERMINAL" ? "NULL, 'Synthetic provider refusal'" : `${literal(`synthetic-dev:${reply.id}`)}, NULL`})
    ON CONFLICT (id) DO NOTHING;`,
      )
      .join("\n")}`;
      })
      .join("\n")}
    INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, request_id)
    VALUES (${literal(fixtureId(5))}, ${tenant}, 'SYSTEM', 'qualification-fixture',
      'qualification.fixtures_seeded', 'tenant', ${literal(tenantId)}, ${requestId})
    ON CONFLICT (id) DO NOTHING;
    COMMIT;`;
}

function docker(args, step, input) {
  const result = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 256 * 1024,
  });
  if (result.status !== 0) throw new Error(step);
  return result.stdout.trim();
}

function container(project, service) {
  const id = docker(
    [
      "ps",
      "--no-trunc",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${project}`,
      "--filter",
      `label=com.docker.compose.service=${service}`,
    ],
    "Could not identify running Compose services.",
  );
  if (!/^[a-f0-9]{64}$/u.test(id))
    throw new Error(`Expected one running ${service} container.`);
  return id;
}

function lastJson(output) {
  const line = output.split("\n").at(-1);
  return line?.startsWith("{") ? JSON.parse(line) : null;
}

function run(args) {
  const { project, groupId } = parseSeedArgs(args);
  const postgres = container(project, "postgres");
  const psql = (sql, step) =>
    docker(
      [
        "exec",
        "-i",
        postgres,
        "psql",
        "-XqAt",
        "--set=ON_ERROR_STOP=1",
        "-U",
        "wasalx",
        "-d",
        "wasalx",
      ],
      step,
      sql,
    );
  const admission = lastJson(
    psql(readinessSql, "Cannot read the synthetic qualification database."),
  );
  if (!admission?.activated)
    throw new Error(
      "The synthetic qualification workspace needs a verified Zammad activation.",
    );
  if (!nativeId(admission.nativeOwnerId))
    throw new Error(
      "Complete account linking and WasalX automation setup as the synthetic owner.",
    );

  const proxy = container(project, "zammad-nginx");
  if (
    docker(
      ["inspect", "--format", "{{.State.Health.Status}}", proxy],
      "Cannot verify Zammad health.",
    ) !== "healthy"
  ) {
    throw new Error("Wait for the qualification Zammad health check to pass.");
  }
  const native = container(project, "zammad-railsserver");
  const input = {
    tenantId,
    ownerId,
    connectionId,
    groupId,
    admission,
    threads,
  };
  const receipt = lastJson(
    docker(
      [
        "exec",
        "-i",
        native,
        "bundle",
        "exec",
        "rails",
        "runner",
        "-",
        Buffer.from(JSON.stringify(input)).toString("base64"),
      ],
      "Zammad fixture failed. Verify the synthetic owner and the selected team's automation access, then rerun.",
      readFileSync(
        new URL("./seed-qualification-tickets.rb", import.meta.url),
        "utf8",
      ),
    ),
  );
  psql(
    fixtureSql(admission, groupId, receipt),
    "Control-plane fixture transaction failed. Check qualification schema and fixture identity conflicts.",
  );
  console.log(
    "Synthetic qualification groups, routing, deliveries and Inbox tickets are ready.",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "Invalid fixture readback."
        : error.message,
    );
    process.exitCode = 1;
  }
}
