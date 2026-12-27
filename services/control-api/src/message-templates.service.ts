import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { isUUID } from "class-validator";
import type { PoolClient } from "pg";
import {
  messageTemplateComponents,
  messageTemplateEditable,
  messageTemplateProblems,
  parseMessageTemplateDraft,
  sameMessageTemplate,
  type MessageTemplateCategory,
  type MessageTemplateContent,
  type MessageTemplateDraft,
  type MessageTemplateError,
  type MessageTemplatePage,
  type MessageTemplateSubmissionState,
  type MessageTemplateView,
} from "@wasalx/core/message-template-contract";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import {
  listCursor,
  listLimit,
  takeListPage,
  type ListPageQuery,
} from "./list-pagination.js";
import { MetaCredentialError } from "./meta-credential.service.js";
import {
  MetaGraphClientError,
  type HttpMetaGroupsClient,
} from "./meta-groups.client.js";
import { MetaGroupsService } from "./meta-groups.service.js";
import type { AuthenticatedRequest } from "./types.js";

type TemplateRow = {
  id: string;
  name: string;
  language: string;
  category: MessageTemplateCategory;
  content: MessageTemplateContent;
  revision: number;
  updated_at: Date;
};
type SubmissionRow = {
  template_id: string;
  account_id: string;
  attempt_id: string;
  state: MessageTemplateSubmissionState;
  submitted_revision: number;
  error_code: MessageTemplateError | null;
  provider_template_id: string | null;
  provider_status: string | null;
  provider_status_at: Date | null;
  provider_category: string | null;
  provider_reason: string | null;
  provider_quality: string | null;
};
type NumberRow = {
  id: string;
  name: string;
  phone: string | null;
  ready: boolean;
  account_id: string | null;
};
/** What Meta says about a template now. */
type Observed = {
  id: string;
  status: string;
  category: string;
  reason: string | null;
  quality: string | null;
};
type Outcome =
  | { state: "SUBMITTED"; observed: Observed | "DELETED" }
  | {
      state: "FAILED" | "OUTCOME_UNKNOWN";
      error: MessageTemplateError;
      observed?: Observed;
    };

const templateColumns = "id,name,language,category,content,revision,updated_at";
// A request that never reported back within its time has an unknown outcome.
const submissionColumns = `template_id,account_id,attempt_id,submitted_revision,
  CASE WHEN state='RUNNING' AND expires_at<=clock_timestamp() THEN 'OUTCOME_UNKNOWN' ELSE state END AS state,
  CASE WHEN state='RUNNING' AND expires_at<=clock_timestamp() THEN 'OUTCOME_UNKNOWN' ELSE error_code END AS error_code,
  provider_template_id,provider_status,provider_status_at,provider_category,provider_reason,provider_quality`;

