import type { ZatcaEnvironment, ZatcaMessage } from "@wasalx/core/billing";
import type { StampedDocument } from "./zatca-stamp.js";

/** ZATCA's certificate token and its password, which together sign in to the API. */
export type ZatcaCredentials = { token: string; secret: string };
export type ZatcaAnswer =
  | { state: "CLEARED"; xml: string; messages: ZatcaMessage[] }
  | { state: "REJECTED" | "RETRY"; messages: ZatcaMessage[] };

/** ZATCA refused a connection step, or could not be reached (status 0). */
export class ZatcaRefusal extends Error {
  constructor(
    readonly status: number,
    readonly messages: ZatcaMessage[],
  ) {
    super("ZATCA refused the request");
  }
}

const MAX_ANSWER_BYTES = 2_000_000;
const PATHS: Record<ZatcaEnvironment, string> = {
  SIMULATION: "simulation",
  PRODUCTION: "core",
};
type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
const short = (value: unknown) =>
  // ZATCA's text is shown and stored, so it is bounded and holds no control characters.
  (typeof value === "string" ? value : "")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .slice(0, 300);

export class ZatcaClient {
  private readonly base: string;

  constructor(environment: ZatcaEnvironment) {
    const root =
      process.env.ZATCA_API_URL ??
      "https://gw-fatoora.zatca.gov.sa/e-invoicing";
    const url = new URL(`${root}/${PATHS[environment]}`);
    if (process.env.NODE_ENV === "production" && url.protocol !== "https:")
      throw new Error("ZATCA_API_URL must use HTTPS in production");
    this.base = url.href;
  }

  /** The one-time code and the certificate request give a certificate for the checks. */
  complianceCertificate(request: string, code: string) {
    return this.certificate("/compliance", { csr: request }, { OTP: code });
  }

  /** Each kind of document is checked before ZATCA gives the real certificate. */
  async checkSample(
    credentials: ZatcaCredentials,
    document: StampedDocument,
    uuid: string,
  ) {
    const { body, status } = await this.call(
      "/compliance/invoices",
      submission(document, uuid),
      signedIn(credentials),
    );
    if (body.clearanceStatus !== "CLEARED")
      throw new ZatcaRefusal(status, messages(status, body));
  }

  signingCertificate(credentials: ZatcaCredentials, requestId: string) {
    return this.certificate(
      "/production/csids",
      { compliance_request_id: requestId },
      signedIn(credentials),
    );
  }

  /** Clearance: ZATCA checks the document and returns it with its own stamp. */
  async clear(
    credentials: ZatcaCredentials,
    document: StampedDocument,
    uuid: string,
  ): Promise<ZatcaAnswer> {
    let answer;
    try {
      answer = await this.call(
        "/invoices/clearance/single",
        submission(document, uuid),
        { ...signedIn(credentials), "Clearance-Status": "1" },
      );
      // ZATCA answers this while clearance is switched off, and takes a report of the signed file instead.
      if (answer.status === 303) {
        answer = await this.call(
          "/invoices/reporting/single",
          submission(document, uuid),
          { ...signedIn(credentials), "Clearance-Status": "0" },
        );
        if (answer.body.reportingStatus === "REPORTED")
          return {
            state: "CLEARED",
            xml: document.xml,
            messages: messages(answer.status, answer.body),
          };
      }
    } catch (error) {
      if (error instanceof ZatcaRefusal)
        return { state: "RETRY", messages: error.messages };
      throw error;
    }
    const { body, status } = answer;
    const found = messages(status, body);
    if (
      body.clearanceStatus === "CLEARED" &&
      typeof body.clearedInvoice === "string"
    ) {
      const xml = Buffer.from(body.clearedInvoice, "base64").toString("utf8");
      if (xml.includes("<cbc:UUID"))
        return { state: "CLEARED", xml, messages: found };
    }
    // Only an answer about the document itself is final. A sign-in, traffic or server problem is not.
    return {
      state:
        [400, 409].includes(status) ||
        body.clearanceStatus === "NOT_CLEARED" ||
        body.reportingStatus === "NOT_REPORTED"
          ? "REJECTED"
          : "RETRY",
      messages: found,
    };
  }

  private async certificate(
    path: string,
    body: Json,
    headers: Record<string, string>,
  ) {
    const answer = await this.call(path, body, headers);
    const { binarySecurityToken: token, requestID, secret } = answer.body;
    if (
      answer.status !== 200 ||
      typeof token !== "string" ||
      typeof secret !== "string"
    )
      throw new ZatcaRefusal(
        answer.status,
        messages(answer.status, answer.body),
      );
    return { token, secret, requestId: String(requestID ?? "") };
  }

  private async call(
    path: string,
    body: Json,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: Json }> {
    try {
      const response = await fetch(`${this.base}${path}`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "accept-language": "en",
          "accept-version": "V2",
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      const mediaType = (response.headers.get("content-type") ?? "")
        .split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (
        response.status === 303 ||
        (!response.ok && !mediaType.includes("json"))
      ) {
        await response.body?.cancel().catch(() => undefined);
        return { status: response.status, body: {} };
      }
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("answer too large");
      }
      const text = await boundedAnswerText(response);
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // A gateway error page has no JSON; its status says enough.
      }
      return { status: response.status, body: record(parsed) };
    } catch {
      throw new ZatcaRefusal(0, [{ code: "UNREACHABLE", text: "" }]);
    }
  }
}

async function boundedAnswerText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      total += value.byteLength;
      if (total > MAX_ANSWER_BYTES) {
        throw new Error("answer too large");
      }
      chunks.push(value);
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(bytes);
}

const signedIn = ({ secret, token }: ZatcaCredentials) => ({
  authorization: `Basic ${Buffer.from(`${token}:${secret}`).toString("base64")}`,
});
const submission = ({ hash, xml }: StampedDocument, uuid: string) => ({
  invoiceHash: hash,
  uuid,
  invoice: Buffer.from(xml, "utf8").toString("base64"),
});

function messages(status: number, body: Json): ZatcaMessage[] {
  const results = record(body.validationResults);
  const found = [results.errorMessages, body.errors, results.warningMessages]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .slice(0, 20)
    .map((item) => {
      const { code, message } = record(item);
      return typeof item === "string"
        ? { code: "", text: short(item) }
        : { code: short(code), text: short(message) };
    });
  if (found.length || status === 200 || status === 202) return found;
  return [
    { code: `HTTP_${status}`, text: short(body.message ?? body.errorMessage) },
  ];
}
