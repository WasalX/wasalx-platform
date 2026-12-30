import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  readdirSync,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { parseEnv } from "node:util";
import { gzipSync } from "node:zlib";
import { readHostedInventory } from "../release/installer-hosted-images.mjs";
import { assertHostedMigrationLedger } from "../release/installer-stages.mjs";
import { isMigrationFilename, readMigrationReviewsSync } from "../release/migration-format.mjs";
import {
  activeServiceNames,
  candidateIdForService,
  oneShotServiceNames,
  devReviewAuthConfiguration,
  verifyDevReviewPublicRedirect,
} from "../release/installer-stack.mjs";

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = /@sha256:[0-9a-f]{64}$/u;
const pendingImage = "example.test/placeholder@sha256:" + "0".repeat(64);
const requiredEnvironment = (name) =>
  "$" + "{" + name + ":?Required DEV setting}";
const cgroup = requiredEnvironment("WASALX_DEV_CGROUP_PARENT");
const published = (variable, target) => [
  {
    host_ip: "127.0.0.1",
    published: requiredEnvironment(variable),
    target,
    protocol: "tcp",
  },
];
const databases = [
  [
    "postgres",
    "wasalx",
    "wasalx",
    "WASALX_DEV_POSTGRES_PORT",
    "WASALX_ADMIN_PASSWORD",
  ],
  [
    "keycloak-postgresql",
    "keycloak",
    "keycloak",
    "WASALX_DEV_KEYCLOAK_POSTGRES_PORT",
    "WASALX_FULL_KEYCLOAK_DB_PASSWORD",
  ],
  [
    "zammad-postgresql",
    "zammad",
    "zammad_production",
    "WASALX_DEV_ZAMMAD_POSTGRES_PORT",
    "WASALX_FULL_ZAMMAD_DB_PASSWORD",
  ],
];
const defaultCapabilities =
  "AUDIT_WRITE CHOWN DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE NET_RAW SETFCAP SETGID SETPCAP SETUID SYS_CHROOT".split(
    " ",
  );
const safeSecurityOption = /^no-new-privileges(?:(?::|=)true)?$/u;

function setComposeEnvironment(service, entries) {
  const environment = (service.environment ??= {});
  if (!Array.isArray(environment)) {
    Object.assign(environment, entries);
    return;
  }

  const pending = new Set(Object.keys(entries));
  for (const [index, entry] of environment.entries()) {
    const [key] = entry.split("=", 1);
    if (Object.hasOwn(entries, key)) {
      environment[index] = `${key}=${entries[key]}`;
      pending.delete(key);
    }
  }
  for (const key of pending) environment.push(`${key}=${entries[key]}`);
}

export function assertSandbox(model) {
  assert.ok(Object.keys(model.services).length, "Compose services are missing");
  assert.ok(
    !model.include && !model.configs && !model.secrets,
    "Compose imports are forbidden",
  );
  for (const resources of [model.volumes, model.networks]) {
    assert.ok(
      Object.values(resources ?? {}).every(
        (item) => !item?.external && !item?.driver_opts,
      ),
      "external Compose resources are forbidden",
    );
  }
  const mountedVolumes = new Set();
  for (const [name, service] of Object.entries(model.services)) {
    // JSON drops named properties attached to arrays.
    for (const [field, value] of Object.entries(service)) {
      if (!Array.isArray(value)) continue;
      assert.ok(
        Reflect.ownKeys(value).every(
          (key) =>
            key === "length" ||
            (typeof key === "string" &&
              /^(0|[1-9]\d*)$/u.test(key) &&
              Number(key) < value.length),
        ),
        name + "." + field + " has a non-index array property",
      );
    }
    assert.match(service.image ?? "", digest, name + " needs a digest");
    assert.ok(
      Number.isSafeInteger(service.mem_limit) && service.mem_limit > 0,
      name + " needs a memory limit",
    );
    assert.equal(
      service.cgroup_parent,
      cgroup,
      name + " has a different cgroup",
    );
    for (const key of [
      "build",
      "profiles",
      "privileged",
      "cap_add",
      "network_mode",
      "pid",
      "ipc",
      "devices",
      "device_cgroup_rules",
      "volumes_from",
      "use_api_socket",
      "develop",
      "extends",
      "userns_mode",
      "uts",
      "cgroup",
      "sysctls",
    ]) {
      assert.ok(
        !Object.hasOwn(service, key),
        name + " has a forbidden property: " + key,
      );
    }
    assert.ok(
      (service.security_opt ?? []).every((option) =>
        safeSecurityOption.test(option),
      ),
      name + " has an unsafe security option",
    );
    for (const port of service.ports ?? [])
      assert.equal(
        port.host_ip,
        "127.0.0.1",
        name + " has a non-loopback port",
      );
    for (const mount of service.volumes ?? []) {
      assert.ok(mount.type === "volume", name + " has an unapproved mount");
      mountedVolumes.add(mount.source);
      if (mount.source === "dev-assets" && name !== "dev-assets") {
        assert.ok(
          mount.read_only &&
            /^[a-f0-9]{64}\/[^/]/u.test(mount.volume?.subpath ?? ""),
          "candidate assets must be read-only and content-addressed",
        );
      }
    }
  }
  for (const name of Object.keys(model.volumes ?? {})) {
    assert.ok(
      mountedVolumes.has(name),
      "unmounted top-level volume is forbidden: " + name,
    );
  }
}

