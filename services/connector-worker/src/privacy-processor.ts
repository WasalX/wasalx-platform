import { createHash, randomUUID } from "node:crypto";
import { observeDuration, recordMetric, recordStructuredLog, safeErrorCode } from "@wasalx/observability";
import { EXPORT_PART_TICKETS } from "./privacy-export-parts.js";
import { emptyOmnichannelMessagingExport } from "./omnichannel-messaging-privacy.js";
import { PrivacyLegalHoldError, PrivacyRepositoryError, type PrivacyJob, type PrivacyRepository, type PrivacyTarget } from "./privacy-repository.js";
import { PrivacyZammadClient, PrivacyZammadError } from "./privacy-zammad.js";
import { SecretResolutionError, type SecretResolver } from "./secrets.js";

export interface PrivacyObjectStorage {
  put(key: string, bytes: Uint8Array, metadata: Record<string, string>): Promise<void>;
  delete(key: string): Promise<void>;
}

export type PrivacyProcessorResult = {
  claimed: number;
  succeeded: number;
  deferred: number;
  failedRetryable: number;
  failedTerminal: number;
  legalHoldBlocked: number;
  leaseLost: number;
  persistenceFailed: number;
};

export type PrivacyProcessorOptions = {
  /** Bounded concurrency for ZAMMAD_TICKET external deletions (clamped 1..16, default 4). */
  zammadTicketDeleteConcurrency?: number;
  /** Bounded concurrency for private object deletions (clamped 1..32, default 8). */
  objectDeleteConcurrency?: number;
  /** Bounded concurrency for Zammad export ticket hydration (clamped 1..16, default 5). */
  exportHydrationConcurrency?: number;
  /** Maximum target-fetch rounds per job run before deferring (clamped 1..100, default 20). */
  maxDeletionRounds?: number;
  /** Maximum wall-clock budget (ms) for deletion drain rounds per run before deferring (default 10 min). */
  deletionDrainBudgetMs?: number;
  /** Minimum interval (ms) between throttled lease renewals during export hydration (default 30 s). */
  leaseRenewIntervalMs?: number;
  /** Optional clock for deterministic tests; defaults to Date.now(). */
  now?: () => number;
};

const TARGET_FETCH_BATCH_SIZE = 25;
const DEFAULT_MAX_DELETION_ROUNDS = 20;
const DEFAULT_DELETION_DRAIN_BUDGET_MS = 10 * 60_000;
const DEFAULT_ZAMMAD_TICKET_DELETE_CONCURRENCY = 4;
const DEFAULT_OBJECT_DELETE_CONCURRENCY = 8;
const DEFAULT_EXPORT_HYDRATION_CONCURRENCY = 5;
const DEFAULT_LEASE_RENEW_INTERVAL_MS = 30_000;

