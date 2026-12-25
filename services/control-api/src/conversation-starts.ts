import { createHash } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import {
  assertMetaCredentialProof,
  assertMetaLifecycleAccess,
  parseMetaLifecycleState,
} from "@wasalx/core/meta-account-relation";
import { metaRoutingRuntime } from "@wasalx/core/meta-routing";
import { approvedTicketTemplate } from "@wasalx/core/meta-template-continuity";
import type { MetaCredentialService } from "./meta-credential.service.js";
import type { MetaGroupsClientFactory } from "./meta-groups.client.js";

/** Refusals known before anything is queued. The add-on turns the code into a
 * terminal "nothing was sent" receipt. */
export type ConversationStartRefusal =
  | "CONVERSATION_START_NUMBER_UNAVAILABLE"
  | "CONVERSATION_START_CONTACT_UNAVAILABLE"
  | "CONVERSATION_START_TEMPLATE_CHANGED"
  | "CONVERSATION_START_CONVERSATION_EXISTS";
export function refuseConversationStart(code: ConversationStartRefusal): never {
  throw new ConflictException({
    code,
    message: "The WhatsApp conversation could not be started.",
  });
}

type Connection = {
  id: string;
  name: string;
  phone_e164: string | null;
  secret_reference: string;
  provider_session_id: string;
  phone_id: string;
  account_id: string;
  proof: unknown;
  lifecycle: unknown;
  assignment_id: string;
  flow_version_id: string;
  start_node: string;
};
type Services = {
  credentials: MetaCredentialService;
  clients: MetaGroupsClientFactory;
};
export type StartConversation = {
  id: string;
  state: string;
  ticketId: string;
  ticketNumber: string;
};

const appId = () => process.env.META_APP_ID ?? "";
const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

/** Official numbers that can receive replies in a workspace conversation. */
export async function startConnections(
  client: PoolClient,
  tenantId: string,
  connectionId?: string,
): Promise<Connection[]> {
  return (
    await client.query<Connection>(
      `SELECT connection.id,connection.name,connection.phone_e164,connection.secret_reference,
      session.id AS provider_session_id,session.opaque_session_id AS phone_id,session.provider_state_data->>'wabaId' AS account_id,
      session.provider_state_data->'metaAccountProof' AS proof,session.provider_state_data->'metaLifecycle' AS lifecycle,
      assignment.id AS assignment_id,assignment.flow_version_id,version.definition->>'start' AS start_node
    FROM connections connection
    JOIN provider_sessions session ON session.tenant_id=connection.tenant_id AND session.connection_id=connection.id
      AND session.ownership_state='ACTIVE' AND session.state='WORKING'
    JOIN bot_assignments assignment ON assignment.tenant_id=connection.tenant_id AND assignment.connection_id=connection.id
      AND assignment.state='ACTIVE'
    JOIN bot_flow_versions version ON version.tenant_id=assignment.tenant_id AND version.id=assignment.flow_version_id
    WHERE connection.tenant_id=$1 AND ($2::uuid IS NULL OR connection.id=$2) AND connection.provider='META'
      AND connection.state='WORKING' AND session.provider_state_data->>'wabaId' IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM connection_operations operation WHERE operation.tenant_id=connection.tenant_id
        AND operation.connection_id=connection.id AND operation.operation_type IN ('PAUSE','DISCONNECT')
        AND operation.state IN ('STAGED','QUEUED','RUNNING','FAILED_RETRYABLE'))
    ORDER BY lower(connection.name),connection.id LIMIT 50`,
      [tenantId, connectionId ?? null],
    )
  ).rows;
}

