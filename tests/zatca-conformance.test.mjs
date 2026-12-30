import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import {
  decodeZatcaQr,
  fixtureHash,
  ZATCA_CONFORMANCE_FIXTURE_HASH,
  ZATCA_CONFORMANCE_FIXTURE_VERSION,
} from "../services/control-api/dist/zatca-conformance.js";
import {
  parseZatcaXml,
  verifyXmlSignature,
} from "../services/control-api/dist/zatca-xml.js";

test("ZATCA conformance fixtures are versioned and QR TLV decoding is fail-closed", () => {
  assert.match(
    ZATCA_CONFORMANCE_FIXTURE_VERSION,
    /^zatca-phase2-conformance-v1$/u,
  );
  assert.match(ZATCA_CONFORMANCE_FIXTURE_HASH, /^[0-9a-f]{64}$/u);
  const qr = Buffer.from([
    1, 3, 0xe2, 0x82, 0xac, 2, 1, 0x31, 3, 1, 0x32, 4, 1, 0x33, 5, 1, 0x34, 6,
    1, 0x35, 7, 1, 0x36, 8, 1, 0x37,
  ]).toString("base64");
  assert.equal(decodeZatcaQr(qr).length, 8);
  assert.throws(
    () => decodeZatcaQr(Buffer.from([1, 2, 0]).toString("base64")),
    /truncated/u,
  );
  assert.throws(
    () =>
      decodeZatcaQr(
        Buffer.from([
          1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
          1,
        ]).toString("base64"),
      ),
    /exactly eight/u,
  );
});

test("runtime fixture hash is the hash stamped into the conformance migration", async () => {
  const migration = await readFile(
    new URL(
      "../services/control-api/migrations/0303_zatca_conformance_gate.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const migrationHash = migration.match(
    /fixture_hash text NOT NULL CHECK \(fixture_hash='([0-9a-f]{64})'\)/u,
  )?.[1];
  assert.equal(migrationHash, ZATCA_CONFORMANCE_FIXTURE_HASH);
});

test("the conformance evidence hash is bound to the stamped fixture bytes", () => {
  const qr = Buffer.from([
    1, 1, 97, 2, 1, 98, 3, 1, 99, 4, 1, 49, 5, 1, 48, 6, 1, 49, 7, 1, 50, 8, 1,
    51,
  ]).toString("base64");
  const xml = (number) =>
    `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"><cbc:ID>${number}</cbc:ID><cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>${qr}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>`;
  const first = fixtureHash([{ xml: xml("one"), hash: "unused" }]);
  const second = fixtureHash([{ xml: xml("two"), hash: "unused" }]);
  assert.match(first, /^[0-9a-f]{64}$/u);
  assert.notEqual(
    first,
    second,
    "mutating a stamped fixture must invalidate its evidence hash",
  );
  assert.notEqual(
    first,
    ZATCA_CONFORMANCE_FIXTURE_HASH,
    "mutating a fixture must not produce the stamped conformance hash",
  );
});

test("signature verification rejects an invoice-digest-only shortcut", () => {
  const root = parseZatcaXml(
    `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2" xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ext:UBLExtensions><ext:UBLExtension><ds:Signature><ds:SignedInfo><ds:Reference URI=""><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>AAAA</ds:DigestValue></ds:Reference></ds:SignedInfo><ds:SignatureValue>AAAA</ds:SignatureValue></ds:Signature></ext:UBLExtension></ext:UBLExtensions></Invoice>`,
  );
  assert.throws(
    () => verifyXmlSignature(root, "AAAA", Buffer.alloc(1), Buffer.alloc(1)),
    /signature is incomplete|exactly two references/u,
  );
});