@Injectable()
export class MessageTemplatesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly meta: MetaGroupsService,
  ) {}

  async list(
    request: AuthenticatedRequest,
    query: ListPageQuery,
  ): Promise<MessageTemplatePage> {
    const limit = listLimit(query.limit),
      cursor = listCursor(query.cursor),
      tenantId = request.principal.tenantId;
    return this.database.withTenant(tenantId, async (client) => {
      const numbers = await officialNumbers(client, tenantId);
      const rows = (
        await client.query<TemplateRow>(
          `SELECT ${templateColumns} FROM message_templates
        WHERE tenant_id=$1 AND ($2::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM message_templates WHERE tenant_id=$1 AND id=$2))
        ORDER BY created_at DESC,id DESC LIMIT $3`,
          [tenantId, cursor, limit + 1],
        )
      ).rows;
      const page = takeListPage(rows, limit, (row) => row.id);
      return {
        numbers: numbers.map(({ id, name, phone, ready }) => ({
          id,
          name,
          phone,
          ready,
        })),
        items: await views(client, tenantId, page.items, numbers),
        next_cursor: page.next_cursor,
      };
    });
  }

  async create(request: AuthenticatedRequest, body: unknown) {
    const draft = readDraft(body),
      tenantId = request.principal.tenantId;
    return this.database.withTenant(tenantId, async (client) => {
      const row = (
        await client.query<TemplateRow>(
          `INSERT INTO message_templates(tenant_id,name,language,category,content)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,name,language) DO NOTHING RETURNING ${templateColumns}`,
          [tenantId, draft.name, draft.language, draft.category, draft.content],
        )
      ).rows[0];
      if (!row) throw nameUsed();
      await audit(client, request, "template.created", row.id, summary(row));
      return this.view(client, tenantId, row);
    });
  }

  async update(request: AuthenticatedRequest, id: string, body: unknown) {
    const { expectedRevision, ...rest } = object(body);
    const draft = readDraft(rest),
      tenantId = request.principal.tenantId;
    return this.database.withTenant(tenantId, async (client) => {
      const current = await lockTemplate(
        client,
        tenantId,
        id,
        expectedRevision,
      );
      const submissions = await readSubmissions(client, tenantId, [id]);
      if (submissions.some((item) => item.state === "RUNNING")) throw busy();
      // Meta knows a template by its name and language, so both stay once it was sent.
      if (
        (draft.name !== current.name || draft.language !== current.language) &&
        submissions.length
      )
        throw refused(
          "TEMPLATE_NAME_LOCKED",
          "The name and language cannot change after the template was sent to Meta.",
        );
      const taken = await client.query(
        "SELECT 1 FROM message_templates WHERE tenant_id=$1 AND name=$2 AND language=$3 AND id<>$4",
        [tenantId, draft.name, draft.language, id],
      );
      if (taken.rowCount) throw nameUsed();
      const row = (
        await client.query<TemplateRow>(
          `UPDATE message_templates SET name=$3,language=$4,category=$5,content=$6,
          revision=revision+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING ${templateColumns}`,
          [
            tenantId,
            id,
            draft.name,
            draft.language,
            draft.category,
            draft.content,
          ],
        )
      ).rows[0]!;
      await audit(
        client,
        request,
        "template.updated",
        id,
        summary(row),
        summary(current),
      );
      return this.view(client, tenantId, row);
    });
  }

  /** Removes a template that Meta never received. */
  async remove(request: AuthenticatedRequest, id: string) {
    const tenantId = request.principal.tenantId;
    await this.database.withTenant(tenantId, async (client) => {
      const current = await lockTemplate(client, tenantId, id);
      const submissions = await readSubmissions(client, tenantId, [id]);
      if (
        submissions.some(
          (item) => item.state !== "FAILED" || item.provider_template_id,
        )
      )
        throw refused(
          "TEMPLATE_SENT",
          "A template that Meta has received cannot be deleted here.",
        );
      await client.query(
        "DELETE FROM message_templates WHERE tenant_id=$1 AND id=$2",
        [tenantId, id],
      );
      await audit(
        client,
        request,
        "template.deleted",
        id,
        null,
        summary(current),
      );
    });
    return { deleted: true };
  }

  /** Sends the saved text to Meta for review: a new template, or an edit of the one Meta already has. */
  async submit(request: AuthenticatedRequest, id: string, body: unknown) {
    const { connectionId, expectedRevision } = object(body),
      tenantId = request.principal.tenantId;
    const attemptId = randomUUID();
    const reserved = await this.database.withTenant(
      tenantId,
      async (client) => {
        const number = await readyNumber(client, tenantId, connectionId);
        const template = await lockTemplate(
          client,
          tenantId,
          id,
          expectedRevision,
        );
        const previous = (
          await readSubmissions(client, tenantId, [id], number.account_id)
        ).at(0);
        if (previous?.state === "RUNNING") throw busy();
        if (previous?.state === "OUTCOME_UNKNOWN")
          throw refused(
            "TEMPLATE_CHECK_FIRST",
            "Check what Meta received before sending the template again.",
          );
        const deleted = previous?.provider_status === "DELETED";
        if (
          previous?.state === "SUBMITTED" &&
          previous.submitted_revision === template.revision &&
          !deleted
        )
          return { duplicate: await this.view(client, tenantId, template) };
        const providerId = deleted
          ? null
          : (previous?.provider_template_id ?? null);
        if (providerId && !messageTemplateEditable(previous!.provider_status))
          throw refused(
            "TEMPLATE_STATUS_LOCKED",
            "Meta accepts changes only to approved, rejected or paused templates.",
          );
        if (
          providerId &&
          previous!.provider_status === "APPROVED" &&
          previous!.provider_category !== template.category
        )
          throw refused(
            "TEMPLATE_CATEGORY_LOCKED",
            "Meta does not change the category of an approved template.",
          );
        await client.query(
          `INSERT INTO message_template_submissions
          (tenant_id,template_id,account_id,attempt_id,state,submitted_revision,expires_at)
        VALUES($1,$2,$3,$4,'RUNNING',$5,clock_timestamp()+interval '2 minutes')
        ON CONFLICT(tenant_id,template_id,account_id) DO UPDATE SET attempt_id=EXCLUDED.attempt_id,state='RUNNING',error_code=NULL,
          submitted_revision=EXCLUDED.submitted_revision,expires_at=EXCLUDED.expires_at,provider_template_id=$6`,
          [
            tenantId,
            id,
            number.account_id,
            attemptId,
            template.revision,
            providerId,
          ],
        );
        await audit(client, request, "template.submission_started", id, {
          connection_id: number.id,
          account_id: number.account_id,
          revision: template.revision,
          edit: providerId !== null,
        });
        return {
          template,
          number,
          providerId,
          approved: previous?.provider_status === "APPROVED",
        };
      },
    );
    if ("duplicate" in reserved) return reserved.duplicate!;

    const { template, number, providerId } = reserved;
    const startedAt = new Date();
    let outcome: Outcome;
    try {
      const meta = await this.client(tenantId, number);
      const components = messageTemplateComponents(template.content);
      let observed: Observed;
      if (providerId) {
        await meta.editTemplate(providerId, {
          ...(reserved.approved ? {} : { category: template.category }),
          components,
        });
        observed = {
          id: providerId,
          status: "PENDING",
          category: template.category,
          reason: null,
          quality: null,
        };
        // Meta can approve an edit at once. Without this answer the template shows as in review until the next event.
        const read = await meta
          .findTemplate(number.account_id, template.name, template.language)
          .catch(() => null);
        if (read?.id === providerId) observed = observe(read);
      } else {
        observed = {
          ...(await meta.createTemplate(number.account_id, {
            name: template.name,
            language: template.language,
            category: template.category,
            components,
          })),
          reason: null,
          quality: null,
        };
      }
      outcome = { state: "SUBMITTED", observed };
    } catch (error) {
      outcome = failure(error);
    }
    return this.settle(
      request,
      template.id,
      number,
      attemptId,
      startedAt,
      outcome,
    );
  }

  /** Reads the template from Meta, which also settles a request whose answer was lost. */
  async check(request: AuthenticatedRequest, id: string, body: unknown) {
    const { connectionId } = object(body),
      tenantId = request.principal.tenantId;
    const { template, number, submission } = await this.database.withTenant(
      tenantId,
      async (client) => {
        const number = await readyNumber(client, tenantId, connectionId);
        const template = await lockTemplate(client, tenantId, id);
        const submission = (
          await readSubmissions(client, tenantId, [id], number.account_id)
        ).at(0);
        if (!submission)
          throw refused(
            "TEMPLATE_NOT_SENT",
            "The template was not sent to Meta for this number.",
          );
        if (submission.state === "RUNNING") throw busy();
        return { template, number, submission };
      },
    );
    const startedAt = new Date();
    let found: Awaited<ReturnType<HttpMetaGroupsClient["findTemplate"]>>;
    try {
      found = await (
        await this.client(tenantId, number)
      ).findTemplate(number.account_id, template.name, template.language);
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new ServiceUnavailableException({
        code: "TEMPLATE_CHECK_UNAVAILABLE",
        message: "Meta could not be asked about this template.",
      });
    }
    let outcome: Outcome;
    if (submission.state === "SUBMITTED")
      outcome = {
        state: "SUBMITTED",
        observed: found ? observe(found) : "DELETED",
      };
    else if (!found)
      outcome = {
        state: "FAILED",
        error:
          submission.state === "FAILED"
            ? submission.error_code!
            : "NOT_RECEIVED",
      };
    else if (
      template.revision === submission.submitted_revision &&
      sameMessageTemplate(found.definition.components, template.content)
    )
      outcome = { state: "SUBMITTED", observed: observe(found) };
    // Meta has this template from an earlier request, or somebody else made one with the same name.
    else if (found.id === submission.provider_template_id)
      outcome = {
        state: "FAILED",
        error:
          submission.state === "FAILED"
            ? submission.error_code!
            : "NOT_RECEIVED",
        observed: observe(found),
      };
    else if (
      template.revision !== submission.submitted_revision &&
      submission.state === "OUTCOME_UNKNOWN"
    )
      // The text changed since the request, so it cannot be compared; adopt what Meta has and offer the change.
      outcome = { state: "SUBMITTED", observed: observe(found) };
    else outcome = { state: "FAILED", error: "NAME_TAKEN" };
    return this.settle(
      request,
      id,
      number,
      submission.attempt_id,
      startedAt,
      outcome,
    );
  }

  private async client(
    tenantId: string,
    number: { id: string; account_id: string },
  ) {
    const { accountId, client } = await this.meta.officialClient(
      tenantId,
      number.id,
    );
    if (accountId !== number.account_id)
      throw new MetaGraphClientError(
        "META_CREDENTIAL_CONTEXT_CHANGED",
        "The Meta account changed.",
        false,
        undefined,
        true,
      );
    return client;
  }

  private async settle(
    request: AuthenticatedRequest,
    id: string,
    number: { id: string; account_id: string },
    attemptId: string,
    startedAt: Date,
    outcome: Outcome,
  ) {
    const tenantId = request.principal.tenantId;
    return this.database.withTenant(tenantId, async (client) => {
      const template = await lockTemplate(client, tenantId, id);
      const previous = (
        await readSubmissions(client, tenantId, [id], number.account_id)
      ).at(0);
      if (previous?.attempt_id !== attemptId)
        return this.view(client, tenantId, template);
      const observed =
        outcome.observed === "DELETED"
          ? {
              id: null,
              status: "DELETED",
              category: previous.provider_category,
              reason: null,
              quality: null,
            }
          : outcome.observed;
      // An event that arrived while Meta was answering is newer than the answer.
      await client.query(
        `UPDATE message_template_submissions SET state=$5,error_code=$6,provider_template_id=COALESCE($7,provider_template_id),
          provider_category=COALESCE($8,provider_category),provider_quality=CASE WHEN $9::text IS NULL THEN provider_quality ELSE $12 END,
          provider_status=CASE WHEN $9::text IS NULL OR provider_status_at>$10 THEN provider_status ELSE $9 END,
          provider_reason=CASE WHEN $9::text IS NULL OR provider_status_at>$10 THEN provider_reason ELSE $11 END,
          provider_status_at=CASE WHEN $9::text IS NULL THEN provider_status_at ELSE GREATEST(provider_status_at,$10) END
        WHERE tenant_id=$1 AND template_id=$2 AND account_id=$3 AND attempt_id=$4`,
        [
          tenantId,
          id,
          number.account_id,
          attemptId,
          outcome.state,
          "error" in outcome ? outcome.error : null,
          observed?.id ?? null,
          observed?.category ?? null,
          observed?.status ?? null,
          startedAt,
          observed?.reason ?? null,
          observed?.quality ?? null,
        ],
      );
      const current = (
        await readSubmissions(client, tenantId, [id], number.account_id)
      ).at(0)!;
      const target = {
        connection_id: number.id,
        account_id: number.account_id,
      };
      if (previous.state !== current.state)
        await audit(
          client,
          request,
          {
            SUBMITTED: "template.submitted",
            FAILED: "template.submission_failed",
            OUTCOME_UNKNOWN: "template.submission_interrupted",
            RUNNING: "template.submission_started",
          }[current.state],
          id,
          {
            ...target,
            revision: current.submitted_revision,
            status: current.provider_status,
            error_code: current.error_code,
          },
        );
      else if (previous.provider_status !== current.provider_status)
        await audit(
          client,
          request,
          "template.status_changed",
          id,
          {
            ...target,
            status: current.provider_status,
            reason: current.provider_reason,
          },
          { ...target, status: previous.provider_status },
        );
      return this.view(client, tenantId, template);
    });
  }

  private async view(client: PoolClient, tenantId: string, row: TemplateRow) {
    return (
      await views(
        client,
        tenantId,
        [row],
        await officialNumbers(client, tenantId),
      )
    )[0]!;
  }
}