function filesAt(repository, source, files) {
  const name = relative(repository, source);
  const resolved = realpathSync(source);
  const resolvedName = relative(repository, resolved);
  assert.ok(
    name &&
      !isAbsolute(name) &&
      !name.split("/").includes("..") &&
      resolvedName &&
      !isAbsolute(resolvedName) &&
      !resolvedName.split("/").includes(".."),
    "Compose asset must stay within the checked-out tree",
  );
  const mode = lstatSync(source);
  if (mode.isDirectory()) {
    for (const entry of readdirSync(source).sort())
      filesAt(repository, resolve(source, entry), files);
  } else {
    assert.ok(
      mode.isFile() || (mode.isSymbolicLink() && statSync(source).isFile()),
      "Compose asset must be a regular file",
    );
    const fileMode = statSync(source);
    files[name] = [
      fileMode.mode & 0o111 ? 0o755 : 0o644,
      readFileSync(source).toString("base64"),
    ];
  }
  return name;
}

// Create a read-only snapshot for each asset set. An interrupted seed leaves
// the previous candidate's files intact in the same project-owned volume.
const seed = String.raw`
const fs = require("node:fs");
const { dirname, resolve, sep } = require("node:path");
const { gunzipSync } = require("node:zlib");
const [key, ...chunks] = process.argv.slice(1);
const root = "/seed/" + key;
if (!/^[a-f0-9]{64}$/.test(key)) process.exit(1);
if (fs.existsSync(root)) process.exit(0);
const temporary = root + ".tmp";
fs.rmSync(temporary, { recursive: true, force: true });
fs.mkdirSync(temporary, { mode: 0o755 });
const bytes = gunzipSync(Buffer.from(chunks.join(""), "base64"), { maxOutputLength: 4 * 1024 * 1024 });
if (require("node:crypto").createHash("sha256").update(bytes).digest("hex") !== key) process.exit(1);
for (const [name, [mode, value]] of Object.entries(JSON.parse(bytes))) {
  const file = resolve(temporary, name);
  if (!file.startsWith(temporary + sep)) process.exit(1);
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  fs.writeFileSync(file, Buffer.from(value, "base64"), { mode, flag: "wx" });
}
fs.renameSync(temporary, root);
`;

function validAssetKey(key) {
  return (
    typeof key === "string" && key.length === 64 && !/[^a-f0-9]/u.test(key)
  );
}

function assetKey(model) {
  const { entrypoint, command, volumes } = model.services["dev-assets"];
  const key = command?.[1];
  assert.deepEqual(entrypoint, ["node", "-e"]);
  assert.ok(
    Array.isArray(command) && command.length >= 3 && validAssetKey(key),
  );
  assert.equal(volumes?.length, 1);
  const [root] = volumes;
  assert.ok(
    root.type === "volume" &&
      root.source === "dev-assets" &&
      root.target === "/seed" &&
      !root.read_only &&
      root.volume?.nocopy === true &&
      !Object.hasOwn(root.volume, "subpath") &&
      Object.hasOwn(model.volumes, "dev-assets"),
  );
  const mounts = Object.entries(model.services).flatMap(([name, service]) =>
    name === "dev-assets"
      ? []
      : (service.volumes ?? []).filter(
          (mount) => mount.source === "dev-assets",
        ),
  );
  assert.ok(mounts.length);
  for (const mount of mounts) {
    const [prefix, ...path] = mount.volume?.subpath?.split("/") ?? [];
    assert.ok(
      mount.type === "volume" &&
        mount.read_only === true &&
        mount.volume?.nocopy === true &&
        prefix === key &&
        path.length &&
        path.every(
          (part) =>
            part && part !== "." && part !== ".." && !part.includes("\0"),
        ),
    );
  }
  return key;
}