export class PrivacyProcessor {
  private readonly zammadTicketDeleteConcurrency: number;
  private readonly objectDeleteConcurrency: number;
  private readonly exportHydrationConcurrency: number;
  private readonly maxDeletionRounds: number;
  private readonly deletionDrainBudgetMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly repository: PrivacyRepository,
    private readonly secrets: SecretResolver,
    private readonly storage: PrivacyObjectStorage,
    private readonly batchSize = 5,
    options: PrivacyProcessorOptions = {},
  ) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 25) throw new Error("Privacy batch size is invalid");
    this.zammadTicketDeleteConcurrency = clampInt(options.zammadTicketDeleteConcurrency, DEFAULT_ZAMMAD_TICKET_DELETE_CONCURRENCY, 1, 16);
    this.objectDeleteConcurrency = clampInt(options.objectDeleteConcurrency, DEFAULT_OBJECT_DELETE_CONCURRENCY, 1, 32);
    this.exportHydrationConcurrency = clampInt(options.exportHydrationConcurrency, DEFAULT_EXPORT_HYDRATION_CONCURRENCY, 1, 16);
    this.maxDeletionRounds = clampInt(options.maxDeletionRounds, DEFAULT_MAX_DELETION_ROUNDS, 1, 100);
    this.deletionDrainBudgetMs = clampInt(options.deletionDrainBudgetMs, DEFAULT_DELETION_DRAIN_BUDGET_MS, 1, 12 * 60_000);
    this.leaseRenewIntervalMs = clampInt(options.leaseRenewIntervalMs, DEFAULT_LEASE_RENEW_INTERVAL_MS, 1_000, 120_000);
    this.now = options.now ?? (() => Date.now());
  }

  async drainTenant(tenantId: string): Promise<PrivacyProcessorResult> {
    await this.repository.expireHolds(tenantId);
    await this.repository.ensureMaintenanceJob(tenantId);
    const leaseId = randomUUID();
    const jobs = await this.repository.claim(tenantId, leaseId, this.batchSize);
    const result: PrivacyProcessorResult = {
      claimed: jobs.length,
      succeeded: 0,
      deferred: 0,
      failedRetryable: 0,
      failedTerminal: 0,
      legalHoldBlocked: 0,
      leaseLost: 0,
      persistenceFailed: 0,
    };
    for (const job of jobs) {
      const startedAt = Date.now();
      try {
        const outcome = await this.process(job, leaseId);
        if (outcome === "deferred") {
          result.deferred += 1;
          recordPrivacyOutcome(job, "deferred", startedAt);
        } else if (await this.repository.complete(job, leaseId, outcome)) {
          result.succeeded += 1;
          recordPrivacyOutcome(job, "succeeded", startedAt, outcome);
        } else {
          result.leaseLost += 1;
          recordPrivacyOutcome(job, "lease_lost", startedAt);
        }
      } catch (error) {
        const failure = classifyPrivacyFailure(error, job);
        let persisted: boolean;
        try {
          persisted = await this.repository.fail(job, leaseId, failure);
        } catch (persistenceError) {
          result.persistenceFailed += 1;
          recordPrivacyOutcome(job, "persistence_failed", startedAt);
          recordStructuredLog("error", "privacy.failure_persistence_failed", {
            tenant_id: job.tenantId,
            privacy_job_id: job.id,
            error_code: safeErrorCode(persistenceError),
          });
          continue;
        }
        if (!persisted) {
          result.leaseLost += 1;
          recordPrivacyOutcome(job, "lease_lost", startedAt);
        } else if ("legalHold" in failure && failure.legalHold) {
          result.legalHoldBlocked += 1;
          recordPrivacyOutcome(job, "legal_hold_blocked", startedAt);
        } else if (failure.retryable && job.attempts < job.maxAttempts) {
          result.failedRetryable += 1;
          recordPrivacyOutcome(job, "failed_retryable", startedAt);
        } else {
          result.failedTerminal += 1;
          recordPrivacyOutcome(job, "failed_terminal", startedAt);
        }
      }
    }
    return result;
  }

  private async process(job: PrivacyJob, leaseId: string): Promise<Record<string, unknown> | "deferred"> {
    // Corrections are documented requests. They never authorize data deletion
    // or external side effects, but a worker-created correction job still
    // transitions through the same fenced completion path.
    if (job.jobType === "CORRECTION") return { correctionRequested: true };
    const discovered = await this.repository.discover(job, leaseId);
    if (job.jobType === "EXPORT") {
      const artifact = await this.export(job, leaseId);
      const local = await this.repository.finalize(job, leaseId);
      return {
        ...local,
        ...discovered,
        participantIdentities: artifact.participantIdentities,
        metaDirectAliases: artifact.metaDirectAliases,
        metaDirectIdentityEvents: artifact.metaDirectIdentityEvents,
        metaDirectRecipients: artifact.metaDirectRecipients,
        metaCoexistenceMessages: artifact.metaCoexistenceMessages,
        metaCoexistenceContacts: artifact.metaCoexistenceContacts,
        metaBillingEvidence: artifact.metaBillingEvidence,
        metaAccountPolicies: artifact.metaAccountPolicies,
        metaAccountTransitions: artifact.metaAccountTransitions,
        metaRoutingEvents: artifact.metaRoutingEvents,
        metaRoutingActions: artifact.metaRoutingActions,
        messagingConversations: artifact.messagingConversations,
        messagingParticipantAddresses: artifact.messagingParticipantAddresses,
        messagingMessages: artifact.messagingMessages,
        messagingReceipts: artifact.messagingReceipts,
        messagingChannelTypes: artifact.messagingChannelTypes,
        messagingProviderAdapters: artifact.messagingProviderAdapters,
        messagingConnections: artifact.messagingConnections,
        messagingConnectionRevisions: artifact.messagingConnectionRevisions,
        messagingWebhookRoutes: artifact.messagingWebhookRoutes,
        metaManagedAuthority: artifact.metaManagedAuthority,
        metaFinancialEffects: artifact.metaFinancialEffects,
        metaCostAssessments: artifact.metaCostAssessments,
        metaCostTariffs: artifact.metaCostTariffs,
        metaCostStatements: artifact.metaCostStatements,
        metaCostSourceReviewStatus: artifact.metaCostSourceReviewStatus,
        metaSignupAttempts: artifact.metaSignupAttempts,
        groupWorkspaceParticipants: artifact.groupWorkspaceParticipants,
        exportArtifactId: artifact.id,
        exportExpiresAt: artifact.expiresAt,
      };
    }

    if(await this.repository.hasPendingFinanceReview(job))throw new PrivacyRepositoryError(
      "FINANCE_SOURCE_REVIEW_REQUIRED","A retained financial source requires review before privacy processing can continue",false);
    const drainStartedAt = this.now();
    const processedTargetIds = new Set<string>();
    let client: PrivacyZammadClient | undefined;
    for (let round = 0; round < this.maxDeletionRounds; round += 1) {
      if (round > 0 && this.now() - drainStartedAt >= this.deletionDrainBudgetMs) break;
      const fetched = await this.repository.targets(job);
      const pending = fetched.filter(
        (target) => target.state === "PENDING" && target.type !== "NORMALIZED_MESSAGE" && !processedTargetIds.has(target.id),
      );
      if (pending.length === 0) break;
      for (const target of pending) processedTargetIds.add(target.id);

      const ticketTargets = pending.filter((target) => target.type === "ZAMMAD_TICKET");
      const userTargets = pending.filter((target) => target.type === "ZAMMAD_USER");
      const objectTargets = pending.filter((target) => isPrivacyObjectTarget(target));

      if (ticketTargets.length > 0) {
        client ??= await this.zammad(job, leaseId);
        const zammadClient = client;
        await runBounded(ticketTargets, this.zammadTicketDeleteConcurrency, async (target) => {
          const attempts = await this.repository.beginTargetExternal(job, leaseId, target);
          await observeZammad("privacy_delete_ticket", () => zammadClient.deleteTicket(target.targetId, { id: target.id, attempts }));
          await this.repository.markTargetExternal(job, leaseId, target);
        });
      }

      if (userTargets.length > 0) {
        client ??= await this.zammad(job, leaseId);
        for (const target of userTargets) {
          const deferred = await this.processUserPrivacyTask(job, leaseId, target, client);
          if (deferred) return "deferred";
        }
      }

      if (objectTargets.length > 0) {
        for (const target of objectTargets) assertPrivacyObjectKey(job, target);
        await runBounded(objectTargets, this.objectDeleteConcurrency, async (target) => {
          await this.repository.beginTargetExternal(job, leaseId, target);
          await this.storage.delete(target.objectKey!);
          await this.repository.markTargetExternal(job, leaseId, target);
        });
      }

      if (fetched.length < TARGET_FETCH_BATCH_SIZE) break;
    }
    if (await this.repository.hasPendingExternalTargets(job)) {
      if (!await this.repository.defer(job, leaseId, new Date(this.now() + 1_000).toISOString())) throw new Error("Privacy job lease was lost while deferring");
      return "deferred";
    }
    const local = await this.repository.finalize(job, leaseId);
    return { ...local, ...discovered };
  }

  private async export(job: PrivacyJob, leaseId: string) {
    if (!job.requestId) throw new PrivacyRepositoryError("EXPORT_REQUEST_MISSING", "Export request metadata is unavailable", false);
    const local = await this.repository.exportData(job, leaseId);
    const metaCoexistence = local.metaCoexistence ?? { messages: [], contacts: [] };
    const metaRouting = local.metaRouting ?? { events: [], actions: [] };
    const omnichannelMessaging = local.omnichannelMessaging ?? emptyOmnichannelMessagingExport();
    const zammad = await this.zammad(job, leaseId);
    let lastRenewedAt: number | undefined;
    const renewLease = async (force = false) => {
      const now = this.now();
      if (!force && lastRenewedAt !== undefined && now - lastRenewedAt < this.leaseRenewIntervalMs) return;
      await this.repository.renew(job, leaseId);
      lastRenewedAt = this.now();
    };
    const textEncoder = new TextEncoder();
    const tickets: Array<Record<string, unknown>> = [];
    let zammadBytes = 0;
    // A part that is full stops early; the next part continues after its last case.
    const zammadLimit = job.exportPart ? 25_000_000 : 40_000_000;
    let lastTicketId: string | undefined;
    let moreTickets = local.ticketIds.length === EXPORT_PART_TICKETS;
    let stoppedEarly = false;
    if (local.ticketIds.length > 0) {
      await renewLease(true);
    }
    for (let offset = 0; offset < local.ticketIds.length && !stoppedEarly; offset += this.exportHydrationConcurrency) {
      if (offset > 0) await renewLease();
      const chunk = local.ticketIds.slice(offset, offset + this.exportHydrationConcurrency);
      const settledChunk = await Promise.allSettled(chunk.map((ticketId) => hydrateExportTicket(zammad, ticketId)));
      for (const settled of settledChunk) {
        if (settled.status === "rejected") throw settled.reason;
        const hydrated = settled.value;
        if (hydrated.unavailable) {
          tickets.push({ id: hydrated.ticketId, unavailable: true });
          lastTicketId = hydrated.ticketId;
          continue;
        }
        zammadBytes += textEncoder.encode(JSON.stringify(hydrated.value)).byteLength;
        if (zammadBytes > zammadLimit && job.exportPart && tickets.length > 0) {
          moreTickets = true;
          stoppedEarly = true;
          break;
        }
        if (zammadBytes > zammadLimit && !job.exportPart) {
          throw new PrivacyRepositoryError("EXPORT_SCOPE_TOO_LARGE", "Export is too large; choose a narrower scope", false);
        }
        tickets.push(hydrated.value);
        lastTicketId = hydrated.ticketId;
      }
    }
    const nextCursors = job.exportPart
      ? { ...local.nextCursors, tickets: moreTickets && lastTicketId ? lastTicketId : null }
      : undefined;
    const bundle = {
      schemaVersion: 1,
      tenantId: job.tenantId,
      requestId: job.requestId,
      generatedAt: new Date(this.now()).toISOString(),
      scope: { type: job.scopeType, value: job.scopeValue },
      ...(job.exportPart && nextCursors
        ? { part: { number: job.exportPart.number, last: Object.values(nextCursors).every((cursor) => cursor === null) } }
        : {}),
      local: {
        messages: local.messages,
        participantIdentities: local.participantIdentities,
        ...(local.whatsappMarketingPreferences ? { whatsappMarketingPreferences: local.whatsappMarketingPreferences } : {}),
        ...(local.groupDetails ? { groupDetails: local.groupDetails } : {}),
        ...(local.groupNotes ? { groupNotes: local.groupNotes } : {}),
        metaDirectAliases: local.metaDirectAliases,
        metaDirectIdentityEvents: local.metaDirectIdentityEvents,
        metaDirectRecipients: local.metaDirectRecipients,
        metaCoexistence,
        metaBillingEvidence: local.metaBillingEvidence,
        metaAccountPolicies: local.metaAccountPolicies,
        metaAccountTransitions: local.metaAccountTransitions,
        metaRouting,
        omnichannelMessaging,
        metaManagedAuthority: local.metaManagedAuthority,
        metaFinancialEffects: local.metaFinancialEffects,
        metaCostAssessments: local.metaCostAssessments,
        metaCostTariffs: local.metaCostTariffs,
        metaCostStatements: local.metaCostStatements,
        metaCostSourceReviewStatus: local.metaCostSourceReviewStatus,
        metaSignupAttempts: local.metaSignupAttempts,
        groupWorkspaceParticipants: local.groupWorkspaceParticipants,
        correlations: local.correlations,
        botConversations: local.botConversations,
        botEvents: local.botEvents,
        botActions: local.botActions,
      },
      zammad: { tickets },
    };
    const bytes = textEncoder.encode(JSON.stringify(bundle));
    if (bytes.byteLength < 2 || bytes.byteLength > 52_428_800) {
      throw new PrivacyRepositoryError("EXPORT_SIZE_INVALID", "Export is too large; choose a narrower scope", false);
    }
    const objectKey = `tenants/${job.tenantId}/privacy-exports/${job.requestId}-${job.fencingToken}.json`;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await this.repository.reserveArtifactUpload(job, leaseId, objectKey);
    await renewLease(true);
    await this.storage.put(objectKey, bytes, {
        mime_type: "application/json",
        tenant_id: job.tenantId,
        privacy_request_id: job.requestId,
        sha256,
      });
    const artifact = await this.repository.persistArtifact(job, leaseId, { objectKey, sha256, byteSize: bytes.byteLength, ...(nextCursors ? { nextCursors } : {}) });
    return {
      ...artifact,
      participantIdentities: local.participantIdentities.length,
      metaDirectAliases: local.metaDirectAliases.length,
      metaDirectIdentityEvents: local.metaDirectIdentityEvents.length,
      metaDirectRecipients: local.metaDirectRecipients.length,
      metaCoexistenceMessages: metaCoexistence.messages.length,
      metaCoexistenceContacts: metaCoexistence.contacts.length,
      metaBillingEvidence: local.metaBillingEvidence.length,
      metaAccountPolicies: local.metaAccountPolicies.length,
      metaAccountTransitions: local.metaAccountTransitions.length,
      metaRoutingEvents: metaRouting.events.length,
      metaRoutingActions: metaRouting.actions.length,
      messagingConversations: omnichannelMessaging.conversations.length,
      messagingParticipantAddresses: omnichannelMessaging.participantAddresses.length,
      messagingMessages: omnichannelMessaging.messages.length,
      messagingReceipts: omnichannelMessaging.receipts.length,
      messagingChannelTypes: omnichannelMessaging.channelTypes.length,
      messagingProviderAdapters: omnichannelMessaging.providerAdapters.length,
      messagingConnections: omnichannelMessaging.connections.length,
      messagingConnectionRevisions: omnichannelMessaging.connectionRevisions.length,
      messagingWebhookRoutes: omnichannelMessaging.webhookRoutes.length,
      metaManagedAuthority: local.metaManagedAuthority.length,
      metaFinancialEffects: local.metaFinancialEffects.length,
      metaCostAssessments: local.metaCostAssessments.length,
      metaCostTariffs: local.metaCostTariffs.length,
      metaCostStatements: local.metaCostStatements.length,
      metaCostSourceReviewStatus: local.metaCostSourceReviewStatus.length,
      metaSignupAttempts: local.metaSignupAttempts.length,
      groupWorkspaceParticipants: local.groupWorkspaceParticipants.length,
    };
  }

  private async processUserPrivacyTask(
    job: PrivacyJob,
    leaseId: string,
    target: PrivacyTarget,
    client: PrivacyZammadClient,
  ) {
    let operationId = target.externalOperationId;
    let state: string;
    if (!operationId) {
      if (target.attempts > 0) {
        throw new PrivacyZammadError(
          "Zammad data-privacy task outcome requires operator reconciliation",
          "ZAMMAD_PRIVACY_OUTCOME_UNKNOWN",
          false,
        );
      }
      const attempts = await this.repository.beginTargetExternal(job, leaseId, target);
      const created = await observeZammad(
        "privacy_create_user_task",
        () => client.createUserDataPrivacyTask(target.targetId, { id: target.id, attempts }),
      );
      operationId = created.id;
      state = created.state;
      await this.repository.setTargetOperation(job, leaseId, target, operationId);
    } else {
      const startedAt = target.externalStartedAt ? new Date(target.externalStartedAt).getTime() : Number.NaN;
      if (!Number.isFinite(startedAt) || this.now() - startedAt > 24 * 60 * 60 * 1_000) {
        throw new PrivacyZammadError(
          "Zammad data-privacy task requires operator reconciliation",
          "ZAMMAD_PRIVACY_OUTCOME_UNKNOWN",
          false,
        );
      }
      await this.repository.renew(job, leaseId);
      state = (await observeZammad(
        "privacy_get_user_task",
        () => client.getDataPrivacyTask(operationId!, target),
      )).state;
    }
    if (["completed", "complete", "done", "finished", "successful", "succeeded"].includes(state)) {
      await this.repository.markTargetExternal(job, leaseId, target);
      return false;
    }
    if (["failed", "error", "cancelled", "canceled"].includes(state)) {
      throw new PrivacyZammadError("Zammad data-privacy task failed", "ZAMMAD_PRIVACY_TASK_FAILED", false);
    }
    const next = new Date(this.now() + 30_000).toISOString();
    if (!await this.repository.defer(job, leaseId, next)) throw new Error("Privacy job lease was lost while deferring");
    return true;
  }

  private async zammad(job: PrivacyJob, leaseId: string) {
    let secret;
    try {
      secret = await this.secrets.resolve(job.zammadPrivacySecretReference,{kind:"zammad",tenantId:job.tenantId,purpose:"privacy"});
    } catch (error) {
      if (error instanceof SecretResolutionError) throw error;
      throw new SecretResolutionError("Zammad privacy credential could not be resolved", true);
    }
    if (!secret.token) {
      throw new PrivacyZammadError("Zammad privacy credential is unavailable", "ZAMMAD_PRIVACY_CREDENTIAL_INVALID", false);
    }
    return new PrivacyZammadClient(job.zammadBaseUrl, secret.token, 30_000, { jobId: job.id, leaseId, fencingToken: job.fencingToken });
  }
}