/** Meta's signed template_status event. The caller has verified it and entered the tenant that owns the account. */
export async function applyTemplateStatusEvent(
  client: PoolClient,
  accountId: string,
  field: string,
  value: unknown,
  time: unknown,
) {
  const event = object(value, false),
    status = { REINSTATED: "APPROVED" }[String(event.event)] ?? event.event;
  // FLAGGED, LOCKED and similar events leave the status as it is.
  if (
    field !== "message_template_status_update" ||
    typeof time !== "number" ||
    !Number.isSafeInteger(time) ||
    time <= 0 ||
    typeof event.message_template_name !== "string" ||
    typeof event.message_template_language !== "string" ||
    ![
      "APPROVED",
      "ARCHIVED",
      "DELETED",
      "DISABLED",
      "IN_APPEAL",
      "LIMIT_EXCEEDED",
      "PAUSED",
      "PENDING",
      "PENDING_DELETION",
      "REJECTED",
    ].includes(String(status))
  )
    return;
  const reason = templateReason(event.reason);
  const changed = (
    await client.query<{ template_id: string; previous: string | null }>(
      `WITH target AS (
      SELECT submission.template_id,submission.provider_status AS previous FROM message_template_submissions submission
      JOIN message_templates template ON template.tenant_id=submission.tenant_id AND template.id=submission.template_id
      WHERE submission.tenant_id=app.current_tenant_id() AND submission.account_id=$1 AND template.name=$2 AND template.language=$3
        AND (submission.state<>'FAILED' OR submission.provider_template_id IS NOT NULL)
        AND (submission.provider_status_at IS NULL OR date_trunc('second',submission.provider_status_at)<=to_timestamp($6))
      FOR UPDATE OF submission)
    UPDATE message_template_submissions submission SET provider_status=$4,provider_reason=$5,provider_status_at=GREATEST(provider_status_at,to_timestamp($6))
    FROM target WHERE submission.tenant_id=app.current_tenant_id() AND submission.account_id=$1 AND submission.template_id=target.template_id
    RETURNING submission.template_id,target.previous`,
      [
        accountId,
        event.message_template_name,
        event.message_template_language,
        status,
        reason,
        time > 1e12 ? time / 1000 : time,
      ],
    )
  ).rows[0];
  if (!changed || changed.previous === status) return;
  await client.query(
    `INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
    VALUES(app.current_tenant_id(),'SYSTEM','control-api','template.status_changed','message_template',$1,$2,$3,$4)`,
    [
      changed.template_id,
      { account_id: accountId, status: changed.previous },
      { account_id: accountId, status, reason },
      randomUUID(),
    ],
  );
}