// Use the same isolated volume mount as the seeder. Compose runs this program
// once, without dependencies, after the installer has verified the cutover.
const prune = String.raw`
const fs = require("node:fs");
const validKey = ${validAssetKey.toString()};
try {
  const keys = process.argv.slice(1);
  if (keys.length !== 2 || !keys.every(validKey) ||
      !keys.every((key) => fs.lstatSync(key, { throwIfNoEntry: false })?.isDirectory())) {
    console.error("DEV_ASSET_PRUNE_RETAINED_SET_UNVERIFIED");
    process.exit(1);
  }
  const deadline = performance.now() + 10000;
  const directory = fs.opendirSync(".");
  let removed = 0;
  let deferred = false;
  try {
    for (let entry; (entry = directory.readSync());) {
      if (performance.now() >= deadline) {
        deferred = true;
        break;
      }
      if (validKey(entry.name) && !keys.includes(entry.name) && entry.isDirectory()) {
        if (removed === 64) {
          deferred = true;
          break;
        }
        fs.rmSync(entry.name, { recursive: true, force: true });
        removed++;
      }
    }
  } finally {
    directory.closeSync();
  }
  console.log(JSON.stringify({ removed, deferred }));
} catch {
  console.error("DEV_ASSET_PRUNE_IO_FAILED");
  process.exitCode = 1;
}
`;

function assetJob(image, parent) {
  return {
    image,
    cgroup_parent: parent,
    mem_limit: 128 * 1024 ** 2,
    cpus: 0.5,
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges:true"],
    read_only: true,
    entrypoint: ["node", "-e"],
    volumes: [
      {
        type: "volume",
        source: "dev-assets",
        target: "/seed",
        volume: { nocopy: true },
      },
    ],
  };
}

export function assetPruneModel({ model, currentKey, previousKey }) {
  const volumeName = "wasalx-dev_dev-assets";
  assert.equal(model.name, "wasalx-dev");
  assert.equal(assetKey(model), currentKey);
  assert.ok(validAssetKey(previousKey));
  assert.equal(model.volumes["dev-assets"].name, volumeName);
  const {
    image,
    platform,
    cgroup_parent: parent,
  } = model.services["dev-assets"];
  assert.match(image, digest);
  return {
    volumes: { "dev-assets": { external: true, name: volumeName } },
    services: {
      "dev-assets": {
        ...assetJob(image, parent),
        platform,
        network_mode: "none",
        pull_policy: "never",
        working_dir: "/seed",
        command: [prune, currentKey, previousKey],
      },
    },
  };
}

export const profiles = ["full", "runtime-workers", "dev-tunnel"];

const smtpNetwork = "invitation-smtp";
const smtpTrust = "invitation-smtp-trust";
const smtpTrustDirectory = "/run/invitation-smtp-trust";
const smtpCa = smtpTrustDirectory + "/ca.pem";