function recordPrivacyOutcome(
  job: Pick<PrivacyJob, "jobType">,
  outcome: string,
  startedAt: number,
  summary?: Record<string, unknown>,
) {
  const jobType = job.jobType.toLowerCase();
  const attributes = { job_type: jobType, result: outcome };
  recordMetric("wasalx_privacy_job_total", 1, attributes);
  observeDuration("wasalx_privacy_job_duration_seconds", startedAt, attributes);
  if (job.jobType === "DELETE") recordMetric("wasalx_privacy_deletion_total", 1, { result: outcome });
  if (job.jobType === "EXPORT") recordMetric("wasalx_privacy_export_total", 1, { result: outcome });
  if (outcome === "legal_hold_blocked") {
    recordMetric("wasalx_privacy_legal_hold_block_total", 1, { job_type: jobType });
  }
  const unmatched = summary?.unmatchedDiagnostics;
  if (outcome === "succeeded" && typeof unmatched === "number" && Number.isSafeInteger(unmatched) && unmatched > 0) {
    recordMetric("wasalx_unmatched_diagnostic_purged_total", unmatched, { source: "retention_sweep" });
  }
}

async function observeZammad<T>(operation: string, task: () => Promise<T>) {
  const startedAt = Date.now();
  try {
    const value = await task();
    recordMetric("wasalx_ticket_operation_total", 1, { operation, component: "privacy", result: "succeeded" });
    observeDuration("wasalx_ticket_operation_seconds", startedAt, { operation, component: "privacy", result: "succeeded" });
    return value;
  } catch (error) {
    recordMetric("wasalx_ticket_operation_total", 1, { operation, component: "privacy", result: "failed" });
    observeDuration("wasalx_ticket_operation_seconds", startedAt, { operation, component: "privacy", result: "failed" });
    throw error;
  }
}

