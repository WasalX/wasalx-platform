import { z } from "zod";
import {
  customHttpBindingSchema,
  customHttpCredentialFields,
  type CustomHttpBinding,
} from "../packages/core/src/custom-http.ts";
import {
  hasCredentialFields,
  hasCredentialQueryParameter,
} from "../packages/core/src/client-routing.ts";
import { decodePointer } from "../packages/core/src/custom-http-pointer.ts";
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
const credentialFields = Object.values(customHttpCredentialFields).flat();
const selector = z.uuidv4().lowercase();

// Check the selector shape only. Authority to resolve it requires an independent grant.
function validBinding(
  tenantId: string,
  connectionId: string,
  { definition, webhookSecretRef }: CustomHttpBinding,
) {
  const tenant = tenantId.toLowerCase();
  if (!identifier.safeParse(tenant).success) return false;
  const prefix = `secret://${tenant}/connections/${connectionId}/custom_http/`;
  const { auth, outbound, mappings } = definition;
  const required: readonly (typeof credentialFields)[number][] =
    customHttpCredentialFields[auth.scheme];
  const publicAuth = { ...auth };
  const references = [webhookSecretRef];
  for (const key of credentialFields) {
    const value = auth[key];
    if (value === undefined) continue;
    if (!required.includes(key)) return false;
    references.push(value);
    delete publicAuth[key];
  }
  if (
    new Set(references).size !== required.length + 1 ||
    !references.every(
      (value) =>
        value.startsWith(prefix) &&
        selector.safeParse(value.slice(prefix.length)).success,
    )
  )
    return false;

  const rules = [...mappings.inbound, ...mappings.outbound];
  const publicDefinition = JSON.stringify({ ...definition, auth: publicAuth });
  return (
    !/secret:\/\/|\b(?:basic|bearer)\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY/iu.test(
      publicDefinition,
    ) &&
    !hasCredentialQueryParameter(new URL(outbound.url)) &&
    (!auth.tokenUrl || !hasCredentialQueryParameter(new URL(auth.tokenUrl))) &&
    !Object.keys(outbound.headers).some((name) =>
      [auth.header, auth.signatureHeader].some(
        (field) => field?.toLowerCase() === name.toLowerCase(),
      ),
    ) &&
    !containsCredentialField([outbound.headers, outbound.body]) &&
    rules.every(
      (rule) =>
        rule.default === undefined ||
        (!sensitive(decodePointer(rule.target)!) &&
          !containsCredentialField(rule.default)),
    )
  );
}

function sensitive(keys: string[]) {
  return hasCredentialFields(keys) || keys.some((key) => /cookie/iu.test(key));
}

function containsCredentialField(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return (
    sensitive(Object.keys(value)) ||
    Object.values(value).some(containsCredentialField)
  );
}

const draft = z.strictObject({
  expectedVersion,
  expectedDefinitionNo: revisionNo,
  configuration: customHttpBindingSchema,
});
const command = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    body: draft.extend({ expectedDefinitionNo: z.literal("0") }),
  }),
  z.strictObject({ action: z.literal("draft"), body: draft }),
  z.strictObject({
    action: z.literal("publish"),
    body: z.strictObject({
      expectedVersion,
      expectedDefinitionNo: revisionNo,
      revisionId: identifier,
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
  if (
    data.action !== "publish" &&
    !validBinding(tenantId, connectionId, data.body.configuration)
  )
    return null;
  // The API applies defaults and checks the newest unpublished definition under lock.
  const body = JSON.stringify(input);
  if (new TextEncoder().encode(body).byteLength > providerJsonBytes)
    throw new BoundedBodyError(413, "The command is too large");
  return {
    connectionId,
    action: data.action,
    expectedVersion: data.body.expectedVersion,
    expectedDefinitionNo: data.body.expectedDefinitionNo,
    revisionId: data.action === "publish" ? data.body.revisionId : undefined,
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
const metadata = z.strictObject({
  revisionId: identifier,
  revisionNo,
  published: z.boolean(),
});
const receipt = summary.extend(metadata.shape);
const page = summary.extend({
  revisions: z.array(metadata).max(maxPageSize),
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
    const { revisions, nextBefore } = parsed.data;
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
        (before !== null && BigInt(row.revisionNo) >= BigInt(before))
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
  const result = parsed.data;
  const publishing = operation.action === "publish";
  const expectedNo = publishing
    ? operation.expectedDefinitionNo
    : String(BigInt(operation.expectedDefinitionNo) + BigInt(1));
  if (
    result.version !== operation.expectedVersion ||
    result.revisionNo !== expectedNo ||
    result.published !== publishing ||
    (publishing && result.revisionId !== operation.revisionId)
  )
    return null;
  return result;
}