function configureDevSmtp(services, repository) {
  // The existing simulation prepares alpha-smtp with the pinned WAHA Node image.
  const { image, platform } = services["waha-gows"];
  const restricted = {
    read_only: true,
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges:true"],
    mem_limit: "128m",
    cpus: 0.5,
  };
  const trustMount = {
    type: "volume",
    source: smtpTrust,
    target: smtpTrustDirectory,
  };
  services[smtpTrust] = {
    ...restricted,
    image: services["keycloak-bootstrap"].image,
    entrypoint: ["node", "-e"],
    command: [
      "const { X509Certificate } = require('node:crypto'); " +
        "const { writeFileSync, renameSync } = require('node:fs'); " +
        "try { const pem = process.env.SMTP_CA_PEM; " +
        "if (!new X509Certificate(pem).ca) throw Error(); " +
        "writeFileSync(process.argv[1] + '.tmp', pem, { mode: 0o644 }); " +
        "renameSync(process.argv[1] + '.tmp', process.argv[1]); " +
        "} catch { console.error('DEV_SMTP_CA_INVALID'); process.exitCode = 1; }",
      smtpCa,
    ],
    environment: {
      SMTP_CA_PEM: requiredEnvironment("WASALX_DEV_SMTP_CA_PEM"),
    },
    networks: { core: null },
    volumes: [trustMount],
  };
  const sinkEntry = "/smtp/dev-install/smtp-sink.mjs";
  services["alpha-smtp"] = {
    ...restricted,
    image,
    platform,
    init: true,
    user: "1000:1000",
    restart: "unless-stopped",
    entrypoint: ["node", sinkEntry],
    command: [],
    environment: {
      SMTP_USERNAME: requiredEnvironment("WASALX_FULL_INVITATION_EMAIL_FROM"),
      SMTP_PASSWORD: requiredEnvironment(
        "WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY",
      ),
      SMTP_RECIPIENTS: requiredEnvironment(
        "WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST",
      ),
      SMTP_CERT_PEM: requiredEnvironment("WASALX_DEV_SMTP_CERT_PEM"),
      SMTP_KEY_PEM: requiredEnvironment("WASALX_DEV_SMTP_KEY_PEM"),
    },
    healthcheck: {
      test: ["CMD", "node", sinkEntry, "--health"],
      interval: "5s",
      timeout: "2s",
      retries: 3,
    },
    tmpfs: ["/tmp:rw,nosuid,nodev,noexec,mode=1777,size=1m"],
    networks: { [smtpNetwork]: null },
    volumes: [
      "scripts/dev-install/smtp-sink.mjs",
      "scripts/contracts/smtp-simulation-server.mjs",
    ].map((file) => ({
      type: "bind",
      source: resolve(repository, file),
      target: "/smtp/" + file.slice("scripts/".length),
      read_only: true,
    })),
  };
  const mailer = services["invitation-mailer"];
  setComposeEnvironment(mailer, {
    INVITATION_EMAIL_PROVIDER_CA_FILE: smtpCa,
    INVITATION_EMAIL_PROVIDER_URL: requiredEnvironment(
      "WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL",
    ),
    INVITATION_EMAIL_FROM: services["alpha-smtp"].environment.SMTP_USERNAME,
    INVITATION_EMAIL_TEMPLATE_ID: requiredEnvironment(
      "WASALX_FULL_INVITATION_EMAIL_TEMPLATE_ID",
    ),
    WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST:
      services["alpha-smtp"].environment.SMTP_RECIPIENTS,
  });
  mailer.networks[smtpNetwork] = null;
  mailer.depends_on["alpha-smtp"] = { condition: "service_healthy" };
  mailer.depends_on[smtpTrust] = {
    condition: "service_completed_successfully",
  };
  mailer.volumes = [
    ...(mailer.volumes ?? []),
    { ...trustMount, read_only: true },
  ];
}