export function classifyPrivacyFailure(error: unknown, job: Pick<PrivacyJob, "attempts" | "maxAttempts">) {
  if (error instanceof PrivacyLegalHoldError) {
    return {
      retryable: false,
      legalHold: true,
      code: "LEGAL_HOLD_ACTIVE",
      safeError: "An active legal hold blocks this privacy deletion.",
    };
  }
  if (error instanceof PrivacyRepositoryError) {
    return retry(error.code, error.message, error.retryable, job);
  }
  if (error instanceof PrivacyZammadError) {
    return retry(error.code, error.message, error.retryable, job);
  }
  if (error instanceof SecretResolutionError) {
    return retry(
      "PRIVACY_SECRET_UNAVAILABLE",
      error.retryable ? "Privacy service credentials are temporarily unavailable." : "Privacy service credentials are invalid.",
      error.retryable,
      job,
    );
  }
  if (isStorageError(error)) {
    return retry(
      stringField(error, "code") ?? "PRIVACY_STORAGE_FAILURE",
      "Private object storage is unavailable for the privacy operation.",
      Boolean((error as { retryable?: unknown }).retryable),
      job,
    );
  }
  return retry("PRIVACY_UNEXPECTED_FAILURE", "Privacy processing failed temporarily.", true, job);
}