const templateReason = (value: unknown) =>
  typeof value === "string" && value !== "NONE" && /^[A-Z_]{1,64}$/u.test(value)
    ? value
    : null;

function observe(
  item: NonNullable<Awaited<ReturnType<HttpMetaGroupsClient["findTemplate"]>>>,
): Observed {
  return {
    id: item.id,
    status: item.status,
    category: item.category,
    reason: templateReason(item.definition.rejected_reason),
    quality: item.qualityScore,
  };
}

/** Meta's refusal numbers, from its error reference. Provider text is never kept. */
const refusals: Record<number, MessageTemplateError> = {
  80008: "TRY_LATER",
  2388019: "ACCOUNT_FULL",
  2388023: "NAME_TAKEN",
  2388024: "NAME_TAKEN",
  2388039: "STATUS_LOCKED",
  2388040: "TOO_LONG",
  2388047: "FORMAT",
  2388072: "FORMAT",
  2388073: "FORMAT",
  2388293: "TOO_MANY_BLANKS",
  2388299: "BLANK_AT_EDGE",
};
function failure(error: unknown): Outcome {
  if (error instanceof MetaGraphClientError) {
    if (!error.outcomeKnown)
      return { state: "OUTCOME_UNKNOWN", error: "OUTCOME_UNKNOWN" };
    const known =
      refusals[error.providerError?.subcode ?? 0] ??
      refusals[error.providerError?.code ?? 0];
    if (known) return { state: "FAILED", error: known };
    if (
      error.code === "META_AUTHENTICATION_FAILED" ||
      error.code.startsWith("META_CREDENTIAL_")
    )
      return { state: "FAILED", error: "ACCESS_INVALID" };
    if (
      error.code === "META_PERMISSION_REQUIRED" ||
      error.providerError?.code === 200
    )
      return { state: "FAILED", error: "PERMISSION_REQUIRED" };
    return {
      state: "FAILED",
      error: error.retryable ? "TRY_LATER" : "REFUSED",
    };
  }
  // Everything else fails before the request leaves.
  return {
    state: "FAILED",
    error:
      error instanceof MetaCredentialError && !error.retryable
        ? "ACCESS_INVALID"
        : "TRY_LATER",
  };
}

