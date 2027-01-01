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
import { ReserveMessagingConnection } from "@wasalx/core/messaging-providers";
import {
  changeCustomHttpProvider,
  createCustomHttpDraft,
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

const { connectionId: uuid, expectedVersion: versionSchema } =
  ReserveMessagingConnection.shape;

function identifier(value: unknown) {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) invalid();
  return parsed.data;
}

function revisionNumber(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[1-9][0-9]{0,18}$/u.test(value) &&
    BigInt(value) <= 9_223_372_036_854_775_807n
  );
}

// Auth accepts either UUID case. Credential paths must use one spelling per tenant.
function actor({ principal }: ProviderRequest) {
  return { ...principal, tenantId: principal.tenantId.toLowerCase() };
}

function command(
  request: ProviderRequest,
  action: "create" | "draft" | "publish",
) {
  if (!request.rawBody) invalid();
  if (request.rawBody.byteLength > 65_536) throw new PayloadTooLargeException();
  const { body } = request;
  const field = action === "publish" ? "revisionId" : "configuration";
  if (
    Object.keys(request.query).length ||
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 3 ||
    !Object.hasOwn(body, field) ||
    !("expectedVersion" in body) ||
    !("expectedDefinitionNo" in body)
  )
    invalid();

  const version = versionSchema.safeParse(body.expectedVersion);
  const { expectedDefinitionNo } = body;
  if (
    !version.success ||
    typeof expectedDefinitionNo !== "string" ||
    (action === "create"
      ? expectedDefinitionNo !== "0"
      : !revisionNumber(expectedDefinitionNo))
  )
    invalid();
  return {
    target: {
      connectionId: identifier(request.params.connectionId),
      expectedVersion: version.data,
      expectedDefinitionNo,
    },
    value: (body as Record<string, unknown>)[field],
  };
}

function draftInput(request: ProviderRequest, action: "create" | "draft") {
  const { value, target } = command(request, action);
  const parsed = customHttpBindingSchema.safeParse(value);
  if (!parsed.success) invalid();
  return { ...target, configuration: parsed.data };
}

async function receipt(change: ReturnType<typeof changeCustomHttpProvider>) {
  const {
    connectionId,
    version,
    state,
    activeRevisionId,
    revisionId,
    revisionNo,
    published,
  } = await change;
  return {
    connectionId,
    version,
    state,
    activeRevisionId,
    revisionId,
    revisionNo,
    published,
  };
}

type RevisionRow = {
  state: string;
  version: string;
  active_revision_id: string | null;
  revision_id: string | null;
  revision_no: string;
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
        draftInput(request, "create"),
      ),
    );
  }

  @Post("draft")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  draft(@Req() request: ProviderRequest) {
    return receipt(
      changeCustomHttpProvider(this.database, actor(request), request.id, {
        action: "draft",
        ...draftInput(request, "draft"),
      }),
    );
  }

  @Post("publish")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  publish(@Req() request: ProviderRequest) {
    const { target, value } = command(request, "publish");
    return receipt(
      changeCustomHttpProvider(this.database, actor(request), request.id, {
        action: "publish",
        ...target,
        revisionId: identifier(value),
      }),
    );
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
      (before !== undefined && !revisionNumber(before))
    )
      invalid();

    // One snapshot includes the version even before the first draft or past the last page.
    const rows = await this.database.rows<RevisionRow>(
      tenantId,
      `
      SELECT c.state,c.version,c.active_revision_id,
             r.id AS revision_id,r.revision_no,r.published
        FROM messaging_connections c
        JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
        JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.id=a.channel_type_id
        LEFT JOIN LATERAL (
          SELECT id,revision_no,published_at IS NOT NULL AS published
            FROM custom_http_definition_revisions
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
    if (!versionSchema.safeParse(version).success)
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
                published: row.published,
              },
            ]
          : [],
      ),
      nextBefore: page.next_cursor,
    };
  }
}