function retry(code: string, safeError: string, retryable: boolean, job: Pick<PrivacyJob, "attempts" | "maxAttempts">) {
  const canRetry = retryable && job.attempts < job.maxAttempts;
  const exhausted = retryable && !canRetry;
  return {
    retryable: canRetry,
    code: exhausted ? `${code}_EXHAUSTED`.slice(0, 100) : code,
    safeError: safeError.slice(0, 500),
    ...(canRetry ? { retryAt: new Date(Date.now() + retryDelay(job.attempts)).toISOString() } : {}),
  };
}

function assertPrivacyObjectKey(job: PrivacyJob, target: PrivacyTarget) {
  const key = target.objectKey;
  if (!key || key.length > 512 || /[\p{Cc}\p{Cf}]/u.test(key)) {
    throw new PrivacyRepositoryError("PRIVACY_OBJECT_KEY_MISSING", "Private object cleanup metadata is unavailable.", false);
  }
  if (target.type === "MEDIA_OBJECT") {
    const match = new RegExp(`^${escapeRegex(job.tenantId)}/sha256/([0-9a-f]{2})/([0-9a-f]{64})$`, "u").exec(key);
    if (!match || match[1] !== match[2]!.slice(0, 2)) throw invalidObjectKey();
    return;
  }
  if(target.type==="META_COST_SOURCE"){
    if(!/^[0-9a-f-]{36}$/u.test(target.targetId))throw invalidObjectKey();
    const prefix="tenants/"+job.tenantId+"/meta-cost-sources/"+target.targetId+"/";
    if(!key.startsWith(prefix)||!/^[0-9a-f]{64}\.bin$/u.test(key.slice(prefix.length)))throw invalidObjectKey();
    return;
  }
  const exportPrefix = `tenants/${job.tenantId}/privacy-exports/`;
  if (!key.startsWith(exportPrefix) || !/^[0-9a-f-]{36}(?:-[0-9]+)?\.json$/u.test(key.slice(exportPrefix.length))) throw invalidObjectKey();
  if (target.type === "EXPORT_OBJECT" && target.targetId !== key) throw invalidObjectKey();
}

