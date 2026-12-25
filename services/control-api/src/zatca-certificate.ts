import {
  X509Certificate,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import type { ZatcaEnvironment } from "@wasalx/core/billing";

/** The signing key and certificate request ZATCA asks for, and what a signature needs from its certificate. */

function tlv(tag: number, value: Buffer) {
  const size: number[] = [];
  for (let rest = value.length; rest > 0; rest >>= 8) size.unshift(rest & 255);
  const length =
    value.length < 128 ? [value.length] : [128 | size.length, ...size];
  return Buffer.concat([Buffer.from([tag, ...length]), value]);
}
const sequence = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const utf8 = (value: string) => tlv(0x0c, Buffer.from(value, "utf8"));
const printable = (value: string) => tlv(0x13, Buffer.from(value, "ascii"));
const octets = (value: Buffer) => tlv(0x04, value);
function oid(dotted: string) {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const chunk = [part & 127];
    for (let left = part >> 7; left > 0; left >>= 7)
      chunk.unshift((left & 127) | 128);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
const names = (pairs: [type: string, value: Buffer][]) =>
  sequence(...pairs.map(([type, value]) => set(sequence(oid(type), value))));

/** ZATCA issues certificates only for this curve. */
export function newSigningKey() {
  return generateKeyPairSync("ec", { namedCurve: "secp256k1" })
    .privateKey.export({ type: "sec1", format: "der" })
    .toString("base64");
}
export const signingKey = (stored: string) =>
  createPrivateKey({
    key: Buffer.from(stored, "base64"),
    type: "sec1",
    format: "der",
  });

const TEMPLATES: Record<ZatcaEnvironment, string> = {
  SIMULATION: "PREZATCA-Code-Signing",
  PRODUCTION: "ZATCA-Code-Signing",
};

export type SigningUnit = {
  environment: ZatcaEnvironment;
  /** The branch, or the 10-digit tax number of the member in a VAT group. */
  branch: string;
  organization: string;
  taxNumber: string;
  city: string;
  industry: string;
  /** Tells this unit apart from the company's other invoicing systems. */
  unitId: string;
};

/** The certificate request as ZATCA's API takes it: base64 of the PEM text. */
export function certificateRequest(unit: SigningUnit, storedKey: string) {
  const key = signingKey(storedKey);
  const info = sequence(
    tlv(0x02, Buffer.from([0])),
    names([
      ["2.5.4.6", printable("SA")],
      ["2.5.4.11", utf8(unit.branch)],
      ["2.5.4.10", utf8(unit.organization)],
      ["2.5.4.3", utf8(`WasalX-${unit.taxNumber}`)],
    ]),
    createPublicKey(key).export({ type: "spki", format: "der" }),
    tlv(
      0xa0,
      sequence(
        oid("1.2.840.113549.1.9.14"),
        set(
          sequence(
            sequence(
              oid("1.3.6.1.4.1.311.20.2"),
              octets(printable(TEMPLATES[unit.environment])),
            ),
            sequence(
              oid("2.5.29.17"),
              octets(
                sequence(
                  tlv(
                    0xa4,
                    names([
                      ["2.5.4.4", utf8(`1-WasalX|2-1.0|3-${unit.unitId}`)],
                      ["0.9.2342.19200300.100.1.1", utf8(unit.taxNumber)],
                      // Standard invoices only: customers are always businesses.
                      ["2.5.4.12", utf8("1000")],
                      ["2.5.4.26", utf8(unit.city)],
                      ["2.5.4.15", utf8(unit.industry)],
                    ]),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const request = sequence(
    info,
    sequence(oid("1.2.840.10045.4.3.2")),
    tlv(0x03, Buffer.concat([Buffer.from([0]), sign("sha256", info, key)])),
  );
  const body = request.toString("base64").replace(/.{64}(?=.)/gu, "$&\n");
  return Buffer.from(
    `-----BEGIN CERTIFICATE REQUEST-----\n${body}\n-----END CERTIFICATE REQUEST-----\n`,
  ).toString("base64");
}

export type SigningCertificate = ReturnType<typeof readCertificate>;

/** ZATCA's token is base64 of the certificate, which is itself base64. */
export function readCertificate(token: string) {
  const base64 = Buffer.from(token, "base64")
    .toString("utf8")
    .replace(/\s+/gu, "");
  const certificate = new X509Certificate(Buffer.from(base64, "base64"));
  return {
    base64,
    // ZATCA's format is base64 of the hash written in hexadecimal.
    hash: Buffer.from(
      createHash("sha256").update(base64).digest("hex"),
    ).toString("base64"),
    issuer: certificate.issuer.split("\n").reverse().join(", "),
    serialNumber: BigInt(`0x${certificate.serialNumber}`).toString(),
    publicKey: certificate.publicKey.export({ type: "spki", format: "der" }),
    expiresAt: new Date(certificate.validTo),
  };
}
