import {
  constants,
  createHash,
  createPrivateKey,
  type KeyObject,
  privateDecrypt,
  X509Certificate,
} from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";
import { getSystemErrorMap } from "node:util";
import nodemailer from "nodemailer";
import { canonicalEmail } from "./config.js";
import { MailerSecretError, type MailerSecretResolver } from "./secrets.js";
import { traceCarrierHeaders } from "@wasalx/observability";

const INVITATION_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export class InvitationDeliveryError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly safeMessage: string;
  constructor(code: string, retryable: boolean, safeMessage: string) {
    super(safeMessage);
    this.name = "InvitationDeliveryError";
    this.code = code;
    this.retryable = retryable;
    this.safeMessage = safeMessage;
  }
}

export type TransactionalEmailInput = {
  recipient: string;
  sender: string;
  templateId: string;
  acceptanceUrl: string;
  expiresAt?: string;
  idempotencyKey: string;
  deliveryId: string;
};

export type NotificationEmailInput = Pick<
  TransactionalEmailInput,
  "recipient" | "sender" | "templateId" | "idempotencyKey" | "deliveryId"
> & { subject: string; text: string; html: string; actionUrl: string };

export interface TransactionalEmailProvider {
  send(input: TransactionalEmailInput): Promise<{ messageId: string }>;
  sendNotification(
    input: NotificationEmailInput,
  ): Promise<{ messageId: string }>;
  close(): void;
}

export async function invitationDeliverySecretsReady(input: {
  providerSecretReference: string;
  privateKeyReferences: ReadonlyMap<string, string>;
  secrets: MailerSecretResolver;
}) {
  try {
    const checks = await Promise.all([
      providerCredentialReady(input.secrets, input.providerSecretReference),
      ...[...input.privateKeyReferences].map(([version, reference]) =>
        privateKeyReady(input.secrets, version, reference),
      ),
    ]);
    if (checks.every(Boolean)) return true;
  } catch {
    // An unreadable secret or key counts as not ready.
  }
  // An unusable value must not stay cached after it is corrected.
  input.secrets.invalidate?.(input.providerSecretReference);
  for (const reference of input.privateKeyReferences.values()) {
    input.secrets.invalidate?.(reference);
  }
  return false;
}

async function providerCredentialReady(
  secrets: MailerSecretResolver,
  reference: string,
) {
  const secret = await secrets.resolve(reference);
  const credential = secret.apiKey ?? secret.token ?? secret.value;
  return Boolean(
    credential &&
    credential.length >= 8 &&
    credential.length <= 4_096 &&
    !hasControlCharacter(credential),
  );
}

async function privateKeyReady(
  secrets: MailerSecretResolver,
  version: string,
  reference: string,
) {
  const secret = await secrets.resolve(reference);
  if (secret.keyVersion !== undefined && secret.keyVersion !== version) {
    return false;
  }
  const pem = secret.privateKeyPem ?? secret.value;
  if (!pem || pem.length > 16_384) return false;
  parsedPrivateKey(pem);
  return true;
}

const MAX_PARSED_KEYS = 16;
/** Keyed by the PEM digest, so a changed key never matches. Ordered from least to most recently used. */
const parsedKeys = new Map<string, KeyObject>();

function parsedPrivateKey(pem: string) {
  const digest = createHash("sha256").update(pem).digest("hex");
  const key = parsedKeys.get(digest) ?? createPrivateKey(pem);
  parsedKeys.delete(digest);
  parsedKeys.set(digest, key);
  if (parsedKeys.size > MAX_PARSED_KEYS) {
    parsedKeys.delete(parsedKeys.keys().next().value!);
  }
  return key;
}

type SmtpReadinessErrorClass =
  | "dns"
  | "timeout"
  | "connection_refused"
  | "tls"
  | "tls_ca_unavailable"
  | "auth_refused"
  | "protocol"
  | "secret_unavailable"
  | "unknown";

type ProviderReadiness =
  | { ready: true; errorClass?: never }
  | { ready: false; errorClass: SmtpReadinessErrorClass };

