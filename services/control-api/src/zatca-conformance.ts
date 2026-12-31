import { createHash } from "node:crypto";
import { FIRST_IN_CHAIN } from "./billing-einvoice.js";
import {
  canonicalizeXml,
  child,
  children,
  decodeBase64,
  parseZatcaXml,
  textContent,
  verifyXmlSignature,
  type XmlNode,
} from "./zatca-xml.js";

export const ZATCA_CONFORMANCE_FIXTURE_VERSION = "zatca-phase2-conformance-v1";
/** Evidence is accepted for thirty UTC days at both the API and database boundaries. */
export const ZATCA_CONFORMANCE_EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function isCurrentZatcaConformanceEvidence(
  verifiedAt: string | null | undefined,
  nowMs = Date.now(),
) {
  if (!verifiedAt) return false;
  const verifiedAtMs = Date.parse(verifiedAt);
  if (!Number.isFinite(verifiedAtMs) || verifiedAtMs > nowMs) return false;
  return nowMs - verifiedAtMs < ZATCA_CONFORMANCE_EVIDENCE_MAX_AGE_MS;
}
// This is the digest of the fixed synthetic samples after canonicalization. It is
// kept beside the migration contract while runZatcaConformance derives evidence
// from the stamped samples at runtime.
export const ZATCA_CONFORMANCE_FIXTURE_HASH =
  "400cf62137514d643b3f0440147c4f3ac8f7b8e1c2ab9ef0ec387abb65b0a517";
export type ZatcaTlv = { tag: number; value: Buffer };
export type StampedForConformance = { xml: string; hash: string };
export type ZatcaConformanceEvidence = {
  fixtureVersion: string;
  fixtureHash: string;
  checks: { ubl: boolean; tlv: boolean; pih: boolean; signature: boolean };
};

export function decodeZatcaQr(value: string): ZatcaTlv[] {
  const bytes = decodeBase64(value, "ZATCA QR");
  const fields: ZatcaTlv[] = [];
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 2 > bytes.length)
      throw new Error("ZATCA QR TLV header is truncated");
    const tag = bytes[offset]!;
    const length = bytes[offset + 1]!;
    offset += 2;
    if (length === 0 || offset + length > bytes.length)
      throw new Error("ZATCA QR TLV value is truncated");
    fields.push({ tag, value: bytes.subarray(offset, offset + length) });
    offset += length;
  }
  if (
    fields.length !== 8 ||
    fields.some((field, index) => field.tag !== index + 1)
  )
    throw new Error(
      "ZATCA QR must contain exactly eight sequential tags 1 through 8",
    );
  return fields;
}

const elementText = (root: XmlNode, prefix: string, name: string) => {
  const node = children(root, prefix, name)[0];
  if (!node || node.children.length || !node.text)
    throw new Error(`ZATCA ${prefix}:${name} is missing or malformed`);
  return node.text;
};
const reference = (root: XmlNode, id: string) => {
  const found = children(root, "cac", "AdditionalDocumentReference").find(
    (node) => elementText(node, "cbc", "ID") === id,
  );
  if (!found) throw new Error(`ZATCA ${id} reference is missing`);
  return found;
};
const referenceValue = (root: XmlNode, id: string) => {
  const node = child(
    child(reference(root, id), "cac", "Attachment")!,
    "cbc",
    "EmbeddedDocumentBinaryObject",
  );
  if (!node || node.children.length || !node.text)
    throw new Error(`ZATCA ${id} reference value is malformed`);
  return node.text;
};

function canonicalEvidenceBytes(documents: StampedForConformance[]) {
  return Buffer.from(
    documents
      .map(({ xml }) => {
        const root = parseZatcaXml(xml);
        const fields = decodeZatcaQr(referenceValue(root, "QR"));
        fields[6]!.value.fill(0);
        fields[7]!.value.fill(0);
        const qrNormalized = Buffer.concat(
          fields.flatMap(({ tag, value }) => [
            Buffer.from([tag, value.length]),
            value,
          ]),
        ).toString("base64");
        const signature = children(root, "ext", "UBLExtensions")[0];
        const all = (node: XmlNode): XmlNode[] => [
          node,
          ...node.children.flatMap(all),
        ];
        const signatureValue =
          signature &&
          all(signature).find(
            (item) =>
              item.prefix === "ds" && item.localName === "SignatureValue",
          );
        const certificate =
          signature &&
          all(signature).find(
            (item) =>
              item.prefix === "ds" && item.localName === "X509Certificate",
          );
        const properties =
          signature &&
          all(signature).find(
            (item) =>
              item.prefix === "xades" && item.localName === "SignedProperties",
          );
        if (signatureValue) signatureValue.text = "SIGNATURE";
        if (certificate) certificate.text = "CERTIFICATE";
        if (properties) {
          for (const item of all(properties)) {
            if (item.localName === "SigningTime") item.text = "SIGNING_TIME";
            if (item.localName === "DigestValue")
              item.text = "CERTIFICATE_DIGEST";
            if (item.localName === "X509IssuerName")
              item.text = "CERTIFICATE_ISSUER";
            if (item.localName === "X509SerialNumber")
              item.text = "CERTIFICATE_SERIAL";
          }
        }
        const qrNode = child(
          child(reference(root, "QR"), "cac", "Attachment")!,
          "cbc",
          "EmbeddedDocumentBinaryObject",
        )!;
        qrNode.text = qrNormalized;
        return canonicalizeXml(
          root,
          (node) =>
            !(node.prefix === "ext" && node.localName === "UBLExtensions"),
        );
      })
      .join("\n"),
    "utf8",
  );
}

