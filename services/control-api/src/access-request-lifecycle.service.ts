import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { isWorkspaceSize } from "@wasalx/core/workspace-sizes";
import {
  requestHash,
  TenantProvisioningService,
} from "./tenant-provisioning.service.js";
import { PlatformOperationsService } from "./platform-operations.service.js";
import type { PlatformOperatorPrincipal } from "./tenant-provisioning.types.js";

type DecisionCall = {
  idempotencyKey: string;
  operator: PlatformOperatorPrincipal;
  requestId: string;
};
export function approvalChoices(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadRequestException("Provisioning details are required");
  const body = value as Record<string, unknown>;
  const deployment = body.deployment;
  if (
    !deployment ||
    typeof deployment !== "object" ||
    Array.isArray(deployment)
  )
    throw new BadRequestException("Deployment details are required");
  const d = deployment as Record<string, unknown>;
  const slug =
    typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  const retentionDays = Number(body.retentionDays ?? 90);
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(slug) ||
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 3650
  )
    throw new BadRequestException("Workspace defaults are invalid");
  const region = typeof d.region === "string" ? d.region : "";
  const resourceProfile =
    typeof d.resourceProfile === "string" ? d.resourceProfile : "";
  const zammadVersion =
    typeof d.zammadVersion === "string" ? d.zammadVersion : "";
  if (
    !region ||
    !isWorkspaceSize(resourceProfile) ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(zammadVersion)
  )
    throw new BadRequestException("Deployment details are invalid");
  return {
    slug,
    retentionDays,
    deployment: { region, resourceProfile, zammadVersion },
  };
}

type Approval = ReturnType<typeof approvalChoices> & {
  expectedVersion: number;
};

function approvalHash(requestId: string, choices: ReturnType<typeof approvalChoices>) {
  return requestHash({ action: "APPROVE", requestId, ...choices });
}

@Injectable()
export class AccessRequestLifecycleService {
  constructor(
    private readonly operations: PlatformOperationsService,
    private readonly provisioning: TenantProvisioningService,
  ) {}

  async resume(
    urlId: string,
    version: number,
    call: Omit<DecisionCall, "idempotencyKey">,
  ) {
    const id = urlId.toLowerCase();
    const saved = await this.operations.resumeAccessRequestApproval(
      id,
      version,
      call.operator,
      call.requestId,
    );
    if (saved.state === "PENDING")
      return { id, state: saved.state, version: saved.version };
    const choices = approvalChoices(saved.spec);
    const legacyTenant = saved.legacy_tenant;
    // Before snapshots, the digest covered the exact UUID spelling in the
    // approval URL. The operator must supply it again on the resume URL.
    const decisionId = legacyTenant == null ? id : urlId;
    if (
      saved.state !== "APPROVING" ||
      saved.version !== version ||
      typeof saved.decision_key !== "string" ||
      !saved.decision_key ||
      approvalHash(decisionId, choices) !== saved.decision_sha256 ||
      (legacyTenant != null && (typeof legacyTenant !== "string" || !legacyTenant))
    ) {
      throw new ConflictException("The saved approval could not be verified");
    }
    return this.runApproval(
      id,
      { expectedVersion: version, ...choices },
      {
        ...call,
        idempotencyKey: saved.decision_key,
      },
      typeof legacyTenant === "string" ? legacyTenant : undefined,
    );
  }

  async approve(id: string, input: Approval, call: DecisionCall) {
    return this.runApproval(id.toLowerCase(), input, call);
  }

  private async runApproval(
    id: string,
    input: Approval,
    call: DecisionCall,
    legacyTenant?: string,
  ) {
    const request = await this.operations.accessRequest(
      id,
      call.operator,
      call.requestId,
    );
    const { expectedVersion, ...choices } = input;
    // Legacy decisions can only replay their verified CREATE.
    const begun = legacyTenant
      ? { state: "APPROVING", version: expectedVersion }
      : await this.operations.beginAccessRequestApproval(
          id,
          expectedVersion,
          call.idempotencyKey,
          approvalHash(id, choices),
          call.operator,
          call.requestId,
          choices,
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
        {
          ...call,
          approval: {
            id,
            version: Number(begun.version),
            ...(legacyTenant && { legacyTenant }),
          },
        },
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
      if (!legacyTenant && !provisionedTenantId) {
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