export class HttpsTransactionalEmailProvider implements TransactionalEmailProvider {
  private readonly endpoint: URL;
  private readonly secretReference: string;
  private readonly secrets: MailerSecretResolver;
  constructor(
    endpoint: URL,
    secretReference: string,
    secrets: MailerSecretResolver,
  ) {
    this.endpoint = endpoint;
    this.secretReference = secretReference;
    this.secrets = secrets;
  }

  async send(input: TransactionalEmailInput) {
    return this.deliver(input, {
      acceptance_url: input.acceptanceUrl,
      ...(input.expiresAt ? { expires_at: input.expiresAt } : {}),
    });
  }

  async sendNotification(input: NotificationEmailInput) {
    return this.deliver(input, {
      subject: input.subject,
      text: input.text,
      html: input.html,
      action_url: input.actionUrl,
    });
  }

  private async deliver(
    input: EmailEnvelope & { templateId: string; idempotencyKey: string },
    personalization: Record<string, string>,
  ) {
    validateTransactionalEmailInput(input);
    const apiKey = await this.apiKey();
    let response = await this.post(input, personalization, apiKey);
    if (
      (response.status === 401 || response.status === 403) &&
      this.secrets.invalidate
    ) {
      // The cached key may have been rotated. A refused key sent nothing, so a new one may try once.
      this.secrets.invalidate(this.secretReference);
      const current = await this.apiKey().catch((error: unknown) => {
        discardBody(response);
        throw error;
      });
      if (current !== apiKey) {
        discardBody(response);
        response = await this.post(input, personalization, current);
      }
    }

    if (!response.ok) {
      discardBody(response);
      const retryable =
        response.status === 408 ||
        response.status === 409 ||
        response.status === 425 ||
        response.status === 429 ||
        response.status >= 500;
      throw new InvitationDeliveryError(
        `EMAIL_PROVIDER_${response.status}`,
        retryable,
        retryable
          ? "The transactional email provider temporarily rejected delivery."
          : "The transactional email provider rejected the invitation.",
      );
    }

    const receipt = await boundedJson(response);
    const candidate = isRecord(receipt)
      ? (receipt.id ?? receipt.message_id ?? receipt.messageId)
      : undefined;
    if (
      typeof candidate !== "string" ||
      !candidate.trim() ||
      candidate.length > 512 ||
      hasControlCharacter(candidate)
    ) {
      throw new InvitationDeliveryError(
        "EMAIL_PROVIDER_RECEIPT_INVALID",
        true,
        "The transactional email provider did not return a valid receipt.",
      );
    }
    return { messageId: candidate.trim() };
  }

  private async apiKey() {
    const secret = await this.secrets.resolve(this.secretReference);
    const apiKey = secret.apiKey ?? secret.token ?? secret.value;
    if (
      !apiKey ||
      apiKey.length < 8 ||
      apiKey.length > 4_096 ||
      hasControlCharacter(apiKey)
    ) {
      throw invalidCredential(this.secrets, this.secretReference);
    }
    return apiKey;
  }

