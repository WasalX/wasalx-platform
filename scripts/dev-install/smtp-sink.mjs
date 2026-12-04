import { mkdtempSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSmtpBoundary } from "../contracts/smtp-simulation-server.mjs";

export function createDevSmtpSink(environment, tempRoot) {
  const temporary = mkdtempSync(join(tempRoot, "invitation-smtp-"));
  const privateFile = (name, value) => {
    const path = join(temporary, name);
    writeFileSync(path, value, { mode: 0o600, flag: "wx" });
    return path;
  };
  const {
    SMTP_USERNAME,
    SMTP_PASSWORD,
    SMTP_RECIPIENTS,
    SMTP_CERT_PEM,
    SMTP_KEY_PEM,
  } = environment;
  return createSmtpBoundary({
    journal: null,
    starttls: true,
    tls: {
      certFile: privateFile("server.crt", SMTP_CERT_PEM),
      keyFile: privateFile("server.key", SMTP_KEY_PEM),
    },
    authFile: privateFile(
      "auth.json",
      JSON.stringify({
        username: SMTP_USERNAME.trim().toLowerCase(),
        password: SMTP_PASSWORD,
      }),
    ),
    allowedRecipients: JSON.parse(SMTP_RECIPIENTS).map((recipient) =>
      recipient.trim().toLowerCase(),
    ),
  });
}

const port = 587;
function checkGreeting() {
  const socket = connect(port, "127.0.0.1");
  let greeting = "";
  let finished = false;
  const finish = (ok) => {
    if (finished) return;
    finished = true;
    process.exitCode = ok ? 0 : 1;
    socket.destroy();
  };
  socket.setTimeout(1500, () => finish(false));
  socket.on("error", () => finish(false));
  socket.on("end", () => finish(false));
  socket.on("data", (chunk) => {
    greeting += chunk.toString("ascii");
    if (greeting.length > 1024) finish(false);
    else if (greeting.includes("\r\n"))
      finish(/^220 [^\r\n]*\r\n/u.test(greeting));
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === "--health") {
    checkGreeting();
  } else {
    try {
      const server = createDevSmtpSink(process.env, "/tmp");
      server.on("error", () => {
        console.error("DEV_SMTP_LISTEN_FAILED");
        process.exitCode = 1;
      });
      server.listen(port, "0.0.0.0");
    } catch {
      console.error("DEV_SMTP_CONFIGURATION_INVALID");
      process.exitCode = 1;
    }
  }
}