function invalidObjectKey() {
  return new PrivacyRepositoryError("PRIVACY_OBJECT_KEY_INVALID", "Private object cleanup metadata is invalid.", false);
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function retryDelay(attempts: number) {
  return Math.min(3_600_000, 5_000 * 2 ** Math.min(Math.max(attempts - 1, 0), 10)) + Math.floor(Math.random() * 1_000);
}

function isStorageError(value: unknown): value is { code?: string; retryable?: boolean } {
  if (value === null || typeof value !== "object") return false;
  const code = stringField(value, "code");
  return typeof (value as { retryable?: unknown }).retryable === "boolean"
    && Boolean(code?.startsWith("MEDIA_STORAGE_") || code?.startsWith("PRIVACY_STORAGE_"));
}

function stringField(value: object, field: string) {
  const entry = (value as Record<string, unknown>)[field];
  return typeof entry === "string" ? entry : undefined;
}

type HydratedExportTicket =
  | { ticketId: string; unavailable: true }
  | { ticketId: string; unavailable: false; value: { ticket: Record<string, unknown>; articles: Array<Record<string, unknown>> } };

async function hydrateExportTicket(zammad: PrivacyZammadClient, ticketId: string): Promise<HydratedExportTicket> {
  const [ticketResult, articlesResult] = await Promise.allSettled([
    observeZammad("privacy_get_ticket", () => zammad.getTicket(ticketId)),
    observeZammad("privacy_get_articles", () => zammad.getTicketArticles(ticketId)),
  ]);
  if (ticketResult.status === "rejected") throw ticketResult.reason;
  const ticket = ticketResult.value;
  if (!ticket) return { ticketId, unavailable: true };
  if (articlesResult.status === "rejected") throw articlesResult.reason;
  return { ticketId, unavailable: false, value: { ticket, articles: articlesResult.value } };
}

function isPrivacyObjectTarget(target: PrivacyTarget): boolean {
  return (
    target.type === "MEDIA_OBJECT"
    || target.type === "EXPORT_ARTIFACT"
    || target.type === "EXPORT_OBJECT"
    || target.type === "META_COST_SOURCE"
  );
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstErrorIndex = Number.POSITIVE_INFINITY;
  let firstError: unknown;
  let aborted = false;

  const runner = async () => {
    while (!aborted) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        await worker(items[index]!, index);
      } catch (error) {
        aborted = true;
        if (index < firstErrorIndex) {
          firstErrorIndex = index;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runner()));
  if (firstErrorIndex !== Number.POSITIVE_INFINITY) {
    throw firstError;
  }
}
