import { randomUUID } from "node:crypto";
import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
  UnprocessableEntityException,
} from "@nestjs/common";
import {
  billingEInvoiceProblems,
  billingPartyProblems,
  type BillingDocument,
  type BillingInvoice,
  type BillingParty,
  type ZatcaConnection,
  type ZatcaEnvironment,
  type ZatcaMessage,
} from "@wasalx/core/billing";
import { recordStructuredLog, safeErrorCode } from "@wasalx/observability";
import { issuedDocument } from "./billing-document.js";
import { FIRST_IN_CHAIN, type EInvoiceDocument } from "./billing-einvoice.js";
import { BillingRepository } from "./billing.repository.js";
import { SecretProvisioningService } from "./secret-provisioning.service.js";
import { WebhookSecretService } from "./webhook-secret.service.js";
import {
  certificateRequest,
  newSigningKey,
  readCertificate,
} from "./zatca-certificate.js";
import { ZatcaClient, ZatcaRefusal } from "./zatca-client.js";
import {
  clearedQr,
  stampEInvoice,
  type StampedDocument,
} from "./zatca-stamp.js";
import {
  isCurrentZatcaConformanceEvidence,
  runZatcaConformance,
  type ZatcaConformanceEvidence,
} from "./zatca-conformance.js";

const TICK_MS = 60_000;
const DOCUMENTS_PER_TICK = 50;

type Actor = { subject: string; requestId: string };
type Claim = {
  lease: string;
  environment: ZatcaEnvironment;
  secretReference: string;
  counter: number;
  previousHash: string | null;
  attempt: ({ id: string } & StampedDocument) | null;
  document: { id: string; kind: BillingDocument; invoice: BillingInvoice };
};

/** Connects the company to ZATCA and sends it every invoice and credit note, in order. */
@Injectable()
export class ZatcaService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly clients = new Map<
    ZatcaEnvironment,
    { apiUrl: string | undefined; client: ZatcaClient }
  >();

  constructor(
    private readonly billing: BillingRepository,
    private readonly secrets: SecretProvisioningService,
    private readonly resolver: WebhookSecretService,
  ) {}

  onApplicationBootstrap() {
    if (!this.billing.isConfigured()) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** ZATCA's three steps: a certificate for the checks, one sample of each document, the real certificate. */
  async connect(
    input: {
      environment: ZatcaEnvironment;
      code: string;
      branch: string;
      industry: string;
      expectedVersion: number;
    },
    actor: Actor,
  ) {
    if (input.environment === "PRODUCTION") {
      const current = await this.billing.zatca<ZatcaConnection>("status");
      if (!isCurrentZatcaConformanceEvidence(current.conformanceVerifiedAt)) {
        throw new UnprocessableEntityException({
          code: "ZATCA_CONFORMANCE_REQUIRED",
          message:
            "Run the synthetic ZATCA conformance checks before production activation",
        });
      }
    }
    const { settings } = await this.billing.catalog();
    const seller: BillingParty = {
      name: settings.sellerName,
      taxNumber: settings.sellerTaxNumber,
      registrationNumber: settings.sellerRegistrationNumber,
      address: settings.sellerAddress,
    };
    if (billingPartyProblems(seller, "seller").length)
      throw new UnprocessableEntityException({
        code: "ZATCA_SELLER_INCOMPLETE",
        message: "Complete the seller's details before connecting ZATCA",
      });
    const connectionId = randomUUID();
    const privateKey = newSigningKey();
    const client = this.client(input.environment);
    let certificate, expiresAt;
    let evidence: ZatcaConformanceEvidence;
    try {
      const compliance = await client.complianceCertificate(
        certificateRequest(
          {
            environment: input.environment,
            branch: input.branch,
            organization: seller.name,
            taxNumber: seller.taxNumber,
            city: seller.address.city,
            industry: input.industry,
            unitId: connectionId,
          },
          privateKey,
        ),
        input.code,
      );
      const signer = readCertificate(compliance.token);
      let chain = FIRST_IN_CHAIN;
      const stampedSamples: StampedDocument[] = [];
      for (const document of samples(seller)) {
        const stamped = stampEInvoice(
          document,
          chain,
          privateKey,
          signer,
          new Date("2026-01-01T00:00:00.000Z"),
        );
        await client.checkSample(compliance, stamped, document.uuid);
        stampedSamples.push(stamped);
        chain = { counter: chain.counter + 1, previousHash: stamped.hash };
      }
      evidence = runZatcaConformance(stampedSamples);
      certificate = await client.signingCertificate(
        compliance,
        compliance.requestId,
      );
      ({ expiresAt } = readCertificate(certificate.token));
    } catch (error) {
      if (error instanceof ZatcaRefusal)
        throw new UnprocessableEntityException({
          code: error.status ? "ZATCA_REFUSED" : "ZATCA_UNREACHABLE",
          message: "ZATCA did not accept the connection",
          details: error.messages,
        });
      throw error;
    }
    const secretReference = `secret://platform/zatca/${connectionId}`;
    await this.secrets.storeZatcaUnit(secretReference, {
      privateKey,
      token: certificate.token,
      secret: certificate.secret,
    });
    try {
      return await this.change(
        {
          environment: input.environment,
          branch: input.branch,
          industry: input.industry,
          connectionId,
          secretReference,
          certificateExpiresAt: expiresAt.toISOString(),
          conformanceFixtureVersion: evidence.fixtureVersion,
          conformanceFixtureHash: evidence.fixtureHash,
          conformanceChecks: evidence.checks,
          expectedVersion: input.expectedVersion,
        },
        actor,
      );
    } catch (error) {
      await this.forget(secretReference);
      throw error;
    }
  }

  disconnect(expectedVersion: number, actor: Actor) {
    return this.change({ environment: "OFF", expectedVersion }, actor);
  }

  private async change(input: Record<string, unknown>, actor: Actor) {
    const { previousSecretReference, ...connection } = await this.billing.zatca<
      ZatcaConnection & { previousSecretReference: string | null }
    >("connect", [input, actor.subject, actor.requestId]);
    if (previousSecretReference) await this.forget(previousSecretReference);
    return connection;
  }
  /** The connection no longer uses this key, so a failed deletion is only reported. */
  private async forget(reference: string) {
    try {
      await this.secrets.deleteSecret(reference);
    } catch (error) {
      recordStructuredLog("error", "billing.zatca_secret_not_deleted", {
        error_code: safeErrorCode(error),
      });
    }
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (let sent = 0; sent < DOCUMENTS_PER_TICK; sent += 1)
        if (!(await this.sendNext())) break;
    } catch (error) {
      recordStructuredLog("error", "billing.zatca_send_failed", {
        error_code: safeErrorCode(error),
      });
    } finally {
      this.running = false;
    }
  }

  /** Whether there may be another document to send now. */
  private async sendNext() {
    const claim = await this.billing.zatca<Claim | { document: null }>("claim");
    if (!claim.document) return false;
    const { document } = claim;
    const { invoice } = document;
    const issued = issuedDocument(invoice, document.kind);
    if (!issued) throw new Error("The claimed document does not exist");
    let attempt = claim.attempt;
    const problems = attempt ? [] : billingEInvoiceProblems(invoice);
    const owner = {
      documentId: document.id,
      kind: document.kind,
      invoiceId: invoice.id,
      tenantId: invoice.tenantId,
    };
    if (problems.length) {
      await this.billing.zatca("save", [
        claim.lease,
        {
          ...owner,
          messages: problems.map((code) => ({ code, text: "" })),
        },
      ]);
      return true;
    }
    const unit = await this.resolver.resolveZatcaUnit(claim.secretReference);
    if (!attempt) {
      const stamped = stampEInvoice(
        issued,
        claim.previousHash
          ? { counter: claim.counter, previousHash: claim.previousHash }
          : FIRST_IN_CHAIN,
        unit.privateKey,
        readCertificate(unit.token),
        new Date(),
      );
      const { id } = await this.billing.zatca<{ id: string }>("save", [
        claim.lease,
        { ...owner, ...stamped },
      ]);
      attempt = { id, ...stamped };
    }
    const answer = await this.client(claim.environment).clear(
      unit,
      attempt,
      issued.uuid,
    );
    await this.billing.zatca("finish", [
      claim.lease,
      attempt.id,
      answer.state === "CLEARED"
        ? { ...answer, qr: clearedQr(answer.xml) }
        : answer,
    ]);
    if (answer.state !== "CLEARED")
      recordStructuredLog("error", "billing.zatca_not_cleared", {
        state: answer.state,
        error_code: firstCode(answer.messages),
      });
    return answer.state !== "RETRY";
  }

  private client(environment: ZatcaEnvironment) {
    const apiUrl = process.env.ZATCA_API_URL;
    const cached = this.clients.get(environment);
    if (cached && cached.apiUrl === apiUrl) return cached.client;
    const created = new ZatcaClient(environment);
    this.clients.set(environment, { apiUrl, client: created });
    return created;
  }
}

