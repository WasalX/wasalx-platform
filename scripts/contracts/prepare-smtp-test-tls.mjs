import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function prepareSmtpTestTls(
  directory,
  hostname,
  { openssl = "openssl", subjectAltName = "DNS:" + hostname } = {},
) {
  const config = join(directory, "openssl.cnf");
  await writeFile(config, "[req]\ndistinguished_name=dn\n[dn]\n");
  const ssl = (...args) =>
    run(openssl, args, {
      cwd: directory,
      env: { ...process.env, OPENSSL_CONF: config },
      timeout: 15_000,
    });
  await ssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=WasalX SMTP Test CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
    "-addext",
    "subjectKeyIdentifier=hash",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-days",
    "1",
  );
  await ssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=" + hostname,
    "-keyout",
    "server.key",
    "-out",
    "server.csr",
  );
  await writeFile(
    join(directory, "ext.cnf"),
    "subjectAltName=" +
      subjectAltName +
      "\n" +
      "extendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" +
      "keyUsage=critical,digitalSignature,keyEncipherment\n" +
      "authorityKeyIdentifier=keyid,issuer\nsubjectKeyIdentifier=hash\n",
  );
  await ssl(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "server.crt",
    "-days",
    "1",
    "-extfile",
    "ext.cnf",
  );
}
