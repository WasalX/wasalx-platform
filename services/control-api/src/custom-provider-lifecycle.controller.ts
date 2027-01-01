import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  PayloadTooLargeException,
  Post,
  Req,
  type RawBodyRequest,
} from "@nestjs/common";
import { customHttpBindingSchema } from "@wasalx/core/custom-http";
import { parseListLimit, takeListPage } from "@wasalx/core/list-page";
import { isOwnedSecretReference } from "@wasalx/core/secret-reference";
import { isUUID } from "class-validator";
import { authFields } from "./custom-http-configuration.js";
import {
  changeCustomHttpProvider,
  createCustomHttpDraft,
  type CustomHttpChange,
} from "./custom-http-lifecycle.js";
import { DatabaseService } from "./database.service.js";
import { Requires } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";

type ProviderRequest = RawBodyRequest<AuthenticatedRequest> & {
  params: { connectionId: string };
  query: Record<string, unknown>;
};

function invalid(): never {
  throw new BadRequestException("Invalid custom provider request");
}

function identifier(value: unknown) {
  if (
    typeof value !== "string" ||
    !isUUID(value) ||
    value !== value.toLowerCase()
  )
    invalid();
  return value;
}

// Auth accepts either UUID case. Credential paths must use one spelling per tenant.
function actor({ principal }: ProviderRequest) {
  return { ...principal, tenantId: principal.tenantId.toLowerCase() };
}

function command(request: ProviderRequest, ...fields: string[]) {
  if (!request.rawBody) invalid();
  if (request.rawBody.byteLength > 65_536) throw new PayloadTooLargeException();
  const { body } = request;
  if (
    Object.keys(request.query).length ||
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !("expectedVersion" in body) ||
    Object.keys(body).length !== fields.length + 1 ||
    !fields.every((key) => Object.hasOwn(body, key))
  )
    invalid();
  const { expectedVersion } = body;
  if (
    typeof expectedVersion !== "number" ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion === Number.MAX_SAFE_INTEGER
  )
    invalid();
  return {
    target: {
      connectionId: identifier(request.params.connectionId),
      expectedVersion,
    },
    body: body as Record<string, unknown>,
  };
}

function draftInput(request: ProviderRequest) {
  const { body, target } = command(request, "configuration");
  const parsed = customHttpBindingSchema.safeParse(body.configuration);
  if (!parsed.success) invalid();
  return { ...target, configuration: parsed.data };
}

function revisionInput(request: ProviderRequest) {
  const { body, target } = command(request, "revisionId");
  return { ...target, revisionId: identifier(body.revisionId) };
}

async function receipt(change: ReturnType<typeof changeCustomHttpProvider>) {
  const { connectionId, version, state, revisionId, activeRevisionId } =
    await change;
  return { connectionId, version, state, revisionId, activeRevisionId };
}

type RevisionRow = {
  state: string;
  version: string;
  active_revision_id: string | null;
  revision_id: string | null;
  revision_no: string;
  revision_state: string;
  published: boolean;
};

@Controller("v1/custom-providers/:connectionId")
@Requires("connection:write")
export class CustomProviderLifecycleController {
  constructor(private readonly database: DatabaseService) {}

  @Post("create")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  create(@Req() request: ProviderRequest) {
    return receipt(
      createCustomHttpDraft(
        this.database,
        actor(request),
        request.id,
        draftInput(request),
      ),
    );
  }

  private change(request: ProviderRequest, input: CustomHttpChange) {
    return receipt(
      changeCustomHttpProvider(
        this.database,
        actor(request),
        request.id,
        input,
      ),
    );
  }

  @Post("draft")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  draft(@Req() request: ProviderRequest) {
    return this.change(request, {
      action: "draft",
      ...draftInput(request),
    });
  }

  @Post("publish")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  publish(@Req() request: ProviderRequest) {
    return this.change(request, {
      action: "publish",
      ...revisionInput(request),
    });
  }

  @Post("activate")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  activate(@Req() request: ProviderRequest) {
    return this.change(request, {
      action: "activate",
      ...revisionInput(request),
    });
  }

  @Post("rollback")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  rollback(@Req() request: ProviderRequest) {
    return this.change(request, {
      action: "rollback",
      ...revisionInput(request),
    });
  }

  @Post("pause")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  pause(@Req() request: ProviderRequest) {
    return this.change(request, {
      action: "pause",
      ...command(request).target,
    });
  }

  @Post("rotate")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  rotate(@Req() request: ProviderRequest) {
    const { body, target } = command(request, "field", "reference");
    const field =
      body.field === "webhook"
        ? "webhook"
        : authFields.find((key) => key === body.field);
    const { reference } = body;
    if (
      !field ||
      typeof reference !== "string" ||
      !isOwnedSecretReference(reference, {
        kind: "custom-http",
        tenantId: actor(request).tenantId,
        connectionId: target.connectionId,
        field,
      })
    )
      invalid();
    return this.change(request, {
      action: "rotate",
      ...target,
      field,
      reference,
    });
  }

  @Get("revisions")
  @Header("Cache-Control", "no-store")
  async revisions(@Req() request: ProviderRequest) {
    const connectionId = identifier(request.params.connectionId);
    const { tenantId } = actor(request);
    const { query } = request;
    const limit = parseListLimit(
      query.limit === undefined ? "25" : query.limit,
    );
    const before = query.before;
    if (
      Object.keys(query).some((key) => key !== "limit" && key !== "before") ||
      !limit ||
      limit > 100 ||
      (before !== undefined &&
        (typeof before !== "string" ||
          !/^[1-9][0-9]{0,18}$/u.test(before) ||
          BigInt(before) > 9_223_372_036_854_775_807n))
    )
      invalid();

    // One snapshot includes the version even before the first draft or past the last page.
    const rows = await this.database.rows<RevisionRow>(
      tenantId,
      `
      SELECT c.state,c.version,c.active_revision_id,
             r.id AS revision_id,r.revision_no,r.state AS revision_state,r.published
        FROM messaging_connections c
        JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
        JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.id=a.channel_type_id
        LEFT JOIN LATERAL (
          SELECT id,revision_no,state,published_at IS NOT NULL AS published
            FROM messaging_connection_revisions
           WHERE tenant_id=c.tenant_id AND connection_id=c.id
             AND ($3::bigint IS NULL OR revision_no<$3)
           ORDER BY revision_no DESC LIMIT $4
        ) r ON true
       WHERE c.tenant_id=$1 AND c.id=$2 AND c.legacy_connection_id IS NULL
         AND a.provider_key='custom_http' AND a.state='ACTIVE' AND t.state='ACTIVE'
         AND c.state IN ('PROVISIONING','WORKING','PAUSED')
       ORDER BY r.revision_no DESC`,
      [tenantId, connectionId, before ?? null, limit + 1],
    );
    const connection = rows[0];
    if (!connection) throw new NotFoundException();
    const version = Number(connection.version);
    if (!Number.isSafeInteger(version) || version < 1)
      throw new ConflictException(
        "Provider version is outside the supported range",
      );
    const page = takeListPage(rows, limit, (row) => row.revision_no);
    return {
      connectionId,
      version,
      state: connection.state,
      activeRevisionId: connection.active_revision_id,
      revisions: page.items.flatMap((row) =>
        row.revision_id
          ? [
              {
                revisionId: row.revision_id,
                revisionNo: row.revision_no,
                state: row.revision_state,
                published: row.published,
              },
            ]
          : [],
      ),
      nextBefore: page.next_cursor,
    };
  }
}
