import type {
  BillingDocument,
  BillingParty,
  BillingTaxTreatment,
} from "@wasalx/core/billing";
import {
  decimal,
  lastDay,
  saudiTime,
  type IssuedDocument,
} from "./billing-document.js";

/**
 * One document's place in ZATCA's chain. The chain starts when the platform is registered with ZATCA,
 * so until then every file is built as the first one: the hash is ZATCA's fixed start value.
 */
export type EInvoiceChain = { counter: number; previousHash: string };
export const FIRST_IN_CHAIN: EInvoiceChain = {
  counter: 1,
  previousHash:
    "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==",
};

/** ZATCA's tax categories, with the reason code each needs when no tax is charged. */
const CATEGORIES: Record<BillingTaxTreatment, { id: string; reason?: string }> =
  {
    STANDARD: { id: "S" },
    ZERO_RATED: { id: "Z", reason: "VATEX-SA-33" },
    OUT_OF_SCOPE: { id: "O", reason: "VATEX-SA-OOS" },
  };

/** ZATCA also wants to see a debit note before it connects a company. The platform issues none. */
export type EInvoiceDocument = Omit<IssuedDocument, "kind"> & {
  kind: BillingDocument | "debit-note";
};
const TYPE_CODES: Record<EInvoiceDocument["kind"], string> = {
  invoice: "388",
  "credit-note": "381",
  "debit-note": "383",
};