  private async post(
    input: EmailEnvelope & { templateId: string; idempotencyKey: string },
    personalization: Record<string, string>,
    apiKey: string,
  ) {
    try {
      return await fetch(this.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
          "idempotency-key": input.idempotencyKey,
          ...traceCarrierHeaders(),
        },
        body: JSON.stringify({
          from: input.sender,
          to: [input.recipient],
          template_id: input.templateId,
          personalization,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new InvitationDeliveryError(
        "EMAIL_PROVIDER_UNAVAILABLE",
        true,
        "The transactional email provider is temporarily unavailable.",
      );
    }
  }

  async ready(): Promise<ProviderReadiness> {
    return { ready: true };
  }

  close() {
    // Each request ends with its response, so nothing stays open.
  }
}

/** Also forgets the secret, so a corrected one works at once. */
function invalidCredential(secrets: MailerSecretResolver, reference: string) {
  secrets.invalidate?.(reference);
  return new InvitationDeliveryError(
    "EMAIL_PROVIDER_CREDENTIAL_INVALID",
    false,
    "The transactional email credential is invalid.",
  );
}

/** Frees the connection of a response whose body nobody reads. */
function discardBody(response: Response) {
  void response.body?.cancel().catch(() => undefined);
}

type SmtpDeliveryResult = {
  accepted?: unknown[];
  rejected?: unknown[];
  pending?: unknown[];
  messageId?: unknown;
};
type SmtpMessage = ReturnType<typeof smtpInvitationMessage>;
type SmtpMailer = {
  verify(): Promise<unknown>;
  sendMail(message: SmtpMessage): Promise<SmtpDeliveryResult>;
  close(): void;
};
type SmtpPoolLimits = { maxConnections: number; maxMessages: number };
type SmtpMailerOptions = ReturnType<typeof smtpOptions> &
  (ReturnType<typeof smtpPoolOptions> | { pool?: undefined });
type SmtpMailerFactory = (options: SmtpMailerOptions) => SmtpMailer;
const createSmtpMailer: SmtpMailerFactory = (options) =>
  options.pool
    ? nodemailer.createTransport(options)
    : nodemailer.createTransport(options);
type SmtpCredentials = { username: string; password: string };
type SmtpTransport = {
  /** What the connections were opened with. A change to any of it needs a new transport. */
  openedWith: SmtpCredentials & { ca: string | undefined };
  mailer: SmtpMailer;
  inFlight: number;
  retired: boolean;
};
const SMTP_READY_CACHE_MS = 60_000;
const SMTP_CA_UNAVAILABLE = "EMAIL_PROVIDER_SMTP_CA_UNAVAILABLE";

export class SmtpTransactionalEmailProvider implements TransactionalEmailProvider {
  private readonly endpoint: URL;
  private readonly secretReference: string;
  private readonly secrets: MailerSecretResolver;
  private readonly sender: string;
  private readonly caFile: string | undefined;
  private readonly mailerFactory: SmtpMailerFactory;
  private readonly now: () => number;
  private readonly pool: SmtpPoolLimits | undefined;
  private transport: SmtpTransport | undefined;
  private ca: { pem: string; identity: string } | undefined;
  private closed = false;
  private verificationCache:
    { expiresAt: number; result: ProviderReadiness } | undefined;
  private verificationInFlight: Promise<ProviderReadiness> | undefined;
  constructor(
    endpoint: URL,
    secretReference: string,
    secrets: MailerSecretResolver,
    sender: string,
    {
      caFile,
      mailerFactory = createSmtpMailer,
      now = Date.now,
      pool,
    }: {
      caFile?: string;
      mailerFactory?: SmtpMailerFactory;
      now?: () => number;
      /** Keeps SMTP connections open between emails. Without it each email uses its own. */
      pool?: SmtpPoolLimits;
    } = {},
  ) {
    this.endpoint = endpoint;
    this.secretReference = secretReference;
    this.secrets = secrets;
    this.sender = sender;
    this.caFile = caFile;
    this.mailerFactory = mailerFactory;
    this.now = now;
    this.pool = pool;
  }

  async send(input: TransactionalEmailInput) {
    return this.deliver(input, smtpInvitationMessage);
  }

  async sendNotification(input: NotificationEmailInput) {
    return this.deliver(input, smtpNotificationMessage);
  }

  private async deliver<T extends EmailEnvelope>(
    input: T,
    message: (input: T) => SmtpMessage,
  ) {
    validateTransactionalEmailInput(input);
    if (input.sender !== this.sender) {
      throw new InvitationDeliveryError(
        "EMAIL_PROVIDER_SENDER_INVALID",
        false,
        "The SMTP sender is invalid.",
      );
    }
    const credentials = await this.credentials();
    let attempt = await this.attempt(credentials, () => message(input));
    if ("error" in attempt && isRefusedLogin(attempt.error)) {
      const rotated = await this.rotatedCredentials(credentials);
      if (rotated) attempt = await this.attempt(rotated, () => message(input));
    }
    if ("error" in attempt) {
      const failure = classifySmtpFailure(attempt.error);
      throw new InvitationDeliveryError(
        failure.code,
        failure.retryable,
        failure.retryable
          ? "The SMTP provider is temporarily unavailable before delivery."
          : "SMTP delivery requires operator verification before any resend.",
      );
    }
    const { result } = attempt;
    const accepted = (result.accepted ?? []).map(String);
    const rejected = result.rejected ?? [];
    const pending = result.pending ?? [];
    if (
      accepted.length !== 1 ||
      accepted[0].toLowerCase() !== input.recipient.toLowerCase() ||
      rejected.length ||
      pending.length
    ) {
      throw new InvitationDeliveryError(
        pending.length
          ? "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN"
          : "EMAIL_PROVIDER_SMTP_REJECTED",
        false,
        pending.length
          ? "SMTP delivery requires operator verification."
          : "The SMTP provider rejected the invitation.",
      );
    }
    const messageId =
      typeof result.messageId === "string" ? result.messageId.trim() : "";
    if (
      !messageId ||
      messageId.length > 512 ||
      hasControlCharacter(messageId)
    ) {
      throw new InvitationDeliveryError(
        "EMAIL_PROVIDER_RECEIPT_INVALID",
        false,
        "The SMTP provider did not return a valid receipt.",
      );
    }
    return { messageId };
  }

  /** Sends once. Only an error from the send itself is returned; earlier failures throw. */
  private async attempt(
    credentials: SmtpCredentials,
    message: () => SmtpMessage,
  ): Promise<{ result: SmtpDeliveryResult } | { error: unknown }> {
    const transport = this.acquire(credentials, await this.currentCa());
    try {
      return { result: await transport.mailer.sendMail(message()) };
    } catch (error) {
      this.distrustOnTrustFailure(error, transport);
      return { error };
    } finally {
      transport.inFlight -= 1;
      closeWhenUnused(transport);
    }
  }

  /** Must stay synchronous: nothing may retire the transport between its choice and its use. */
  private acquire({ username, password }: SmtpCredentials, ca?: string) {
    if (this.closed) {
      throw new InvitationDeliveryError(
        "EMAIL_PROVIDER_CLOSED",
        true,
        "The SMTP provider is shutting down.",
      );
    }
    let transport = this.transport;
    if (
      !transport ||
      transport.openedWith.username !== username ||
      transport.openedWith.password !== password ||
      transport.openedWith.ca !== ca
    ) {
      const options = smtpOptions(this.endpoint, username, password, ca);
      transport = {
        openedWith: { username, password, ca },
        mailer: this.mailerFactory(
          this.pool ? { ...options, ...smtpPoolOptions(this.pool) } : options,
        ),
        inFlight: 0,
        retired: !this.pool,
      };
      this.retire(this.transport);
      if (this.pool) this.transport = transport;
    }
    transport.inFlight += 1;
    return transport;
  }

  /** Emails already on the transport finish first; closing it earlier would lose queued ones. */
  private retire(transport: SmtpTransport | undefined) {
    if (!transport) return;
    if (this.transport === transport) this.transport = undefined;
    transport.retired = true;
    closeWhenUnused(transport);
  }

  /** After a login or TLS failure, the next attempt reads the secret and CA again on new connections. */
  private distrustOnTrustFailure(error: unknown, transport?: SmtpTransport) {
    if (!["auth_refused", "tls"].includes(classifySmtpReadinessError(error))) {
      return;
    }
    this.secrets.invalidate?.(this.secretReference);
    this.ca = undefined;
    this.retire(transport);
  }

  /** Returns the credentials only when they changed since `refused` was read. */
  private async rotatedCredentials(refused: SmtpCredentials) {
    if (!this.secrets.invalidate) return undefined;
    const current = await this.credentials();
    return current.username === refused.username &&
      current.password === refused.password
      ? undefined
      : current;
  }

  /** Checks the CA file before every send and reads it again whenever it changed. */
  private async currentCa() {
    if (this.caFile === undefined) return undefined;
    const cached = this.ca;
    if (cached) {
      const identity = await stat(this.caFile, { bigint: true }).then(
        fileIdentity,
        () => undefined,
      );
      if (identity === cached.identity) return cached.pem;
      this.ca = undefined;
    }
    const { pem, identity } = await readSmtpCa(this.caFile);
    this.ca = identity === undefined ? undefined : { pem, identity };
    return pem;
  }

  close() {
    this.closed = true;
    this.ca = undefined;
    this.retire(this.transport);
  }

  async ready(): Promise<ProviderReadiness> {
    const cached = this.verificationCache;
    if (cached && this.now() < cached.expiresAt) return cached.result;
    if (this.verificationInFlight) return this.verificationInFlight;
    const verification = this.verifyReady();
    this.verificationInFlight = verification;
    try {
      return await verification;
    } finally {
      if (this.verificationInFlight === verification)
        this.verificationInFlight = undefined;
    }
  }

  private async verifyReady(): Promise<ProviderReadiness> {
    let result: ProviderReadiness;
    try {
      const credentials = await this.credentials();
      try {
        await this.verify(credentials);
      } catch (error) {
        if (!isRefusedLogin(error)) throw error;
        const rotated = await this.rotatedCredentials(credentials);
        if (!rotated) throw error;
        await this.verify(rotated);
      }
      result = { ready: true };
    } catch (error) {
      result = { ready: false, errorClass: classifySmtpReadinessError(error) };
    }
    this.verificationCache = {
      expiresAt: this.now() + SMTP_READY_CACHE_MS,
      result,
    };
    return result;
  }

  /** Uses its own connection, so readiness proves a full login and never waits for the pool. */
  private async verify({ username, password }: SmtpCredentials) {
    const ca = await this.currentCa();
    const mailer = this.mailerFactory(
      smtpOptions(this.endpoint, username, password, ca),
    );
    try {
      await mailer.verify();
    } catch (error) {
      this.distrustOnTrustFailure(error);
      throw error;
    } finally {
      mailer.close();
    }
  }

  private async credentials(): Promise<SmtpCredentials> {
    const secret = await this.secrets.resolve(this.secretReference);
    const password = secret.apiKey ?? secret.token ?? secret.value;
    if (
      typeof password !== "string" ||
      password.length < 8 ||
      password.length > 4_096 ||
      hasControlCharacter(password)
    ) {
      throw invalidCredential(this.secrets, this.secretReference);
    }
    let username = this.sender;
    if (secret.smtpUsername !== undefined) {
      try {
        username = canonicalEmail(secret.smtpUsername, "SMTP login");
      } catch {
        throw invalidCredential(this.secrets, this.secretReference);
      }
    }
    return { username, password };
  }
}

function closeWhenUnused(transport: SmtpTransport) {
  if (transport.retired && transport.inFlight === 0) transport.mailer.close();
}

/** A refused login ends before any message data, so trying other credentials cannot send twice. */
function isRefusedLogin(error: unknown) {
  return (
    classifySmtpReadinessError(error) === "auth_refused" &&
    classifySmtpFailure(error).code !== "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN"
  );
}

type EmailEnvelope = Pick<
  TransactionalEmailInput,
  "recipient" | "sender" | "deliveryId"
>;

function validateTransactionalEmailInput(input: EmailEnvelope) {
  try {
    if (
      canonicalEmail(input.recipient, "Invitation recipient") !==
      input.recipient
    )
      throw new Error();
  } catch {
    throw new InvitationDeliveryError(
      "EMAIL_PROVIDER_RECIPIENT_INVALID",
      false,
      "The invitation recipient is invalid.",
    );
  }
  try {
    if (canonicalEmail(input.sender, "Invitation sender") !== input.sender)
      throw new Error();
  } catch {
    throw new InvitationDeliveryError(
      "EMAIL_PROVIDER_SENDER_INVALID",
      false,
      "The invitation sender is invalid.",
    );
  }
  if (!UUID.test(input.deliveryId)) {
    throw new InvitationDeliveryError(
      "EMAIL_PROVIDER_DELIVERY_ID_INVALID",
      false,
      "The invitation delivery identity is invalid.",
    );
  }
}

export async function smtpTransportOptions(
  endpoint: URL,
  username: string,
  password: string,
  caFile?: string,
) {
  const ca = caFile === undefined ? undefined : (await readSmtpCa(caFile)).pem;
  return smtpOptions(endpoint, username, password, ca);
}

function smtpPoolOptions({ maxConnections, maxMessages }: SmtpPoolLimits) {
  return {
    pool: true as const,
    maxConnections,
    maxMessages,
    // Nodemailer requeues only a message of which nothing was sent. The bound keeps it inside the job lease.
    maxRequeues: 2,
    // Below socketTimeout, so an idle connection says goodbye instead of timing out.
    idleTimeout: 5_000,
  };
}

function smtpOptions(
  endpoint: URL,
  username: string,
  password: string,
  ca?: string,
) {
  return {
    host: endpoint.hostname,
    port: Number(endpoint.port),
    secure: endpoint.protocol === "smtps:",
    requireTLS: endpoint.protocol === "smtp:",
    auth: { user: username, pass: password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
    disableFileAccess: true,
    disableUrlAccess: true,
    tls: {
      servername: endpoint.hostname,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2" as const,
      ...(ca === undefined ? {} : { ca }),
    },
  };
}

const MAX_SMTP_CA_BYTES = 65_536;

/** Changes when the file is replaced, rewritten or gets other permissions. */
function fileIdentity(stats: BigIntStats) {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(
    ":",
  );
}

/** `identity` is missing when the file changed during the read, so the result must not be reused. */
async function readSmtpCa(
  caFile: string,
): Promise<{ pem: string; identity: string | undefined }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      caFile,
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
    );
    const stats = await handle.stat({ bigint: true });
    if (stats.isFile() && stats.size > 0 && stats.size <= MAX_SMTP_CA_BYTES) {
      const buffer = Buffer.allocUnsafe(MAX_SMTP_CA_BYTES + 1);
      let total = 0;
      while (total < buffer.byteLength) {
        const { bytesRead } = await handle.read(
          buffer,
          total,
          buffer.byteLength - total,
          null,
        );
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > 0 && total <= MAX_SMTP_CA_BYTES) {
        const pem = new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, total),
        );
        const certificatePattern =
          /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/gu;
        const certificates = pem.match(certificatePattern);
        if (
          certificates &&
          !pem.replace(certificatePattern, "").trim() &&
          certificates.every(
            (certificate) => new X509Certificate(certificate).ca,
          )
        ) {
          const identity = fileIdentity(stats);
          const unchanged =
            fileIdentity(await handle.stat({ bigint: true })) === identity;
          return { pem, identity: unchanged ? identity : undefined };
        }
      }
    }
  } catch {
    // File errors can include the mount path and parser errors can include input details.
  } finally {
    await handle?.close().catch(() => {});
  }
  throw new InvitationDeliveryError(
    SMTP_CA_UNAVAILABLE,
    true,
    "The SMTP CA file is unavailable or invalid.",
  );
}