export function render(model, { repository, catalog, smoke }) {
  const products = {};
  const files = {};
  const selected = activeServiceNames(model, profiles);
  const services = Object.fromEntries(
    selected.map((name) => [name, model.services[name]]),
  );
  assert.ok(
    !services["dev-assets"] && !model.volumes?.["dev-assets"],
    "reserved DEV asset name is in use",
  );
  assert.ok(
    !services["alpha-smtp"] &&
      !services[smtpTrust] &&
      !model.volumes?.[smtpTrust] &&
      !model.networks?.[smtpNetwork],
    "reserved DEV SMTP resource name is in use",
  );
  configureDevSmtp(services, repository);
  const mounts = [];
  for (const [name, service] of Object.entries(services)) {
    if (service.build) {
      const image = candidateIdForService(service, catalog);
      assert.ok(image, name + " build missing from product catalog");
      products[name] = image;
      service.image = pendingImage;
      delete service.build;
    }
    delete service.profiles;
    delete service.ports;
    service.cgroup_parent = cgroup;
    const memory = /^(\d+)([kmg]?)$/iu.exec(String(service.mem_limit));
    assert.ok(memory, name + " needs an explicit Compose memory limit");
    service.mem_limit =
      Number(memory[1]) *
      1024 ** " kmg".indexOf(memory[2].toLowerCase() || " ");
    delete service.mem_reservation;
    service.volumes = (service.volumes ?? []).map((mount) => {
      if (mount.type !== "bind") return mount;
      assert.ok(mount.read_only, name + " uses a writable bind");
      const path = filesAt(repository, mount.source, files);
      const volume = {};
      mounts.push([volume, path]);
      service.depends_on = {
        ...service.depends_on,
        "dev-assets": { condition: "service_completed_successfully" },
      };
      return {
        type: "volume",
        source: "dev-assets",
        target: mount.target,
        read_only: true,
        volume,
      };
    });
    if (name === "clamav" && service.cap_add) {
      assert.ok(
        service.cap_add.every((cap) => defaultCapabilities.includes(cap)),
      );
      service.cap_drop = defaultCapabilities.filter(
        (cap) => !service.cap_add.includes(cap),
      );
      delete service.cap_add;
    }
  }
  // Check the public route only after the DEV tunnel has an active connection.
  services["public-webhook-preflight"].depends_on["dev-tunnel"] = {
    condition: "service_healthy",
  };
  // Required only in the DEV model, so other stacks render without a token.
  setComposeEnvironment(services["dev-tunnel"], {
    TUNNEL_TOKEN: requiredEnvironment("WASALX_DEV_TUNNEL_TOKEN"),
  });
  services.portal.ports = published("PORTAL_PORT", 3000);
  services.keycloak.ports = published("IDENTITY_PORT", 8080);
  for (const [service, , , port] of databases)
    services[service].ports = published(port, 5432);
  const bootstrap = services["keycloak-bootstrap"];
  assert.equal(bootstrap.network_mode, "service:keycloak");
  delete bootstrap.network_mode;
  bootstrap.networks = { "identity-runtime": null };
  setComposeEnvironment(bootstrap, {
    KEYCLOAK_BASE_URL: requiredEnvironment("WASALX_DEV_KEYCLOAK_BOOTSTRAP_URL"),
    WASALX_KEYCLOAK_BOOTSTRAP_MODE: "preserve-existing",
  });
  for (const name of ["portal", "control-api"]) {
    services[name].healthcheck.test = [
      "CMD",
      "node",
      "--input-type=module",
      "-e",
      smoke.replaceAll("$", "$$") +
        "\nawait checkSmokeHttp(" +
        JSON.stringify(name) +
        ", (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(3000) }), true);",
    ];
  }
  const bytes = JSON.stringify(files);
  assert.ok(
    Buffer.byteLength(bytes) <= 4 * 1024 * 1024,
    "DEV assets exceed the extraction bound",
  );
  const key = sha256(bytes);
  const chunks = gzipSync(bytes)
    .toString("base64")
    .match(/.{1,24000}/gu);
  assert.ok(
    chunks.join("").length <= 768 * 1024,
    "DEV assets exceed the publication bound",
  );
  for (const [volume, path] of mounts)
    Object.assign(volume, { nocopy: true, subpath: key + "/" + path });
  services["dev-assets"] = {
    ...assetJob(bootstrap.image, cgroup),
    command: [seed, key, ...chunks],
    networks: { core: null },
  };
  const mountedVolumes = new Set(
    Object.values(services).flatMap((service) =>
      (service.volumes ?? [])
        .filter((mount) => mount.type === "volume")
        .map((mount) => mount.source),
    ),
  );
  const result = {
    volumes: Object.fromEntries(
      Object.entries({
        ...model.volumes,
        "dev-assets": {},
        [smtpTrust]: {},
      }).filter(([name]) => mountedVolumes.has(name)),
    ),
    networks: { ...model.networks, [smtpNetwork]: { internal: true } },
    services,
  };
  for (const resources of [result.volumes, result.networks]) {
    for (const resource of Object.values(resources ?? {})) delete resource.name;
  }
  const oneShots = oneShotServiceNames(result, Object.keys(services));
  assert.ok(
    ["migrate", "keycloak-bootstrap", "dev-assets"].every((name) =>
      oneShots.includes(name),
    ),
  );
  // Check PID 1 while the job runs. Compose still uses the job's exit code.
  for (const name of oneShots)
    services[name].healthcheck ??= {
      test: [
        "CMD-SHELL",
        'IFS= read -r stat </proc/1/stat && case "$${stat##*) }" in [!ZXx]" "*) exit 0;; *) exit 1;; esac',
      ],
    };
  assertSandbox(result);
  return { model: result, products };
}

function migrations() {
  const folder = "services/control-api/migrations";
  const rows = readdirSync(folder)
    .filter(isMigrationFilename)
    .sort()
    .map((name) => ({
      name,
      checksum_sha256: sha256(readFileSync(resolve(folder, name))),
    }));
  assert.ok(rows.length, "candidate has no migrations");
  return rows;
}