type Node = string | false | null;
// Escaped as canonical XML writes it, because ZATCA hashes that form of the file.
export const escapeText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const escapeAttribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");
function element(
  name: string,
  attributes: Record<string, string>,
  ...children: Node[]
) {
  const written = Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`)
    .join("");
  return `<${name}${written}>${children.filter(Boolean).join("")}</${name}>`;
}
const cac = (name: string, ...children: Node[]) =>
  element(`cac:${name}`, {}, ...children);
const cbc = (
  name: string,
  value: string | number,
  attributes: Record<string, string> = {},
) => element(`cbc:${name}`, attributes, escapeText(String(value)));

/** Unified national numbers start with 7; other registrations are commercial registrations. */
const registrationScheme = (value: string) =>
  /^7\d{9}$/u.test(value) ? "700" : "CRN";

function party({ address, name, registrationNumber, taxNumber }: BillingParty) {
  return cac(
    "Party",
    registrationNumber !== "" &&
      cac(
        "PartyIdentification",
        cbc("ID", registrationNumber, {
          schemeID:
            address.country === "SA"
              ? registrationScheme(registrationNumber)
              : "OTH",
        }),
      ),
    cac(
      "PostalAddress",
      cbc("StreetName", address.street),
      address.buildingNumber !== "" &&
        cbc("BuildingNumber", address.buildingNumber),
      address.district !== "" && cbc("CitySubdivisionName", address.district),
      cbc("CityName", address.city),
      address.postalCode !== "" && cbc("PostalZone", address.postalCode),
      cac("Country", cbc("IdentificationCode", address.country)),
    ),
    cac(
      "PartyTaxScheme",
      // A foreign tax number is not a Saudi VAT number, so it is left out.
      address.country === "SA" &&
        taxNumber !== "" &&
        cbc("CompanyID", taxNumber),
      cac("TaxScheme", cbc("ID", "VAT")),
    ),
    cac("PartyLegalEntity", cbc("RegistrationName", name)),
  );
}

/**
 * The unsigned UBL 2.1 file of a standard tax invoice or its credit note, as in ZATCA's XML implementation
 * standard. Element order is part of the format. `stamp` adds the signature and QR code.
 */
export function eInvoiceXml(
  { invoice, issuedAt, kind, number, taxSarMinor, uuid }: EInvoiceDocument,
  chain: EInvoiceChain = FIRST_IN_CHAIN,
  stamp?: { extensions: string; qr: string },
) {
  const issued = saudiTime(issuedAt);
  const { currency } = invoice;
  const amount = (name: string, minor: number, unit: string = currency) =>
    cbc(name, decimal(minor), { currencyID: unit });
  const percent = decimal(invoice.taxBasisPoints);
  const category = (name: string, reason?: string) =>
    cac(
      name,
      cbc("ID", CATEGORIES[invoice.taxTreatment].id),
      // What is outside the scope of tax has no rate.
      invoice.taxTreatment !== "OUT_OF_SCOPE" && cbc("Percent", percent),
      reason !== undefined && cbc("TaxExemptionReasonCode", reason),
      reason !== undefined &&
        invoice.taxReason &&
        cbc(
          "TaxExemptionReason",
          `${invoice.taxReason.ar} | ${invoice.taxReason.en}`,
        ),
      cac("TaxScheme", cbc("ID", "VAT")),
    );
  return `<?xml version="1.0" encoding="UTF-8"?>\n${element(
    "Invoice",
    {
      xmlns: "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2",
      "xmlns:cac":
        "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
      "xmlns:cbc":
        "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
      "xmlns:ext":
        "urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2",
    },
    stamp ? stamp.extensions : null,
    cbc("ProfileID", "reporting:1.0"),
    cbc("ID", number),
    cbc("UUID", uuid),
    cbc("IssueDate", issued.date),
    cbc("IssueTime", issued.time),
    // 01 is a standard invoice between businesses, which ZATCA clears before it is shared.
    // The fifth digit marks an export.
    cbc("InvoiceTypeCode", TYPE_CODES[kind], {
      name: invoice.taxTreatment === "ZERO_RATED" ? "0100100" : "0100000",
    }),
    cbc("DocumentCurrencyCode", currency),
    cbc("TaxCurrencyCode", "SAR"),
    kind !== "invoice" &&
      cac(
        "BillingReference",
        cac("InvoiceDocumentReference", cbc("ID", invoice.number)),
      ),
    cac(
      "AdditionalDocumentReference",
      cbc("ID", "ICV"),
      cbc("UUID", chain.counter),
    ),
    cac(
      "AdditionalDocumentReference",
      cbc("ID", "PIH"),
      cac(
        "Attachment",
        cbc("EmbeddedDocumentBinaryObject", chain.previousHash, {
          mimeCode: "text/plain",
        }),
      ),
    ),
    stamp
      ? cac(
          "AdditionalDocumentReference",
          cbc("ID", "QR"),
          cac(
            "Attachment",
            cbc("EmbeddedDocumentBinaryObject", stamp.qr, {
              mimeCode: "text/plain",
            }),
          ),
        )
      : null,
    stamp
      ? cac(
          "Signature",
          cbc("ID", "urn:oasis:names:specification:ubl:signature:Invoice"),
          cbc(
            "SignatureMethod",
            "urn:oasis:names:specification:ubl:dsig:enveloped:xades",
          ),
        )
      : null,
    cac("AccountingSupplierParty", party(invoice.seller)),
    cac("AccountingCustomerParty", party(invoice.buyer)),
    cac(
      "Delivery",
      cbc("ActualDeliveryDate", saudiTime(new Date(invoice.periodStart)).date),
      cbc("LatestDeliveryDate", lastDay(invoice)),
    ),
    kind !== "invoice" &&
      cac(
        "PaymentMeans",
        // 1 means no payment method is stated. The note is the reason, which a credit note must give.
        cbc("PaymentMeansCode", "1"),
        cbc("InstructionNote", invoice.creditNote?.reason ?? ""),
      ),
    cac(
      "TaxTotal",
      amount("TaxAmount", invoice.taxMinor),
      cac(
        "TaxSubtotal",
        amount("TaxableAmount", invoice.subtotalMinor),
        amount("TaxAmount", invoice.taxMinor),
        category("TaxCategory", CATEGORIES[invoice.taxTreatment].reason),
      ),
    ),
    cac("TaxTotal", amount("TaxAmount", taxSarMinor, "SAR")),
    cac(
      "LegalMonetaryTotal",
      amount("LineExtensionAmount", invoice.subtotalMinor),
      amount("TaxExclusiveAmount", invoice.subtotalMinor),
      amount("TaxInclusiveAmount", invoice.totalMinor),
      amount("PayableAmount", invoice.totalMinor),
    ),
    cac(
      "InvoiceLine",
      cbc("ID", 1),
      cbc("InvoicedQuantity", "1.000000", { unitCode: "PCE" }),
      amount("LineExtensionAmount", invoice.subtotalMinor),
      cac(
        "TaxTotal",
        amount("TaxAmount", invoice.taxMinor),
        amount("RoundingAmount", invoice.totalMinor),
      ),
      cac(
        "Item",
        cbc("Name", `${invoice.planNameAr} | ${invoice.planNameEn}`),
        category("ClassifiedTaxCategory"),
      ),
      cac("Price", amount("PriceAmount", invoice.subtotalMinor)),
    ),
  )}`;
}
