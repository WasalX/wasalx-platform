import { z } from "zod";
import {
  customProviderDefinitionSchema,
  secretReference,
} from "../packages/connectors/src/custom-http/schema";
import { parseListLimit } from "../packages/core/src/list-page.ts";
import { BoundedBodyError, readBoundedJson } from "./bounded-json.ts";

export const providerJsonBytes = 65_536;
const maxPageSize = 100;
const identifier = z.uuid().lowercase();
const revisionNo = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/u)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
const version = z.int().positive();
const expectedVersion = version.lt(Number.MAX_SAFE_INTEGER);
const credentialFields = [
  "token",
  "key",
  "username",
  "password",
  "secret",
  "clientId",
  "clientSecret",
] as const;
const field = z.enum([...credentialFields, "webhook"]);
// The credential store accepts UUID versions 1–5 in either case.
const referenceId = z.uuid().regex(/^[0-9a-f-]{14}[1-5]/iu);

function ownedReference(
  tenantId: string,
  connectionId: string,
  name: string,
  reference: string,
) {
  const prefix = `secret://tenants/${tenantId.toLowerCase()}/custom-http/${connectionId}/${name}/`;
  return (
    reference.startsWith(prefix) &&
    referenceId.safeParse(reference.slice(prefix.length)).success
  );
}

const draft = z.strictObject({
  expectedVersion,
  configuration: z.strictObject({
    definition: customProviderDefinitionSchema,
    webhookSecretRef: secretReference,
  }),
});
const revision = z.strictObject({ expectedVersion, revisionId: identifier });
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["create", "draft"]), body: draft }),
  z.strictObject({
    action: z.enum(["publish", "activate", "rollback"]),
    body: revision,
  }),
  z.strictObject({
    action: z.literal("pause"),
    body: z.strictObject({ expectedVersion }),
  }),
  z.strictObject({
    action: z.literal("rotate"),
    body: z.strictObject({
      expectedVersion,
      field,
      reference: secretReference,
    }),
  }),
]);

function history(query: URLSearchParams) {
  for (const key of query.keys()) {
    if ((key !== "limit" && key !== "before") || query.getAll(key).length !== 1)
      return null;
  }
  const limit = parseListLimit(query.get("limit") ?? "25");
  const before = query.get("before");
  if (
    !limit ||
    limit > maxPageSize ||
    (before !== null && !revisionNo.safeParse(before).success)
  )
    return null;
  return { limit, before, query: query.toString() };
}

export type ProviderParams = { connectionId: string; action: string };

export async function providerOperation(
  request: Request,
  { connectionId, action }: ProviderParams,
  tenantId: string,
) {
  if (!identifier.safeParse(connectionId).success) return null;
  const query = new URL(request.url).searchParams;
  if (request.method === "GET" && action === "revisions") {
    const page = history(query);
    return page && ({ connectionId, action, ...page } as const);
  }

  if (request.method !== "POST" || query.size) return null;
  const input = await readBoundedJson(
    new Response(request.body, { headers: request.headers }),
    providerJsonBytes,
  );
  const parsed = command.safeParse({ action, body: input });
  if (!parsed.success) return null;
  const data = parsed.data;
  const owned = (name: string, value: string) =>
    ownedReference(tenantId, connectionId, name, value);
  if (data.action === "rotate" && !owned(data.body.field, data.body.reference))
    return null;
  if (data.action === "create" || data.action === "draft") {
    const {
      definition: { auth },
      webhookSecretRef,
    } = data.body.configuration;
    if (!owned("webhook", webhookSecretRef)) return null;
    for (const key of credentialFields) {
      const reference = auth[key];
      if (reference !== undefined && !owned(key, reference)) return null;
    }
  }
  // Preserve the submitted definition. The API applies defaults and validates
  // the complete binding, including templates and the current active revision.
  const body = JSON.stringify(input);
  if (new TextEncoder().encode(body).byteLength > providerJsonBytes)
    throw new BoundedBodyError(413, "The command is too large");
  return {
    connectionId,
    action: data.action,
    expectedVersion: data.body.expectedVersion,
    revisionId: "revisionId" in data.body ? data.body.revisionId : undefined,
    body,
  } as const;
}

export type ProviderOperation = NonNullable<
  Awaited<ReturnType<typeof providerOperation>>
>;

const summary = z.strictObject({
  connectionId: identifier,
  version,
  state: z.enum(["PROVISIONING", "WORKING", "PAUSED"]),
  activeRevisionId: identifier.nullable(),
});
const receipt = summary.extend({ revisionId: identifier });
const page = summary.extend({
  revisions: z
    .array(
      z.strictObject({
        revisionId: identifier,
        revisionNo,
        state: z.enum(["DRAFT", "ACTIVE", "RETIRED"]),
        published: z.boolean(),
      }),
    )
    .max(maxPageSize),
  nextBefore: revisionNo.nullable(),
});

function matchesConnection(
  operation: ProviderOperation,
  result: z.infer<typeof summary>,
) {
  return (
    result.connectionId === operation.connectionId &&
    (result.state === "PROVISIONING") === (result.activeRevisionId === null)
  );
}

export function providerResult(operation: ProviderOperation, input: unknown) {
  if (operation.action === "revisions") {
    const parsed = page.safeParse(input);
    if (!parsed.success || !matchesConnection(operation, parsed.data))
      return null;
    const { revisions, nextBefore, activeRevisionId } = parsed.data;
    if (
      revisions.length > operation.limit ||
      (nextBefore !== null &&
        (revisions.length !== operation.limit ||
          nextBefore !== revisions.at(-1)?.revisionNo))
    )
      return null;
    const seen = new Set<string>();
    let before = operation.before;
    for (const row of revisions) {
      if (
        seen.has(row.revisionId) ||
        (before !== null && BigInt(row.revisionNo) >= BigInt(before)) ||
        (row.state === "ACTIVE") !== (row.revisionId === activeRevisionId) ||
        (row.state !== "DRAFT" && !row.published)
      )
        return null;
      seen.add(row.revisionId);
      before = row.revisionNo;
    }
    return parsed.data;
  }

  const parsed = receipt.safeParse(input);
  if (!parsed.success || !matchesConnection(operation, parsed.data))
    return null;
  const { state, version, revisionId, activeRevisionId } = parsed.data;
  if (version !== operation.expectedVersion + 1) return null;
  switch (operation.action) {
    case "create":
      if (state !== "PROVISIONING") return null;
      break;
    case "draft":
      if (revisionId === activeRevisionId) return null;
      break;
    case "publish":
      if (
        revisionId !== operation.revisionId ||
        revisionId === activeRevisionId
      )
        return null;
      break;
    case "activate":
      if (
        state !== "WORKING" ||
        revisionId !== operation.revisionId ||
        revisionId !== activeRevisionId
      )
        return null;
      break;
    case "pause":
      if (state !== "PAUSED" || revisionId !== activeRevisionId) return null;
      break;
    case "rollback":
    case "rotate":
      // Rollback copies the retired revision into a new active revision.
      if (
        revisionId !== activeRevisionId ||
        revisionId === operation.revisionId
      )
        return null;
      break;
  }
  return parsed.data;
}