/** The standard routing guard without its customer-message proof. */
async function routeAvailable(
  client: PoolClient,
  connection: Connection,
  participantId: string | null,
) {
  try {
    const lifecycle = parseMetaLifecycleState(
      connection.lifecycle ?? undefined,
    );
    assertMetaLifecycleAccess(lifecycle);
    const current = (
      await client.query<{
        revision_matches: boolean;
        blocked: boolean;
        unresolved_hold: boolean;
      }>("SELECT * FROM app.meta_lifecycle_guard($1,$2,$3,$4,$5,$6)", [
        connection.id,
        connection.provider_session_id,
        connection.phone_id,
        connection.account_id,
        appId(),
        lifecycle?.revision ?? 0,
      ])
    ).rows;
    if (
      current.length !== 1 ||
      !current[0]!.revision_matches ||
      current[0]!.blocked ||
      current[0]!.unresolved_hold
    )
      return false;
    const runtime = JSON.stringify(metaRoutingRuntime(process.env));
    const route = (
      await client.query<{ allowed: boolean }>(
        `SELECT guard.allowed AND app.meta_direct_identity_guard($1,$2,$3,$4,$5) AS allowed
      FROM app.meta_direct_routing_guard($1,$2,$3,$4,$5,$6,$7::jsonb,NULL::bigint,NULL::uuid[],NULL::uuid,false,true) guard`,
        [
          connection.id,
          connection.provider_session_id,
          connection.phone_id,
          connection.account_id,
          participantId,
          appId(),
          runtime,
        ],
      )
    ).rows[0];
    return route?.allowed === true;
  } catch (error) {
    if (
      typeof (error as { code?: unknown }).code === "string" &&
      /^[0-9A-Z]{5}$/u.test((error as { code: string }).code)
    )
      throw error;
    return false;
  }
}

/** Read the approved templates of one connection while its account proof stays current. */
async function connectionTemplates(
  client: PoolClient,
  tenantId: string,
  connection: Connection,
  services: Services,
) {
  try {
    const expected = JSON.stringify(connection);
    const assertCurrent = async () => {
      const current = (
        await startConnections(client, tenantId, connection.id)
      )[0];
      if (
        !current ||
        JSON.stringify(current) !== expected ||
        !(await routeAvailable(client, current, null))
      )
        throw new Error("Connection changed");
    };
    await assertCurrent();
    const token = await services.credentials.resolveAccessToken(
      connection.secret_reference,
      { tenantId, connectionId: connection.id },
    );
    if (
      !assertMetaCredentialProof(connection.proof, {
        appId: appId(),
        accessToken: token,
      })
    )
      throw new Error("Account proof is unavailable");
    const inventory = await services.clients
      .create(token, connection.phone_id, assertCurrent)
      .templateInventory(connection.account_id);
    if (!inventory.complete) throw new Error("Incomplete template inventory");
    return inventory.items.flatMap((item) => {
      const approved = approvedTicketTemplate(item);
      return approved ? [approved] : [];
    });
  } catch {
    throw new ServiceUnavailableException(
      "The approved templates could not be verified",
    );
  }
}

export async function conversationStartOptions(
  client: PoolClient,
  input: { tenantId: string; connectionId?: string; query: string },
  services: Services,
) {
  const all = (
    await client.query<{ id: string; name: string; phone_e164: string | null }>(
      `SELECT id,name,phone_e164 FROM connections
    WHERE tenant_id=$1 AND provider='META' AND state<>'REVOKED' ORDER BY lower(name),id LIMIT 50`,
      [input.tenantId],
    )
  ).rows;
  const ready = new Map<string, Connection>();
  for (const connection of await startConnections(client, input.tenantId))
    if (await routeAvailable(client, connection, null))
      ready.set(connection.id, connection);
  const selectedId =
    input.connectionId ?? all.find((row) => ready.has(row.id))?.id;
  if (input.connectionId && !all.some((row) => row.id === input.connectionId))
    throw new NotFoundException("WhatsApp number was not found");
  const selected = selectedId ? ready.get(selectedId) : undefined;
  let templates: Awaited<ReturnType<typeof connectionTemplates>> = [];
  let templatesState: "READY" | "UNAVAILABLE" = "UNAVAILABLE";
  if (selected) {
    try {
      templates = await connectionTemplates(
        client,
        input.tenantId,
        selected,
        services,
      );
      templatesState = "READY";
    } catch (error) {
      if (!(error instanceof ServiceUnavailableException)) throw error;
    }
  }
  const query = input.query.toLocaleLowerCase();
  return {
    connections: all.map((row) => ({
      id: row.id,
      name: row.name,
      phone: row.phone_e164,
      templates: ready.has(row.id),
    })),
    connection_id: selectedId ?? null,
    templates_state: templatesState,
    templates: templates
      .filter(
        (item) =>
          !query ||
          `${item.name}\n${item.text}`.toLocaleLowerCase().includes(query),
      )
      .slice(0, 200),
  };
}