function stableMessageId(
  input: EmailEnvelope,
  purpose: string,
  prefix: string,
) {
  const senderDomain = input.sender
    .slice(input.sender.lastIndexOf("@") + 1)
    .toLowerCase();
  const receiptKey = createHash("sha256")
    .update(`${purpose}\0`)
    .update(input.deliveryId)
    .digest("hex");
  return `<${prefix}-${receiptKey}@${senderDomain}>`;
}

export function smtpNotificationMessage(
  input: NotificationEmailInput,
): SmtpMessage {
  return {
    from: input.sender,
    to: input.recipient,
    subject: input.subject,
    text: input.text,
    html: input.html,
    messageId: stableMessageId(input, "wasalx-notification", "wasalx-alert"),
    headers: { "X-WasalX-Template": input.templateId },
  };
}

export function smtpInvitationMessage(input: TransactionalEmailInput) {
  const expiry = input.expiresAt
    ? `\n\nThis invitation expires at ${input.expiresAt}.`
    : "";
  return {
    from: input.sender,
    to: input.recipient,
    subject: "You're invited to WasalX",
    text: `You have been invited to WasalX.\n\nOpen this secure link to accept the invitation:\n${input.acceptanceUrl}${expiry}`,
    html: `<p>You have been invited to WasalX.</p><p><a href="${escapeHtml(input.acceptanceUrl)}">Accept the invitation</a></p>${input.expiresAt ? `<p>This invitation expires at ${escapeHtml(input.expiresAt)}.</p>` : ""}`,
    messageId: stableMessageId(input, "wasalx-invitation", "wasalx-invite"),
    headers: { "X-WasalX-Template": input.templateId },
  };
}