const firstCode = (messages: ZatcaMessage[]) => messages[0]?.code ?? "UNKNOWN";

/** One of each document, for ZATCA's check before it connects a company. They are not real invoices. */
function samples(seller: BillingParty): EInvoiceDocument[] {
  // Fixed synthetic values keep the conformance artifact reproducible and contain no customer data.
  const at = "2026-01-01T00:00:00.000Z";
  const invoice: BillingInvoice = {
    id: "00000000-0000-4000-8000-000000000001",
    tenantId: "00000000-0000-4000-8000-000000000002",
    tenantName: "",
    number: "SAMPLE-1",
    state: "OPEN",
    planNameEn: "Sample",
    planNameAr: "عينة",
    currency: "SAR",
    subtotalMinor: 10_000,
    taxBasisPoints: 1_500,
    taxMinor: 1_500,
    taxTreatment: "STANDARD",
    taxReason: null,
    totalMinor: 11_500,
    paidMinor: 0,
    sarRate: 1,
    periodStart: at,
    periodEnd: "2026-01-31T00:00:00.000Z",
    issuedAt: at,
    dueAt: at,
    seller,
    buyer: {
      name: "عميل تجريبي",
      taxNumber: "399999999900003",
      registrationNumber: "1010000000",
      address: {
        street: "شارع تجريبي",
        buildingNumber: "1234",
        district: "العليا",
        city: "الرياض",
        postalCode: "12345",
        country: "SA",
      },
    },
    revision: 1,
    creditNote: {
      id: "00000000-0000-4000-8000-000000000003",
      number: "SAMPLE-2",
      reason: "عينة",
      issuedAt: at,
    },
    zatca: { invoice: null, "credit-note": null },
    payments: [],
  };
  const sample = issuedDocument(invoice, "invoice")!;
  return [
    sample,
    issuedDocument(invoice, "credit-note")!,
    {
      ...sample,
      kind: "debit-note",
      uuid: "00000000-0000-4000-8000-000000000004",
      number: "SAMPLE-3",
    },
  ];
}