async function officialNumbers(client: PoolClient, tenantId: string) {
  return (
    await client.query<NumberRow>(
      `SELECT connection.id,connection.name,connection.phone_e164 AS phone,session.provider_state_data->>'wabaId' AS account_id,
      COALESCE(connection.state='WORKING' AND session.state='WORKING' AND session.provider_state_data->>'wabaId' IS NOT NULL,false) AS ready
    FROM connections connection LEFT JOIN provider_sessions session ON session.tenant_id=connection.tenant_id
      AND session.connection_id=connection.id AND session.ownership_state='ACTIVE'
    WHERE connection.tenant_id=$1 AND connection.provider='META' AND connection.state<>'REVOKED'
    ORDER BY lower(connection.name),connection.id LIMIT 200`,
      [tenantId],
    )
  ).rows;
}

async function readyNumber(
  client: PoolClient,
  tenantId: string,
  connectionId: unknown,
) {
  if (!isUUID(connectionId))
    throw new BadRequestException("A WhatsApp number is required.");
  const number = (await officialNumbers(client, tenantId)).find(
    (row) => row.id === connectionId,
  );
  if (!number) throw new NotFoundException("WhatsApp number not found.");
  if (!number.ready || !number.account_id)
    throw refused(
      "TEMPLATE_NUMBER_UNAVAILABLE",
      "This number is not working right now.",
    );
  return { id: number.id, account_id: number.account_id };
}