function classifySmtpReadinessError(error: unknown): SmtpReadinessErrorClass {
  if (
    error instanceof MailerSecretError ||
    (error instanceof InvitationDeliveryError &&
      error.code === "EMAIL_PROVIDER_CREDENTIAL_INVALID")
  ) {
    return "secret_unavailable";
  }
  if (
    error instanceof InvitationDeliveryError &&
    error.code === SMTP_CA_UNAVAILABLE
  ) {
    return "tls_ca_unavailable";
  }
  if (!isRecord(error)) return "unknown";

  const cause = isRecord(error.cause) ? error.cause : {};
  // Nodemailer replaces socket error codes and retains the original code separately.
  const codes = [
    error.code,
    error.originalCode,
    error.errno,
    cause.code,
    cause.originalCode,
    cause.errno,
  ].map((code) =>
    typeof code === "number" ? getSystemErrorMap().get(code)?.[0] : code,
  );
  if (codes.includes("ETIMEDOUT") || codes.includes("ESOCKETTIMEDOUT"))
    return "timeout";
  if (
    codes.includes("EDNS") ||
    codes.includes("ENOTFOUND") ||
    codes.includes("EAI_AGAIN")
  )
    return "dns";
  if (codes.includes("ECONNREFUSED")) return "connection_refused";
  if (
    codes.includes("ETLS") ||
    codes.some(
      (code) =>
        typeof code === "string" &&
        /^(?:ERR_(?:TLS|SSL|OSSL)_|CERT_|UNABLE_TO_(?:VERIFY|GET)_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$)/u.test(
          code,
        ),
    )
  )
    return "tls";
  if (codes.includes("EAUTH") || codes.includes("ENOAUTH"))
    return "auth_refused";
  if (
    codes.includes("EPROTOCOL") ||
    (error.code === "ECONNECTION" && error.command === "EHLO")
  ) {
    return "protocol";
  }
  if (error.responseCode === 534 || error.responseCode === 535)
    return "auth_refused";
  return "unknown";
}

