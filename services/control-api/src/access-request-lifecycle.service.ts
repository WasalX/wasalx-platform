import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { TenantProvisioningService } from "./tenant-provisioning.service.js";
import { PlatformOperationsService } from "./platform-operations.service.js";
import type { PlatformOperatorPrincipal } from "./tenant-provisioning.types.js";

type DecisionCall = {
  idempotencyKey: string;
  operator: PlatformOperatorPrincipal;
  requestId: string;
};
type Deployment = {
  region: string;
  resourceProfile: "small" | "medium" | "large";
  zammadVersion: string;
};
type Approval = {
  expectedVersion: number;
  slug: string;
  retentionDays: number;
  deployment: Deployment;
};

@Injectable()
export class AccessRequestLifecycleService {
  constructor(
    private readonly operations: PlatformOperationsService,
    private readonly provisioning: TenantProvisioningService,
  ) {}

  async approve(id: string, input: Approval, call: DecisionCall) {
    const request = await this.operations.accessRequest(
      id,
      call.operator,
      call.requestId,
    );
    const spec = {
      action: "APPROVE",
      requestId: id,
      slug: input.slug,
      retentionDays: input.retentionDays,
      deployment: input.deployment,
    };
    const requestSha256 = hash(spec);
    const begun = await this.operations.beginAccessRequestApproval(
      id,
      input.expectedVersion,
      call.idempotencyKey,
      requestSha256,
      call.operator,
      call.requestId,
    );
    if (begun.state === "ACCEPTED") return begun;
    let provisionedTenantId: string | undefined;
    try {
      const created = await this.provisioning.create(
        {
          tenant: {
            name: String(request.organization),
            slug: input.slug,
            retentionDays: input.retentionDays,
          },
          owner: {
            email: String(request.email),
            displayName: String(request.full_name),
          },
          deployment: input.deployment,
        },
        call,
      );
      const tenantId = String(created.tenant_id ?? "");
      if (!tenantId)
        throw new ServiceUnavailableException(
          "Tenant provisioning returned no tenant",
        );
      // Once create has returned, the provisioning transaction has committed.
      // Keep the approval in progress if linking it fails. Resetting here would
      // let a different idempotency key provision a second, orphaned tenant.
      provisionedTenantId = tenantId;
      return await this.operations.completeAccessRequestApproval(
        id,
        call.idempotencyKey,
        tenantId,
        call.operator,
        call.requestId,
      );
    } catch (error) {
      if (!provisionedTenantId) {
        await this.operations
          .resetAccessRequestApproval(
            id,
            Number(begun.version),
            call.idempotencyKey,
            call.operator,
            call.requestId,
          )
          .catch(() => undefined);
      }
      throw error;
    }
  }

  decline(id: string, expectedVersion: number, call: DecisionCall) {
    return this.operations.declineAccessRequest(
      id,
      expectedVersion,
      call.idempotencyKey,
      call.operator,
      call.requestId,
    );
  }
}

function hash(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  throw new Error("Unsupported access request decision");
}