export function renderPublication(manifestPath) {
  const repository = process.cwd();
  const command = [
    "compose",
    "-f",
    "compose.yaml",
    "-f",
    "compose.full.yaml",
    ...profiles.flatMap((profile) => ["--profile", profile]),
    "config",
    "--no-interpolate",
    "--no-env-resolution",
    "--format",
    "json",
  ];
  const model = JSON.parse(
    execFileSync("docker", command, {
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    }),
  );
  const catalog = json("release/installer-images.json");
  const result = render(model, {
    repository,
    catalog,
    smoke: readFileSync("scripts/release/docker-smoke-http.mjs", "utf8"),
  });
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes);
  for (const [service, id] of Object.entries(result.products)) {
    if (manifest.images[id])
      result.model.services[service].image = manifest.images[id].pullReference;
  }
  assertSandbox(result.model);
  const rows = migrations();
  return {
    ...result,
    commit: manifest.commit,
    tree: manifest.tree,
    manifestDigest: "sha256:" + sha256(manifestBytes),
    migrationDigest: sha256(
      JSON.stringify(
        rows.map(({ name, checksum_sha256 }) => [name, checksum_sha256]),
      ),
    ),
  };
}

async function plan({ offer, work }) {
  const catalog = json("release/installer-images.json");
  const inventory = await readHostedInventory({
    candidateSha: offer.commit,
    candidateTree: offer.tree,
    catalog,
    target: "dev",
    hostedImages: resolve(work, "images-manifest.json"),
    hostedImagesSha256: offer.manifestDigest.slice(7),
  });
  assert.deepEqual(
    offer.images,
    Object.values(inventory.images)
      .map((row) => row.pullReference)
      .sort(),
  );
  const publication = json(resolve(work, "dev-compose.json"));
  assert.equal(publication.commit, offer.commit);
  assert.equal(publication.tree, offer.tree);
  assert.equal(publication.manifestDigest, offer.publishedManifestDigest);
  const { model, products } = publication;
  assert.equal(products.portal, "portal");
  assert.equal(products.migrate, "control-api");
  assert.equal(products["control-api"], products.migrate);
  for (const [service, id] of Object.entries(products))
    assert.equal(
      model.services[service].image,
      inventory.images[id].pullReference,
    );
  assert.ok(
    Object.values(model.services).every(
      (service) => service.image !== pendingImage,
    ),
  );
  const rows = migrations();
  assert.equal(
    publication.migrationDigest,
    sha256(
      JSON.stringify(
        rows.map(({ name, checksum_sha256 }) => [name, checksum_sha256]),
      ),
    ),
  );
  setComposeEnvironment(model.services.migrate, {
    WASALX_DEV_MIGRATION_ATTEMPT: offer.id,
    WASALX_DEV_MIGRATION_DIGEST: publication.migrationDigest,
  });
  assertSandbox(model);
  return model;
}

function authConfiguration(environment) {
  process.env.WASALX_DEV_REVIEW_ORIGIN_SUFFIX =
    environment.WASALX_DEV_REVIEW_ORIGIN_SUFFIX ?? "";
  const value = devReviewAuthConfiguration({
    portalOrigin: environment.WASALX_DEV_REVIEW_PORTAL_PUBLIC_ORIGIN,
    identityOrigin: environment.WASALX_DEV_REVIEW_IDENTITY_ORIGIN,
  });
  for (const [name, expected] of Object.entries(value.portal))
    assert.equal(environment["WASALX_DEV_REVIEW_" + name], expected);
  return value;
}

export async function verifySignIn(environment, request = fetch) {
  const value = authConfiguration(environment);
  const response = await request(
    new URL(
      "/realms/wasalx/.well-known/openid-configuration",
      value.identityOrigin,
    ),
    {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    },
  );
  assert.ok(response.ok, "DEV identity discovery failed");
  assert.equal(
    (await response.json()).issuer,
    value.portal.OIDC_ISSUER,
    "DEV identity issuer does not match",
  );
  return verifyDevReviewPublicRedirect(value, { fetch: request });
}