export function classifySmtpFailure(error: unknown) {
  const candidate =
    error && typeof error === "object"
      ? (error as Record<string, unknown>)
      : {};
  const command =
    typeof candidate.command === "string"
      ? candidate.command.toUpperCase()
      : "";
  const responseCode =
    typeof candidate.responseCode === "number" ? candidate.responseCode : 0;
  const preConnect =
    candidate.code === "EDNS" || candidate.errno === "ECONNREFUSED";
  const preData = /^(?:EHLO|HELO|AUTH(?:\s+\S+)?|MAIL FROM|RCPT TO)$/u.test(
    command,
  );
  const transient = [421, 450, 451, 452, 454].includes(responseCode);
  if (preConnect || preData)
    return preConnect || transient
      ? { code: "EMAIL_PROVIDER_SMTP_UNAVAILABLE", retryable: true }
      : { code: "EMAIL_PROVIDER_SMTP_REJECTED", retryable: false };
  return { code: "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN", retryable: false };
}

export function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/gu,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character] ?? character,
  );
}

type EncryptedInvitationToken = {
  ciphertext: Buffer;
  keyVersion: string;
  privateKeyReferences: ReadonlyMap<string, string>;
  secrets: MailerSecretResolver;
};

export async function decryptInvitationToken(input: EncryptedInvitationToken) {
  const reference = input.privateKeyReferences.get(input.keyVersion);
  if (!reference) {
    throw new InvitationDeliveryError(
      "INVITATION_KEY_VERSION_UNKNOWN",
      false,
      "The invitation encryption key version is unavailable.",
    );
  }
  try {
    return await decryptWithReference(input, reference);
  } catch (error) {
    if (
      !(error instanceof InvitationDeliveryError) ||
      !input.secrets.invalidate
    ) {
      throw error;
    }
    // A cached key may be out of date, and this failure ends the job, so read the key once more.
    input.secrets.invalidate(reference);
    return decryptWithReference(input, reference);
  }
}