export function fixtureHash(documents: StampedForConformance[]) {
  return createHash("sha256")
    .update(canonicalEvidenceBytes(documents))
    .digest("hex");
}

export function validateZatcaDocument(document: StampedForConformance) {
  const root = parseZatcaXml(document.xml);
  if (
    root.localName !== "Invoice" ||
    root.prefix ||
    root.namespace !== "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
  )
    throw new Error("ZATCA UBL Invoice root is invalid");
  if (elementText(root, "cbc", "ProfileID") !== "reporting:1.0")
    throw new Error("ZATCA UBL profile is invalid");
  const uuid = elementText(root, "cbc", "UUID");
  if (!/^[0-9a-f-]{36}$/iu.test(uuid))
    throw new Error("ZATCA UBL UUID is invalid");
  if (!/^\d+$/.test(elementText(root, "cbc", "InvoiceTypeCode")))
    throw new Error("ZATCA invoice type is invalid");
  for (const required of [
    "AccountingSupplierParty",
    "AccountingCustomerParty",
    "TaxTotal",
    "LegalMonetaryTotal",
    "InvoiceLine",
  ])
    if (!children(root, "cac", required).length)
      throw new Error(`ZATCA UBL ${required} is missing`);
  const qr = decodeZatcaQr(referenceValue(root, "QR"));
  const seller = child(
    child(root, "cac", "AccountingSupplierParty")!,
    "cac",
    "Party",
  )!;
  const supplierName = textContent(
    child(
      child(seller, "cac", "PartyLegalEntity")!,
      "cbc",
      "RegistrationName",
    )!,
  );
  const supplierTax = textContent(
    child(child(seller, "cac", "PartyTaxScheme")!, "cbc", "CompanyID")!,
  );
  const issueDate = elementText(root, "cbc", "IssueDate");
  const issueTime = elementText(root, "cbc", "IssueTime");
  const total = textContent(
    child(child(root, "cac", "LegalMonetaryTotal")!, "cbc", "PayableAmount")!,
  );
  const vat = textContent(
    child(children(root, "cac", "TaxTotal")[0]!, "cbc", "TaxAmount")!,
  );
  if (
    qr[0]!.value.toString() !== supplierName ||
    qr[1]!.value.toString() !== supplierTax ||
    qr[2]!.value.toString() !== `${issueDate}T${issueTime}` ||
    qr[3]!.value.toString() !== total ||
    qr[4]!.value.toString() !== vat
  )
    throw new Error("ZATCA QR fields 1 through 5 do not match the invoice");
  const hash = document.hash;
  if (
    decodeBase64(hash, "document hash").length !== 32 ||
    qr[5]!.value.toString() !== hash
  )
    throw new Error("ZATCA QR hash does not match the stamped document");
  verifyXmlSignature(
    root,
    hash,
    decodeBase64(qr[6]!.value.toString("utf8"), "ZATCA QR signature"),
    qr[7]!.value,
  );
  return {
    hash,
    fields: qr,
    uuid,
    type: elementText(root, "cbc", "InvoiceTypeCode"),
  };
}

export function runZatcaConformance(
  documents: StampedForConformance[],
): ZatcaConformanceEvidence {
  const expectedTypes = ["388", "381", "383"];
  if (documents.length !== expectedTypes.length)
    throw new Error(
      "ZATCA conformance requires invoice, credit note, and debit note fixtures",
    );
  let previousHash = FIRST_IN_CHAIN.previousHash;
  for (const [index, document] of documents.entries()) {
    const result = validateZatcaDocument(document);
    const root = parseZatcaXml(document.xml);
    if (result.type !== expectedTypes[index])
      throw new Error("ZATCA fixture document kind is out of order");
    if (
      elementText(reference(root, "ICV"), "cbc", "UUID") !==
      String(FIRST_IN_CHAIN.counter + index)
    )
      throw new Error("ZATCA ICV counter is not sequential");
    if (referenceValue(root, "PIH") !== previousHash)
      throw new Error("ZATCA PIH hash-chain link is invalid");
    previousHash = result.hash;
  }
  return {
    fixtureVersion: ZATCA_CONFORMANCE_FIXTURE_VERSION,
    fixtureHash: fixtureHash(documents),
    checks: { ubl: true, tlv: true, pih: true, signature: true },
  };
}