/** One person keeps one canonical chat ID per connection, also after a number change. */
async function resolveChat(
  client: PoolClient,
  tenantId: string,
  connection: Connection,
  digits: string,
) {
  const rows = (
    await client.query<{
      id: string;
      external_participant_id: string;
      alias_state: string | null;
      current_asset: boolean | null;
    }>(
      `
    SELECT participant.id,participant.external_participant_id,alias.state AS alias_state,
      (alias.provider_session_id=$4 AND alias.phone_number_id=$5 AND alias.waba_id=$6) AS current_asset
    FROM participant_identities participant
    LEFT JOIN meta_direct_identity_aliases alias ON alias.tenant_id=participant.tenant_id AND alias.connection_id=participant.connection_id
      AND alias.participant_identity_id=participant.id AND alias.state<>'RETIRED'
    WHERE participant.tenant_id=$1 AND participant.connection_id=$2
      AND (participant.external_participant_id=$3 OR (alias.kind='PHONE' AND alias.value=$3))`,
      [
        tenantId,
        connection.id,
        digits,
        connection.provider_session_id,
        connection.phone_id,
        connection.account_id,
      ],
    )
  ).rows;
  const participants = new Set(rows.map((row) => row.id));
  if (
    participants.size > 1 ||
    rows.some(
      (row) =>
        row.alias_state !== null &&
        (row.alias_state !== "ACTIVE" || row.current_asset !== true),
    )
  )
    refuseConversationStart("CONVERSATION_START_CONTACT_UNAVAILABLE");
  return {
    chatId: rows[0]?.external_participant_id ?? digits,
    participantId: rows[0]?.id ?? null,
  };
}

async function currentConversation(
  client: PoolClient,
  tenantId: string,
  connectionId: string,
  chatId: string,
): Promise<StartConversation | null> {
  const row = (
    await client.query<{
      id: string;
      state: string;
      ticket_id: string;
      ticket_number: string;
    }>(
      `SELECT id,state,
      zammad_ticket_id AS ticket_id,zammad_ticket_number AS ticket_number FROM bot_conversations
    WHERE tenant_id=$1 AND connection_id=$2 AND external_chat_id=$3 AND zammad_ticket_id IS NOT NULL
    ORDER BY (state<>'RESOLVED') DESC,created_at DESC,id DESC LIMIT 1`,
      [tenantId, connectionId, chatId],
    )
  ).rows[0];
  return row
    ? {
        id: row.id,
        state: row.state,
        ticketId: row.ticket_id,
        ticketNumber: row.ticket_number,
      }
    : null;
}

/** A started conversation without any message from the customer has no window to wait for. */
export async function templateWindowOpen(
  client: PoolClient,
  input: { connectionId: string; groupId: string; conversationId?: string },
) {
  const open = (
    await client.query<{ open: boolean | null }>(
      "SELECT app.meta_customer_window_open($1,$2) AS open",
      [input.connectionId, input.groupId],
    )
  ).rows[0]?.open;
  if ((open !== null && open !== undefined) || !input.conversationId)
    return open;
  return (
    await client.query<{ started: boolean }>(
      "SELECT app.agent_conversation_start_open($1) AS started",
      [input.conversationId],
    )
  ).rows[0]?.started === true
    ? false
    : open;
}

