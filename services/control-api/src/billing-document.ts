import type { BillingDocument, BillingInvoice } from "@wasalx/core/billing";

/** What the PDF and the e-invoice both state about one issued document. */
export type IssuedDocument = {
  kind: BillingDocument;
  /** A Saudi tax invoice, which only a seller registered for VAT issues. */
  tax: boolean;
  uuid: string;
  number: string;
  issuedAt: Date;
  invoice: BillingInvoice;
  taxSarMinor: number;
  totalSarMinor: number;
};

/** The invoice, or the credit note that cancelled it; null when there is no such credit note. */
export function issuedDocument(
  invoice: BillingInvoice,
  kind: BillingDocument,
): IssuedDocument | null {
  const source =
    kind === "credit-note"
      ? invoice.creditNote
      : { id: invoice.id, number: invoice.number, issuedAt: invoice.issuedAt };
  return (
    source && {
      kind,
      tax: invoice.seller.taxNumber !== "",
      uuid: source.id,
      number: source.number,
      issuedAt: new Date(source.issuedAt),
      invoice,
      taxSarMinor:
        invoice.taxSarMinor ?? Math.round(invoice.taxMinor * invoice.sarRate),
      totalSarMinor:
        invoice.totalSarMinor ??
        Math.round(invoice.totalMinor * invoice.sarRate),
    }
  );
}

/** Whole minor units as an exact decimal, for documents and exports. */
export const decimal = (minor: number) =>
  `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;

const SAUDI_TIME = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Riyadh",
  dateStyle: "short",
  timeStyle: "medium",
});
/** Saudi tax invoices carry the time in Saudi Arabia: 2026-10-05 and 14:03:09. */
export function saudiTime(value: Date) {
  const [date = "", time = ""] = SAUDI_TIME.format(value).split(" ");
  return { date, time };
}
/** The last full day the invoice covers: the next period starts during the day it ends. */
export const lastDay = (invoice: BillingInvoice) =>
  saudiTime(new Date(new Date(invoice.periodEnd).getTime() - 86_400_000)).date;

/**
 * ZATCA's QR code content: seller, VAT number, time, total and VAT, each as a tag, a length and UTF-8
 * bytes. A signed file adds its own tags from 6.
 */
export function taxQrContent(
  document: Omit<IssuedDocument, "kind">,
  signed: Buffer[] = [],
) {
  const { date, time } = saudiTime(document.issuedAt);
  const values = [
    document.invoice.seller.name,
    document.invoice.seller.taxNumber,
    `${date}T${time}`,
    decimal(document.totalSarMinor),
    decimal(document.taxSarMinor),
  ];
  return Buffer.concat(
    [...values.map((value) => Buffer.from(value, "utf8")), ...signed].map(
      (bytes, index) => {
        // One byte holds the length, which only a very long name can exceed.
        const kept =
          bytes.length > 255
            ? Buffer.from(
                bytes
                  .subarray(0, 255)
                  .toString("utf8")
                  .replace(/\uFFFD+$/u, ""),
              )
            : bytes;
        return Buffer.concat([Buffer.from([index + 1, kept.length]), kept]);
      },
    ),
  ).toString("base64");
}