function hostEnvironment(environment) {
  authConfiguration(environment);
  const bootstrap = new URL(environment.WASALX_DEV_KEYCLOAK_BOOTSTRAP_URL);
  assert.ok(
    bootstrap.href === bootstrap.origin + "/" &&
      bootstrap.protocol === "http:" &&
      bootstrap.hostname === "keycloak" &&
      bootstrap.port === "8080",
    "bootstrap must target the project identity service",
  );
  assert.match(
    environment.WASALX_DEV_CGROUP_PARENT ?? "",
    /^[a-z0-9-]+\.slice$/u,
  );
  const ports = [
    environment.PORTAL_PORT,
    environment.IDENTITY_PORT,
    ...databases.map(([, , , port]) => environment[port]),
  ];
  assert.ok(
    ports.every(
      (port) =>
        /^\d{1,5}$/u.test(port ?? "") &&
        Number(port) > 1023 &&
        Number(port) < 65536,
    ),
  );
  assert.equal(
    new Set(ports.map(Number)).size,
    ports.length,
    "duplicate loopback ports",
  );
  return databases.map(([service, user, database, port, password]) => {
    assert.ok(
      environment[password] && !/[\r\n]/u.test(environment[password]),
      "database credential missing",
    );
    return {
      service,
      user,
      database,
      port: environment[port],
      password: environment[password],
    };
  });
}

export function verifyStack({ model, output }) {
  const services = activeServiceNames(model);
  const oneShots = new Set(oneShotServiceNames(model, services));
  const lines = output.trimEnd().split(/\r?\n/u);
  const header = lines.findIndex((line) =>
    /\bIMAGE\s+COMMAND\s+SERVICE\s+CREATED\s+STATUS\b/u.test(line),
  );
  assert.ok(header >= 0, "Compose ps inventory header is missing");
  const positions = Object.fromEntries(
    ["IMAGE", "COMMAND", "SERVICE", "CREATED", "STATUS", "PORTS"].map(
      (name) => [name, lines[header].indexOf(name)],
    ),
  );
  const running = new Set();
  for (const line of lines.slice(header + 1)) {
    if (!line.trim()) continue;
    const service = line.slice(positions.SERVICE, positions.CREATED).trim();
    const image = line.slice(positions.IMAGE, positions.COMMAND).trim();
    const status = line
      .slice(
        positions.STATUS,
        positions.PORTS < 0 ? undefined : positions.PORTS,
      )
      .trim();
    assert.ok(model.services[service], "unexpected service in Compose project");
    assert.equal(
      image,
      model.services[service].image,
      "running service image differs from the admitted digest",
    );
    if (oneShots.has(service)) {
      assert.match(
        status,
        /^Exited \(0\)/u,
        "Compose one-shot did not succeed",
      );
    } else {
      assert.ok(!running.has(service), "duplicate running service");
      assert.match(status, /^Up(?:\s|$)/u, "Compose service is not running");
      assert.doesNotMatch(status, /\((?:unhealthy|health: starting)\)/u);
      running.add(service);
    }
  }
  assert.deepEqual(
    [...running].sort(),
    services.filter((service) => !oneShots.has(service)),
    "Compose running service inventory differs from the admitted model",
  );
  return true;
}

const action = process.argv[2];
if (action) {
  try {
    if (action === "publish")
      console.log(JSON.stringify(renderPublication(process.argv[3])));
    else {
      const args = JSON.parse(readFileSync(0, "utf8"));
      let result;
      if (action === "plan") result = await plan(args);
      else if (action === "asset-keys")
        result = [assetKey(args.current), assetKey(args.previous)];
      else if (action === "asset-prune-model") result = assetPruneModel(args);
      else if (action === "verify-stack") result = verifyStack(args);
      else if (action === "admit-hosted") {
        try {
          result = assertHostedMigrationLedger(
            migrations(),
            args.ledger,
            readMigrationReviewsSync(process.cwd()),
          );
          result = { pending: result };
        } catch (error) {
          if (error?.code !== "ERR_ASSERTION") throw error;
          result = { refused: true };
        }
      } else if (action === "host-env")
        result = hostEnvironment(parseEnv(readFileSync(args.envFile, "utf8")));
      else if (action === "verify-sign-in")
        result = await verifySignIn(
          parseEnv(readFileSync(args.envFile, "utf8")),
        );
      else throw new Error("unknown DEV action");
      console.log(JSON.stringify(result));
    }
  } catch {
    console.error("DEV_CONTAINER_STACK_FAILED " + action);
    process.exitCode = 1;
  }
}
