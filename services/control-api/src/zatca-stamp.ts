import { createHash, sign } from "node:crypto";
import { saudiTime, taxQrContent } from "./billing-document.js";
import {
  eInvoiceXml,
  escapeText,
  type EInvoiceChain,
  type EInvoiceDocument,
} from "./billing-einvoice.js";
import { signingKey, type SigningCertificate } from "./zatca-certificate.js";

/** One signed file, and the hash that the next file in the chain names. */
export type StampedDocument = { xml: string; hash: string };

const sha256 = (value: string) => createHash("sha256").update(value, "utf8");
const DIGEST = `Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"`;

/**
 * Signs one e-invoice as ZATCA's security features standard describes (XAdES inside UBL). The file is
 * written in canonical form, so the text without the stamp is exactly what the hash covers.
 */
export function stampEInvoice(
  document: EInvoiceDocument,
  chain: EInvoiceChain,
  storedKey: string,
  certificate: SigningCertificate,
  now: Date,
): StampedDocument {
  const unsigned = eInvoiceXml(document, chain);
  const digest = sha256(unsigned.slice(unsigned.indexOf("<Invoice"))).digest();
  const hash = digest.toString("base64");
  const signature = sign("sha256", digest, signingKey(storedKey)).toString(
    "base64",
  );
  const signedAt = saudiTime(now);
  const properties = signedProperties(
    certificate,
    `${signedAt.date}T${signedAt.time}`,
  );
  const extensions = [
    "<ext:UBLExtensions><ext:UBLExtension>",
    "<ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI>",
    "<ext:ExtensionContent>",
    `<sig:UBLDocumentSignatures xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2" xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2" xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2">`,
    "<sac:SignatureInformation>",
    "<cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID>",
    "<sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>",
    `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Id="signature">`,
    "<ds:SignedInfo>",
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"></ds:CanonicalizationMethod>`,
    `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"></ds:SignatureMethod>`,
    `<ds:Reference Id="invoiceSignedData" URI=""><ds:Transforms>`,
    ...[
      "not(//ancestor-or-self::ext:UBLExtensions)",
      "not(//ancestor-or-self::cac:Signature)",
      "not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])",
    ].map(
      (path) =>
        `<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>${path}</ds:XPath></ds:Transform>`,
    ),
    `<ds:Transform Algorithm="http://www.w3.org/2006/12/xml-c14n11"></ds:Transform></ds:Transforms>`,
    `<ds:DigestMethod ${DIGEST}></ds:DigestMethod><ds:DigestValue>${hash}</ds:DigestValue></ds:Reference>`,
    `<ds:Reference Type="http://www.w3.org/2000/09/xmldsig#SignatureProperties" URI="#xadesSignedProperties">`,
    `<ds:DigestMethod ${DIGEST}></ds:DigestMethod><ds:DigestValue>${propertiesHash(properties)}</ds:DigestValue></ds:Reference>`,
    "</ds:SignedInfo>",
    `<ds:SignatureValue>${signature}</ds:SignatureValue>`,
    `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certificate.base64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>`,
    `<ds:Object><xades:QualifyingProperties xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" Target="signature">`,
    properties,
    "</xades:QualifyingProperties></ds:Object></ds:Signature>",
    "</sac:SignatureInformation></sig:UBLDocumentSignatures>",
    "</ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>",
  ].join("");
  // Tags 6 to 8: the hash, its signature and the public key.
  const qr = taxQrContent(document, [
    Buffer.from(hash),
    Buffer.from(signature),
    certificate.publicKey,
  ]);
  return { xml: eInvoiceXml(document, chain, { extensions, qr }), hash };
}

/** ZATCA's samples lay this element out like this, and its spaces and line breaks are part of the hash. */
function signedProperties(certificate: SigningCertificate, signedAt: string) {
  const line = (depth: number, value: string) =>
    `${" ".repeat(depth === 0 ? 0 : 32 + depth * 4)}${value}`;
  return [
    line(0, `<xades:SignedProperties Id="xadesSignedProperties">`),
    line(1, "<xades:SignedSignatureProperties>"),
    line(2, `<xades:SigningTime>${signedAt}</xades:SigningTime>`),
    line(2, "<xades:SigningCertificate>"),
    line(3, "<xades:Cert>"),
    line(4, "<xades:CertDigest>"),
    line(5, `<ds:DigestMethod ${DIGEST}/>`),
    line(5, `<ds:DigestValue>${certificate.hash}</ds:DigestValue>`),
    line(4, "</xades:CertDigest>"),
    line(4, "<xades:IssuerSerial>"),
    line(
      5,
      `<ds:X509IssuerName>${escapeText(certificate.issuer)}</ds:X509IssuerName>`,
    ),
    line(
      5,
      `<ds:X509SerialNumber>${certificate.serialNumber}</ds:X509SerialNumber>`,
    ),
    line(4, "</xades:IssuerSerial>"),
    line(3, "</xades:Cert>"),
    line(2, "</xades:SigningCertificate>"),
    line(1, "</xades:SignedSignatureProperties>"),
    `${" ".repeat(32)}</xades:SignedProperties>`,
  ].join("\n");
}
/** The element is hashed on its own, so it names the namespaces it inherits. */
function propertiesHash(properties: string) {
  const alone = properties
    .replace(
      "<xades:SignedProperties ",
      `<xades:SignedProperties xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" `,
    )
    .replace(
      /<ds:(\w+)/gu,
      `<ds:$1 xmlns:ds="http://www.w3.org/2000/09/xmldsig#"`,
    );
  return Buffer.from(sha256(alone).digest("hex")).toString("base64");
}

/** ZATCA's own QR code, from the file it cleared. */
export function clearedQr(xml: string) {
  return (
    /<cbc:ID>QR<\/cbc:ID>\s*<cac:Attachment>\s*<cbc:EmbeddedDocumentBinaryObject[^>]*>\s*([A-Za-z0-9+/=]+)\s*</u.exec(
      xml,
    )?.[1] ?? null
  );
}