export async function prepareConversationStart(
  client: PoolClient,
  input: {
    tenantId: string;
    connectionId: string;
    phone: string;
    templateId: string;
    templateSha256: string;
    parameterCount: number;
  },
  services: Services,
) {
  const connection = (
    await startConnections(client, input.tenantId, input.connectionId)
  )[0];
  if (!connection)
    refuseConversationStart("CONVERSATION_START_NUMBER_UNAVAILABLE");
  if (connection.phone_e164 === input.phone)
    throw new BadRequestException("The destination is this WhatsApp number");
  const { chatId, participantId } = await resolveChat(
    client,
    input.tenantId,
    connection,
    input.phone.slice(1),
  );
  const conversation = await currentConversation(
    client,
    input.tenantId,
    connection.id,
    chatId,
  );
  const window = await templateWindowOpen(client, {
    connectionId: connection.id,
    groupId: chatId,
    conversationId: conversation?.id,
  });
  // The person can already be answered in that case, or an automation still owns it.
  if (
    conversation &&
    (window === true || !["HUMAN", "RESOLVED"].includes(conversation.state))
  )
    return { state: "EXISTING" as const, ticket_id: conversation.ticketId };
  if (!(await routeAvailable(client, connection, participantId)))
    refuseConversationStart("CONVERSATION_START_NUMBER_UNAVAILABLE");
  const template = (
    await connectionTemplates(client, input.tenantId, connection, services)
  ).find(
    (item) =>
      item.id === input.templateId &&
      item.semanticSha256 === input.templateSha256,
  );
  if (!template || template.parameterCount !== input.parameterCount)
    refuseConversationStart("CONVERSATION_START_TEMPLATE_CHANGED");
  await requireTemplateAccount(client, connection.id, connection.account_id);
  const correlationKey = sha256(
    `${input.tenantId}:${connection.assignment_id}:${chatId}`,
  );
  return {
    state: "READY" as const,
    connection_id: connection.id,
    chat_id: chatId,
    ticket_id: conversation?.ticketId ?? null,
    // The same keys an inbound private message uses, so the reply finds this case and customer.
    correlation_key: correlationKey,
    reference: `BOT-${correlationKey.slice(0, 12).toUpperCase()}`,
    customer_login: `wasalx-${sha256(`${input.tenantId}\u001f${connection.id}\u001f${chatId}`)}`,
    template: {
      name: template.name,
      language: template.language,
      text: template.text,
      parameterCount: template.parameterCount,
    },
  };
}

export async function requireTemplateAccount(
  client: PoolClient,
  connectionId: string,
  accountId: string,
) {
  const account = (
    await client.query<{ retired: boolean }>(
      "SELECT retired FROM app.lock_meta_ticket_template_account_status($1,$2)",
      [connectionId, accountId],
    )
  ).rows[0];
  if (!account)
    throw new ConflictException({
      code: "META_TICKET_TEMPLATE_PAYMENT_RESPONSIBILITY_REQUIRED",
      message:
        "Set payment responsibility for this Meta account before sending a template.",
    });
  if (account.retired)
    throw new ConflictException({
      code: "META_TICKET_TEMPLATE_ACCOUNT_RETIRED",
      message:
        "This Meta account is retired. Ask a workspace administrator to review account access before sending a template.",
    });
}

/** Bind the native ticket as an inbound private message would, owned by a person.
 * The caller queues the template in the same transaction, so neither exists alone. */
