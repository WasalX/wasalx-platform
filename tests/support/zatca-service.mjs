import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  X509Certificate,
  createHash,
  createPublicKey,
  randomUUID,
  verify,
} from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIRST_HASH =
  "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==";
const PARTS = [
  /<ext:UBLExtensions>.*?<\/ext:UBLExtensions>/su,
  /<cac:AdditionalDocumentReference><cbc:ID>QR<\/cbc:ID>.*?<\/cac:AdditionalDocumentReference>/su,
  /<cac:Signature>.*?<\/cac:Signature>/su,
];
const one = (xml, pattern) => pattern.exec(xml)?.[1];

/**
 * Stands in for ZATCA's service. It issues real certificates and checks each file's hash,
 * signature, counter and link to the file before it. It does not know ZATCA's business rules.
 */
export async function startZatcaService() {
  const folder = await mkdtemp(join(tmpdir(), "zatca-"));
  const path = (name) => join(folder, name);
  const openssl = (...args) => execFileSync("openssl", args, { stdio: "pipe" });
  openssl(
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
    ...["-subj", "/DC=local/DC=example/CN=Synthetic CA"],
    ...["-keyout", path("ca.key"), "-out", path("ca.pem")],
  );
  const service = {
    code: "123345",
    /** Every document that was checked, as { path, counter, uuid, type, xml }. */
    received: [],
    /** Answers to give to the next documents, as { answer, counted }; a counted one takes its place in the chain. */
    next: [],
    url: "",
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(folder, { recursive: true, force: true });
    },
  };
  const accounts = new Map();
  const issue = async (request, chain) => {
    const id = randomUUID();
    await writeFile(path(`${id}.csr`), Buffer.from(request, "base64"));
    openssl("req", "-in", path(`${id}.csr`), "-noout", "-verify");
    openssl(
      ...["x509", "-req", "-days", "2", "-in", path(`${id}.csr`)],
      ...["-CA", path("ca.pem"), "-CAkey", path("ca.key"), "-CAcreateserial"],
      ...["-out", path(`${id}.pem`), "-outform", "DER"],
    );
    const certificate = await readFile(path(`${id}.pem`));
    const token = Buffer.from(certificate.toString("base64")).toString(
      "base64",
    );
    accounts.set(`${token}:${id}`, {
      certificate,
      request,
      chain,
      counter: 0,
      hash: FIRST_HASH,
      types: new Set(),
    });
    return { requestID: id, binarySecurityToken: token, secret: id };
  };
  const check = (account, body, route) => {
    const xml = Buffer.from(body.invoice, "base64").toString("utf8");
    let bare = xml.slice(xml.indexOf("<Invoice"));
    for (const part of PARTS) {
      assert.match(bare, part);
      bare = bare.replace(part, "");
    }
    const digest = createHash("sha256").update(bare).digest();
    assert.equal(body.invoiceHash, digest.toString("base64"), "hash");
    const key = new X509Certificate(account.certificate).publicKey;
    const signature = Buffer.from(
      one(xml, /<ds:SignatureValue>(.*?)</u),
      "base64",
    );
    assert.ok(verify("sha256", digest, key, signature), "signature");
    assert.equal(
      one(xml, /<ds:X509Certificate>(.*?)</u),
      account.certificate.toString("base64"),
    );
    const reference = (id) =>
      one(
        xml,
        new RegExp(
          `<cac:AdditionalDocumentReference><cbc:ID>${id}</cbc:ID>(.*?)</cac:AdditionalDocumentReference>`,
          "su",
        ),
      );
    const counter = Number(one(reference("ICV"), /<cbc:UUID>(\d+)</u));
    assert.equal(counter, account.counter + 1, "counter");
    assert.equal(
      one(reference("PIH"), /<cbc:EmbeddedDocumentBinaryObject[^>]*>(.*?)</u),
      account.hash,
      "previous hash",
    );
    account.counter = counter;
    account.hash = body.invoiceHash;
    const qr = Buffer.from(
      one(reference("QR"), /<cbc:EmbeddedDocumentBinaryObject[^>]*>(.*?)</u),
      "base64",
    );
    const tags = [];
    for (let at = 0; at < qr.length; at += 2 + qr[at + 1])
      tags.push(qr.subarray(at + 2, at + 2 + qr[at + 1]));
    assert.equal(tags[5].toString(), body.invoiceHash, "QR tag 6");
    assert.equal(tags[6].toString(), signature.toString("base64"), "QR tag 7");
    assert.ok(
      createPublicKey({ key: tags[7], type: "spki", format: "der" }).equals(
        key,
      ),
      "QR tag 8",
    );
    const type = one(xml, /<cbc:InvoiceTypeCode[^>]*>(\d+)</u);
    assert.equal(one(xml, /<cbc:UUID>([0-9a-f-]{36})</u), body.uuid);
    account.types.add(type);
    service.received.push({
      ...{ path: route, counter, uuid: body.uuid, type, xml },
    });
  };
  const answer = async (request, body) => {
    const [, environment, route] =
      /^\/e-invoicing\/(simulation|core)(\/.*)$/u.exec(request.url) ?? [];
    assert.ok(route, request.url);
    assert.equal(request.headers["accept-version"], "V2");
    if (route === "/compliance")
      return request.headers.otp === service.code
        ? [200, await issue(body.csr, environment)]
        : [400, { errors: [{ code: "Invalid-OTP", message: "Invalid OTP" }] }];
    const account = accounts.get(
      Buffer.from(
        (request.headers.authorization ?? "").replace("Basic ", ""),
        "base64",
      ).toString(),
    );
    if (account?.chain !== environment) return [401, { message: "Unknown" }];
    if (route === "/production/csids") {
      assert.deepEqual([...account.types].sort(), ["381", "383", "388"]);
      return [200, await issue(account.request, environment)];
    }
    const planned = service.next.shift();
    if (planned) {
      if (planned.counted) check(account, body, route);
      return planned.answer;
    }
    if (route === "/invoices/reporting/single") {
      assert.equal(request.headers["clearance-status"], "0");
      check(account, body, route);
      return [200, { reportingStatus: "REPORTED" }];
    }
    if (route === "/invoices/clearance/single")
      assert.equal(request.headers["clearance-status"], "1");
    check(account, body, route);
    return [
      200,
      {
        clearanceStatus: "CLEARED",
        clearedInvoice: body.invoice,
        validationResults: { errorMessages: [], warningMessages: [] },
      },
    ];
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let status, body;
    try {
      [status, body] = await answer(
        request,
        JSON.parse(Buffer.concat(chunks).toString()),
      );
    } catch (error) {
      [status, body] = [
        400,
        {
          clearanceStatus: "NOT_CLEARED",
          validationResults: {
            errorMessages: [{ code: "STAND-IN", message: error.message }],
          },
        },
      ];
    }
    response
      .writeHead(status, { "content-type": "application/json" })
      .end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  service.url = `http://127.0.0.1:${server.address().port}/e-invoicing`;
  return service;
}