async function lockTemplate(
  client: PoolClient,
  tenantId: string,
  id: string,
  expectedRevision?: unknown,
) {
  if (expectedRevision !== undefined && !Number.isSafeInteger(expectedRevision))
    throw new BadRequestException("The template revision is invalid.");
  const row = (
    await client.query<TemplateRow>(
      `SELECT ${templateColumns} FROM message_templates WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [tenantId, id],
    )
  ).rows[0];
  if (!row) throw new NotFoundException("Template not found.");
  if (expectedRevision !== undefined && row.revision !== expectedRevision)
    throw refused(
      "TEMPLATE_CHANGED",
      "Somebody else changed this template. Review it before you continue.",
    );
  return row;
}

async function readSubmissions(
  client: PoolClient,
  tenantId: string,
  ids: string[],
  accountId?: string,
) {
  return (
    await client.query<SubmissionRow>(
      `SELECT ${submissionColumns} FROM message_template_submissions
    WHERE tenant_id=$1 AND template_id=ANY($2::uuid[]) AND ($3::text IS NULL OR account_id=$3)`,
      [tenantId, ids, accountId ?? null],
    )
  ).rows;
}

async function views(
  client: PoolClient,
  tenantId: string,
  rows: TemplateRow[],
  numbers: NumberRow[],
): Promise<MessageTemplateView[]> {
  const submissions = rows.length
    ? await readSubmissions(
        client,
        tenantId,
        rows.map((row) => row.id),
      )
    : [];
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    language: row.language,
    category: row.category,
    content: row.content,
    revision: row.revision,
    updatedAt: row.updated_at.toISOString(),
    submissions: submissions
      .filter((item) => item.template_id === row.id)
      .flatMap((item) =>
        numbers
          .filter((number) => number.account_id === item.account_id)
          .map((number) => ({
            connectionId: number.id,
            state: item.state,
            current: item.submitted_revision === row.revision,
            status: item.provider_status,
            category: item.provider_category,
            reason: item.provider_reason,
            quality: item.provider_quality,
            error: item.error_code,
            checkedAt: item.provider_status_at?.toISOString() ?? null,
          })),
      ),
  }));
}

function readDraft(body: unknown): MessageTemplateDraft {
  const draft = parseMessageTemplateDraft(body);
  if (!draft) throw new BadRequestException("The template is invalid.");
  const problems = messageTemplateProblems(draft);
  if (Object.keys(problems).length)
    throw new BadRequestException({
      code: "TEMPLATE_INVALID",
      message: "The template breaks one of Meta's rules.",
      problems,
    });
  return draft;
}

function object(value: unknown, strict = true): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (strict) throw new BadRequestException("The request is invalid.");
  return {};
}

/** Names the template without its text. */
const summary = (row: TemplateRow) => ({
  name: row.name,
  language: row.language,
  category: row.category,
  revision: row.revision,
});
const audit = (
  client: PoolClient,
  request: AuthenticatedRequest,
  action: string,
  id: string,
  newValue: unknown,
  previousValue?: unknown,
) =>
  appendAudit(client, request.principal, {
    action,
    targetType: "message_template",
    targetId: id,
    requestId: String(request.id),
    newValue,
    previousValue,
  });
const refused = (code: string, message: string) =>
  new ConflictException({ code, message });
const busy = () =>
  refused(
    "TEMPLATE_BUSY",
    "The template is being sent to Meta. Try again in a moment.",
  );
const nameUsed = () =>
  refused(
    "TEMPLATE_NAME_USED",
    "This workspace already has a template with this name and language.",
  );