async function decryptWithReference(
  input: EncryptedInvitationToken,
  reference: string,
) {
  const secret = await input.secrets.resolve(reference);
  if (
    secret.keyVersion !== undefined &&
    secret.keyVersion !== input.keyVersion
  ) {
    throw new InvitationDeliveryError(
      "INVITATION_KEY_VERSION_MISMATCH",
      false,
      "The invitation encryption key version does not match.",
    );
  }
  const pem = secret.privateKeyPem ?? secret.value;
  if (!pem || pem.length > 16_384) {
    throw new InvitationDeliveryError(
      "INVITATION_PRIVATE_KEY_INVALID",
      false,
      "The invitation encryption key is invalid.",
    );
  }
  try {
    const plaintext = privateDecrypt(
      {
        key: parsedPrivateKey(pem),
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      input.ciphertext,
    );
    if (plaintext.byteLength > 256) throw new Error("plaintext_too_large");
    const payload = JSON.parse(
      Buffer.from(plaintext).toString("utf8"),
    ) as unknown;
    if (
      !isRecord(payload) ||
      Object.keys(payload).length !== 1 ||
      typeof payload.token !== "string" ||
      !INVITATION_TOKEN.test(payload.token)
    ) {
      throw new Error("invalid_envelope");
    }
    return payload.token;
  } catch {
    throw new InvitationDeliveryError(
      "INVITATION_DECRYPTION_FAILED",
      false,
      "The invitation token could not be decrypted.",
    );
  }
}

export function buildInvitationAcceptanceUrl(
  portalOrigin: string,
  token: string,
) {
  if (!INVITATION_TOKEN.test(token)) {
    throw new InvitationDeliveryError(
      "INVITATION_TOKEN_INVALID",
      false,
      "The invitation token is invalid.",
    );
  }
  const url = new URL("/invitations/accept", portalOrigin);
  // The token stays after `#`, so browsers do not send it in HTTP requests,
  // reverse-proxy logs, Referer headers, or server-rendered page probes.
  url.hash = `token=${encodeURIComponent(token)}`;
  return url.toString();
}

async function boundedJson(response: Response) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 16_384) {
    discardBody(response);
    throw new InvitationDeliveryError(
      "EMAIL_PROVIDER_RECEIPT_TOO_LARGE",
      true,
      "The transactional email provider returned an invalid receipt.",
    );
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 16_384) {
      await reader.cancel();
      throw new InvitationDeliveryError(
        "EMAIL_PROVIDER_RECEIPT_TOO_LARGE",
        true,
        "The transactional email provider returned an invalid receipt.",
      );
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } catch {
    throw new InvitationDeliveryError(
      "EMAIL_PROVIDER_RECEIPT_INVALID",
      true,
      "The transactional email provider returned an invalid receipt.",
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && !Array.isArray(value) && typeof value === "object";
}

function hasControlCharacter(value: string) {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}