export async function bindStartedConversation(
  client: PoolClient,
  input: {
    tenantId: string;
    instanceId: string;
    userId: string;
    connectionId: string;
    chatId: string;
    ticketId: string;
    ticketNumber: string;
    customerId: string;
    requestId: string;
  },
) {
  const connection = (
    await startConnections(client, input.tenantId, input.connectionId)
  )[0];
  if (!connection)
    refuseConversationStart("CONVERSATION_START_NUMBER_UNAVAILABLE");
  const routeKey = `${input.tenantId}:${connection.assignment_id}:${input.chatId}`;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    routeKey,
  ]);
  const participant = (
    await client.query<{ id: string }>(
      `SELECT id FROM participant_identities
    WHERE tenant_id=$1 AND connection_id=$2 AND external_participant_id=$3`,
      [input.tenantId, connection.id, input.chatId],
    )
  ).rows[0];
  if (!participant && !/^[1-9][0-9]{6,14}$/u.test(input.chatId))
    refuseConversationStart("CONVERSATION_START_CONTACT_UNAVAILABLE");
  const current = await currentConversation(
    client,
    input.tenantId,
    connection.id,
    input.chatId,
  );
  if (
    current &&
    current.state !== "RESOLVED" &&
    current.ticketId !== input.ticketId
  )
    refuseConversationStart("CONVERSATION_START_CONVERSATION_EXISTS");
  if (current && current.state !== "RESOLVED") return;
  const taken = await client.query(
    `SELECT 1 FROM bot_conversations WHERE tenant_id=$1 AND zammad_ticket_id=$2
      AND (connection_id<>$3 OR external_chat_id<>$4)
    UNION ALL SELECT 1 FROM case_correlations WHERE tenant_id=$1 AND zammad_ticket_id=$2 LIMIT 1`,
    [input.tenantId, input.ticketId, connection.id, input.chatId],
  );
  if (taken.rowCount)
    refuseConversationStart("CONVERSATION_START_CONVERSATION_EXISTS");
  if (!(await routeAvailable(client, connection, participant?.id ?? null)))
    refuseConversationStart("CONVERSATION_START_NUMBER_UNAVAILABLE");
  const conversation = (
    await client.query<{ id: string }>(
      `INSERT INTO bot_conversations
    (tenant_id,assignment_id,connection_id,flow_version_id,external_chat_id,state,current_node_id,normalized_reference,
     zammad_ticket_id,zammad_ticket_number,zammad_customer_id,last_activity_at,human_ownership_epoch,human_pause_started_at)
    VALUES ($1,$2,$3,$4,$5,'HUMAN',$6,$7,$8,$9,$10,now(),1,now()) RETURNING id`,
      [
        input.tenantId,
        connection.assignment_id,
        connection.id,
        connection.flow_version_id,
        input.chatId,
        connection.start_node,
        `BOT-${sha256(routeKey).slice(0, 12).toUpperCase()}`,
        input.ticketId,
        input.ticketNumber,
        input.customerId,
      ],
    )
  ).rows[0]!;
  await client.query(
    `INSERT INTO agent_conversation_starts (tenant_id,conversation_id,connection_id,provider_session_id,app_id,runtime_binding)
    VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      input.tenantId,
      conversation.id,
      connection.id,
      connection.provider_session_id,
      appId(),
      metaRoutingRuntime(process.env),
    ],
  );
  await client.query(
    `INSERT INTO bot_conversation_events (tenant_id,conversation_id,event_kind,safe_metadata)
    VALUES ($1,$2,'HANDOFF_COMPLETED',$3)`,
    [
      input.tenantId,
      conversation.id,
      {
        cause: "AGENT_STARTED",
        native_actor_id: input.userId,
        human_ownership_epoch: 1,
      },
    ],
  );
  await client.query(
    `INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,new_value)
    VALUES ($1,'ZAMMAD_AGENT',$2,'conversation.started','bot_conversation',$3,$4,$5)`,
    [
      input.tenantId,
      input.userId,
      conversation.id,
      input.requestId,
      { ticket_id: input.ticketId, connection_id: connection.id },
    ],
  );
}
