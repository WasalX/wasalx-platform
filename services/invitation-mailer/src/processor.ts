import {
  recordMetric,
  recordStructuredLog,
  safeErrorCode,
  safeTenantLogId,
  withSpan,
} from "@wasalx/observability";
import {
  DEFAULT_CONCURRENCY,
  mapBounded,
  startWindow,
} from "./bounded-concurrency.js";
import type { InvitationMailerConfig } from "./config.js";
import {
  InvitationDeliveryError,
  buildInvitationAcceptanceUrl,
  decryptInvitationToken,
  type TransactionalEmailProvider,
} from "./provider.js";
import type {
  InvitationEmailJob,
  InvitationMailerStore,
} from "./repository.js";
import { MailerSecretError, type MailerSecretResolver } from "./secrets.js";

/** The job was claimed but not started, so nothing was sent. */
export const DELIVERY_DEFERRED = "EMAIL_DELIVERY_DEFERRED";

type Config = Pick<
  InvitationMailerConfig,
  | "workerId"
  | "batchSize"
  | "maxAttempts"
  | "privateKeyReferences"
  | "portalOrigin"
  | "sender"
  | "templateId"
  | "testRecipients"
  | "invitationBatchSize"
> &
  Partial<Pick<InvitationMailerConfig, "concurrency">>;

export class InvitationMailerProcessor {
  private readonly config: Config;
  private readonly store: InvitationMailerStore;
  private readonly secrets: MailerSecretResolver;
  private readonly provider: TransactionalEmailProvider;
  constructor(
    config: Config,
    store: InvitationMailerStore,
    secrets: MailerSecretResolver,
    provider: TransactionalEmailProvider,
  ) {
    this.config = config;
    this.store = store;
    this.secrets = secrets;
    this.provider = provider;
  }

  /** Once `signal` aborts, claimed jobs that have not started go back to the queue. */
  async drainOnce(signal?: AbortSignal) {
    const mayStart = startWindow(signal);
    const jobs = await this.store.claim(
      this.config.workerId,
      this.config.invitationBatchSize ?? this.config.batchSize,
    );
    const outcomes = await mapBounded(
      jobs,
      this.config.concurrency ?? DEFAULT_CONCURRENCY,
      (job) => (mayStart() ? this.process(job) : this.defer(job)),
    );
    return {
      claimed: jobs.length,
      sent: outcomes.filter((outcome) => outcome === "sent").length,
      retrying: outcomes.filter((outcome) => outcome === "retrying").length,
      terminal: outcomes.filter((outcome) => outcome === "terminal").length,
      stale: outcomes.filter((outcome) => outcome === "stale").length,
    };
  }

  private async defer(job: InvitationEmailJob) {
    const saved = await this.store.fail(job, this.config.workerId, {
      retryable: true,
      code: DELIVERY_DEFERRED,
      safeError: "Invitation delivery will be retried automatically.",
      nextAttemptAt: new Date(),
    });
    const outcome = saved ? "retrying" : "stale";
    recordJobMetric(outcome, DELIVERY_DEFERRED);
    return outcome;
  }

  private async process(job: InvitationEmailJob) {
    return withSpan(
      "invitation email delivery",
      {
        attributes: { "wasalx.component": "invitation_mailer" },
      },
      async () => {
        let providerReceipt: string | undefined;
        try {
          if (
            this.config.testRecipients &&
            !this.config.testRecipients.has(job.recipient_email)
          ) {
            throw new InvitationDeliveryError(
              "EMAIL_TEST_RECIPIENT_NOT_ALLOWED",
              false,
              "This invitation recipient is outside the configured test allowlist.",
            );
          }
          const token = await decryptInvitationToken({
            ciphertext: job.token_ciphertext,
            keyVersion: job.token_key_version,
            privateKeyReferences: this.config.privateKeyReferences,
            secrets: this.secrets,
          });
          const acceptanceUrl = buildInvitationAcceptanceUrl(
            this.config.portalOrigin,
            token,
          );
          const receipt = await this.provider.send({
            recipient: job.recipient_email,
            sender: this.config.sender,
            templateId: this.config.templateId,
            acceptanceUrl,
            expiresAt: job.expires_at,
            idempotencyKey: job.idempotency_key,
            deliveryId: job.id,
          });
          providerReceipt = receipt.messageId;
          const completed = await this.store.complete(
            job,
            this.config.workerId,
            receipt.messageId,
          );
          const outcome = completed ? "sent" : "stale";
          recordJobMetric(outcome, "none");
          recordStructuredLog(
            completed ? "info" : "warn",
            "invitation_mailer.delivery_finished",
            {
              tenant_id: safeTenantLogId(job.tenant_id),
              job_id: job.id,
              outcome,
            },
          );
          return outcome;
        } catch (error) {
          const failure = providerReceipt
            ? {
                code: "EMAIL_PROVIDER_RECEIPT_PERSISTENCE_UNKNOWN",
                retryable: false,
                safeMessage:
                  "Invitation delivery requires operator verification before any resend.",
              }
            : classifyFailure(error);
          const retryable =
            failure.retryable && job.attempts < this.config.maxAttempts;
          const outcome = retryable ? "retrying" : "terminal";
          const failed = await this.store.fail(job, this.config.workerId, {
            retryable,
            code: failure.code,
            safeError: retryable
              ? "Invitation delivery will be retried automatically."
              : failure.safeMessage,
            nextAttemptAt: nextAttempt(job.attempts),
          });
          const finalOutcome = failed ? outcome : "stale";
          recordJobMetric(finalOutcome, failure.code);
          recordStructuredLog(
            retryable ? "warn" : "error",
            "invitation_mailer.delivery_failed",
            {
              tenant_id: safeTenantLogId(job.tenant_id),
              job_id: job.id,
              outcome: finalOutcome,
              error_code: failure.code,
            },
          );
          return finalOutcome;
        }
      },
    );
  }
}

export function classifyFailure(error: unknown) {
  if (
    error instanceof InvitationDeliveryError ||
    error instanceof MailerSecretError
  ) {
    return {
      code: error.code,
      retryable: error.retryable,
      safeMessage:
        error instanceof InvitationDeliveryError
          ? error.safeMessage
          : "A required invitation delivery secret is unavailable.",
    };
  }
  return {
    code: safeErrorCode(error),
    retryable: true,
    safeMessage: "Invitation delivery failed unexpectedly.",
  };
}

export function nextAttempt(attempt: number, random = Math.random) {
  const exponent = Math.max(0, Math.min(attempt - 1, 10));
  const base = Math.min(15 * 60_000, 2_000 * 2 ** exponent);
  const jitter = 0.75 + Math.max(0, Math.min(1, random())) * 0.5;
  return new Date(Date.now() + Math.round(base * jitter));
}

export function recordJobMetric(
  outcome: string,
  reason: string,
  component = "invitation_mailer",
) {
  recordMetric("wasalx_worker_jobs_total", 1, {
    component,
    outcome,
    reason,
  });
  if (component === "notification_mailer") {
    recordMetric("wasalx_notification_email_total", 1, { component, outcome, reason });
  }
}
