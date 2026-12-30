import {
  isNotificationKind,
  type NotificationKindDefinition,
  notificationKinds,
  notificationText,
  type NotificationLocale,
} from "@wasalx/core/notifications";
import {
  recordStructuredLog,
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
  DELIVERY_DEFERRED,
  classifyFailure,
  nextAttempt,
  recordJobMetric,
} from "./processor.js";
import {
  InvitationDeliveryError,
  escapeHtml,
  type NotificationEmailInput,
  type TransactionalEmailProvider,
} from "./provider.js";
import type {
  NotificationEmailJob,
  NotificationMailerStore,
} from "./repository.js";

type Config = Pick<
  InvitationMailerConfig,
  | "workerId"
  | "batchSize"
  | "maxAttempts"
  | "portalOrigin"
  | "sender"
  | "notificationTemplateId"
  | "testRecipients"
  | "notificationBatchSize"
> &
  Partial<Pick<InvitationMailerConfig, "concurrency">>;

const footer: Record<
  NotificationLocale,
  { open: string; why: (workspace: string) => string }
> = {
  en: {
    open: "Open WasalX",
    why: (workspace) =>
      `You get this alert as a member of ${workspace}. Choose your alerts in your WasalX account.`,
  },
  ar: {
    open: "افتح WasalX",
    why: (workspace) =>
      `يصلك هذا التنبيه لأنك عضو في ${workspace}. اختر تنبيهاتك من حسابك في WasalX.`,
  },
};

/** Staff language is not stored, so each email carries both languages. */
export function notificationEmail(
  job: Pick<
    NotificationEmailJob,
    "kind" | "params" | "occurrences" | "workspace_name"
  >,
  portalOrigin: string,
): Pick<NotificationEmailInput, "subject" | "text" | "html" | "actionUrl"> {
  if (!isNotificationKind(job.kind)) {
    throw new InvitationDeliveryError(
      "NOTIFICATION_KIND_UNKNOWN",
      false,
      "The alert kind is unknown.",
    );
  }
  const url = new URL("/app", portalOrigin);
  const { view, tab, target }: NotificationKindDefinition =
    notificationKinds[job.kind];
  url.searchParams.set("view", view);
  if (tab) url.searchParams.set("tab", tab);
  if (target === "ticket")
    url.searchParams.set("ticket", String(job.params.ticket));
  const actionUrl = url.toString();
  const workspace = `\u2068${job.workspace_name}\u2069`;
  const parts = (["en", "ar"] as const).map((locale) => ({
    locale,
    ...notificationText(
      job.kind as keyof typeof notificationKinds,
      locale,
      job.params,
      job.occurrences,
    ),
    open: footer[locale].open,
    why: footer[locale].why(workspace),
  }));
  return {
    // Isolation marks are for mixed-direction text; a mail subject shows them in some clients.
    subject: `${parts[0]!.title} · ${parts[1]!.title}`
      .replace(/[\u2068\u2069]/gu, "")
      .replace(/\p{Cc}/gu, " "),
    text: parts
      .map(
        (part) =>
          `${part.title}\n\n${part.body}\n\n${part.open}: ${actionUrl}\n\n${part.why}`,
      )
      .join("\n\n---\n\n"),
    html: parts
      .map(
        (part) =>
          `<div lang="${part.locale}" dir="${part.locale === "ar" ? "rtl" : "ltr"}">` +
          `<h2>${escapeHtml(part.title)}</h2><p>${escapeHtml(part.body)}</p>` +
          `<p><a href="${escapeHtml(actionUrl)}">${escapeHtml(part.open)}</a></p>` +
          `<p><small>${escapeHtml(part.why)}</small></p></div>`,
      )
      .join("<hr>"),
    actionUrl,
  };
}

export class NotificationMailerProcessor {
  private readonly config: Config;
  private readonly store: NotificationMailerStore;
  private readonly provider: Pick<
    TransactionalEmailProvider,
    "sendNotification"
  >;
  constructor(
    config: Config,
    store: NotificationMailerStore,
    provider: Pick<TransactionalEmailProvider, "sendNotification">,
  ) {
    this.config = config;
    this.store = store;
    this.provider = provider;
  }

  /** Once `signal` aborts, claimed jobs that have not started go back to the queue. */
  async drainOnce(signal?: AbortSignal) {
    const mayStart = startWindow(signal);
    const jobs = await this.store.claimNotifications(
      this.config.workerId,
      this.config.notificationBatchSize ?? this.config.batchSize,
    );
    const outcomes = await mapBounded(
      jobs,
      this.config.concurrency ?? DEFAULT_CONCURRENCY,
      (job) => (mayStart() ? this.process(job) : this.defer(job)),
    );
    const count = (outcome: (typeof outcomes)[number]) =>
      outcomes.filter((value) => value === outcome).length;
    return {
      claimed: jobs.length,
      sent: count("sent"),
      retrying: count("retrying"),
      terminal: count("terminal"),
      stale: count("stale"),
    };
  }

  private async defer(job: NotificationEmailJob) {
    const saved = await this.store.failNotification(job, this.config.workerId, {
      retryable: true,
      code: DELIVERY_DEFERRED,
      nextAttemptAt: new Date(),
    });
    return this.finish(job, saved ? "retrying" : "stale", DELIVERY_DEFERRED);
  }

  private async process(job: NotificationEmailJob) {
    return withSpan(
      "notification email delivery",
      { attributes: { "wasalx.component": "notification_mailer" } },
      async () => {
        let receipt: { messageId: string };
        try {
          if (
            this.config.testRecipients &&
            !this.config.testRecipients.has(job.recipient_email)
          ) {
            throw new InvitationDeliveryError(
              "EMAIL_TEST_RECIPIENT_NOT_ALLOWED",
              false,
              "This recipient is outside the configured test allowlist.",
            );
          }
          receipt = await this.provider.sendNotification({
            ...notificationEmail(job, this.config.portalOrigin),
            recipient: job.recipient_email,
            sender: this.config.sender,
            templateId:
              this.config.notificationTemplateId ?? "wasalx-notification-v1",
            idempotencyKey: `notification-${job.id}`,
            deliveryId: job.id,
          });
        } catch (error) {
          const failure = classifyFailure(error);
          const retryable =
            failure.retryable && job.attempts < this.config.maxAttempts;
          const saved = await this.store.failNotification(
            job,
            this.config.workerId,
            {
              retryable,
              code: failure.code,
              nextAttemptAt: nextAttempt(job.attempts),
            },
          );
          return this.finish(
            job,
            saved ? (retryable ? "retrying" : "terminal") : "stale",
            failure.code,
          );
        }
        // If this write fails, the lease expires and the job ends without a second email.
        const saved = await this.store.completeNotification(
          job,
          this.config.workerId,
          receipt.messageId,
        );
        return this.finish(job, saved ? "sent" : "stale", "none");
      },
    );
  }

  private finish(
    job: NotificationEmailJob,
    outcome: "sent" | "retrying" | "terminal" | "stale",
    code: string,
  ) {
    recordJobMetric(outcome, code, "notification_mailer");
    recordStructuredLog(
      outcome === "sent" ? "info" : "warn",
      "notification_mailer.delivery_finished",
      {
        tenant_id: safeTenantLogId(job.tenant_id),
        job_id: job.id,
        outcome,
        error_code: code,
      },
    );
    return outcome;
  }
}
