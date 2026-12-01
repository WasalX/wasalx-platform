import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parseEnv } from "node:util";
import { readHostedInventory } from "../release/installer-hosted-images.mjs";
import { assertHostedMigrationLedger } from "../release/installer-stages.mjs";
import {
  activeServiceNames,
  candidateIdForService,
  oneShotServiceNames,
} from "../release/installer-stack.mjs";

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = /@sha256:[0-9a-f]{64}$/u;
const outside = (parent, path) => {
  const child = relative(parent, path);
  return (
    !child || child === ".." || child.startsWith("../") || isAbsolute(child)
  );
};
const requiredEnvironment = (name) =>
  "$" + "{" + name + ":?Required DEV setting}";
const published = (variable, target) => [
  {
    host_ip: "127.0.0.1",
    published: requiredEnvironment(variable),
    target,
    protocol: "tcp",
  },
];

// ClamAV's entrypoint uses a subset of Docker's default Linux capabilities.
const defaultCapabilities =
  "AUDIT_WRITE CHOWN DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE NET_RAW SETFCAP SETGID SETPCAP SETUID SYS_CHROOT".split(
    " ",
  );

function sourceFingerprint(paths) {
  return sha256(
    execFileSync("git", ["ls-tree", "HEAD", "--", ...paths], {
      timeout: 15_000,
    }),
  );
}

export function assertSandbox(model, projectRoot, cgroup, checkBinds = false) {
  assert.ok(Object.keys(model.services).length, "Compose services are missing");
  assert.ok(
    !model.include && !model.configs && !model.secrets,
    "Compose imports are outside the sandbox",
  );
  for (const resources of [model.volumes, model.networks]) {
    assert.ok(
      Object.values(resources ?? {}).every(
        (item) => !item?.external && !item?.driver_opts,
      ),
      "external Compose resources are forbidden",
    );
  }
  for (const [name, service] of Object.entries(model.services)) {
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
    ]) {
      assert.ok(!service[key], name + " has a forbidden property: " + key);
    }
    for (const port of service.ports ?? [])
      assert.equal(
        port.host_ip,
        "127.0.0.1",
        name + " has a non-loopback port",
      );
    for (const mount of service.volumes ?? []) {
      assert.ok(
        mount.type === "volume" ||
          (mount.type === "bind" &&
            mount.read_only === true &&
            isAbsolute(mount.source) &&
            !outside(projectRoot, mount.source)),
        name + " has an unapproved mount",
      );
      if (checkBinds && mount.type === "bind") {
        assert.equal(
          realpathSync(mount.source),
          mount.source,
          "bind crosses a symlink",
        );
        for (let path = mount.source; ; path = dirname(path)) {
          const status = statSync(path);
          assert.ok(
            status.uid === 0 && !(status.mode & 0o022),
            "bind path must be root-controlled",
          );
          if (path === projectRoot) break;
        }
      }
    }
  }
}

export function render(
  model,
  { repository, projectRoot, assets, cgroup, limits, catalog, smoke },
) {
  assert.ok(
    !outside(projectRoot, assets),
    "bind assets must be inside the project",
  );
  const products = {};
  const paths = new Set(["compose.yaml", "compose.full.yaml"]);
  const selected = activeServiceNames(model, ["full", "runtime-workers"]);
  const services = Object.fromEntries(
    selected.map((name) => [name, model.services[name]]),
  );
  for (const [name, service] of Object.entries(services)) {
    if (service.build) {
      const image = candidateIdForService(service, catalog);
      assert.ok(image, name + " build missing from product catalog");
      products[name] = image;
      service.image = "example.test/placeholder@sha256:" + "0".repeat(64);
      delete service.build;
    }
    delete service.profiles;
    delete service.ports;
    service.cgroup_parent = cgroup;
    service.mem_limit = limits[name];
    delete service.mem_reservation;
    for (const mount of service.volumes ?? []) {
      if (mount.type !== "bind") continue;
      assert.ok(
        mount.read_only && !outside(repository, mount.source),
        name + " bind is outside the kit",
      );
      paths.add(relative(repository, mount.source));
      mount.source = resolve(assets, relative(repository, mount.source));
      mount.bind = { ...mount.bind, create_host_path: false };
    }
    if (name === "clamav" && service.cap_add) {
      assert.ok(
        service.cap_add.every((cap) => defaultCapabilities.includes(cap)),
        "ClamAV needs a nondefault capability",
      );
      service.cap_drop = defaultCapabilities.filter(
        (cap) => !service.cap_add.includes(cap),
      );
      delete service.cap_add;
    }
  }
  services.portal.ports = published("PORTAL_PORT", 3000);
  services.keycloak.ports = published("IDENTITY_PORT", 8080);
  services.postgres.ports = published("WASALX_DEV_POSTGRES_PORT", 5432);
  const bootstrap = services["keycloak-bootstrap"];
  assert.equal(bootstrap.network_mode, "service:keycloak");
  delete bootstrap.network_mode;
  bootstrap.networks = { "identity-runtime": null };
  Object.assign(bootstrap.environment, {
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
  const result = {
    ...(model.volumes && { volumes: model.volumes }),
    ...(model.networks && { networks: model.networks }),
    services,
  };
  for (const resources of [result.volumes, result.networks]) {
    for (const resource of Object.values(resources ?? {})) delete resource.name;
  }
  const oneShots = oneShotServiceNames(result, selected);
  assert.ok(
    ["migrate", "keycloak-bootstrap"].every((service) =>
      oneShots.includes(service),
    ),
    "Compose must wait for the migration and bootstrap services to exit",
  );
  assertSandbox(result, projectRoot, cgroup);
  const sourcePaths = [...paths].sort();
  return {
    model: result,
    products,
    sourcePaths,
    sourceHash: sourceFingerprint(sourcePaths),
  };
}

function migrations() {
  const folder = "services/control-api/migrations";
  const rows = readdirSync(folder)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name))
    .sort()
    .map((name) => ({
      name,
      checksum_sha256: sha256(readFileSync(resolve(folder, name))),
    }));
  assert.ok(rows.length, "candidate has no migrations");
  return rows;
}

async function plan({ offer, work, recipe, projectRoot, cgroup }) {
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
    "declared candidate images differ from the verified manifest",
  );
  const { model, products, sourcePaths, sourceHash } = json(recipe);
  assert.equal(products.portal, "portal");
  assert.equal(products.migrate, "control-api");
  assert.equal(products["control-api"], products.migrate);
  assert.equal(
    sourceFingerprint(sourcePaths),
    sourceHash,
    "receiving Compose recipe needs a reviewed refresh",
  );
  for (const [service, id] of Object.entries(products))
    model.services[service].image = inventory.images[id].pullReference;
  const rows = migrations();
  Object.assign(model.services.migrate.environment, {
    WASALX_DEV_MIGRATION_ATTEMPT: offer.id,
    WASALX_DEV_MIGRATION_DIGEST: sha256(
      JSON.stringify(
        rows.map(({ name, checksum_sha256 }) => [name, checksum_sha256]),
      ),
    ),
  });
  assertSandbox(model, projectRoot, cgroup, true);
  assert.ok(
    Object.values(model.services).every(
      (service) => !service.image.startsWith("example.test/placeholder@"),
    ),
    "unresolved product image",
  );
  return model;
}

function verifyStack({ model, output }) {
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
if (
  ["render", "plan", "admit-hosted", "host-env", "verify-stack"].includes(
    action,
  )
) {
  try {
    const args = JSON.parse(readFileSync(0, "utf8"));
    let result;
    if (action === "render") {
      result = render(json(args.input), {
        ...args,
        catalog: json("release/installer-images.json"),
        smoke: readFileSync("scripts/release/docker-smoke-http.mjs", "utf8"),
        limits: json(args.limits),
      });
    } else if (action === "plan") result = await plan(args);
    else if (action === "verify-stack") result = verifyStack(args);
    else if (action === "admit-hosted") {
      result = assertHostedMigrationLedger(
        migrations(),
        args.ledger,
        json("scripts/release/migration-reviewed.json"),
      );
    } else {
      const environment = parseEnv(readFileSync(args.envFile, "utf8"));
      const {
        WASALX_ADMIN_PASSWORD: password,
        WASALX_DEV_POSTGRES_PORT: port,
      } = environment;
      const bootstrap = new URL(environment.WASALX_DEV_KEYCLOAK_BOOTSTRAP_URL);
      assert.equal(bootstrap.href, bootstrap.origin + "/");
      assert.ok(
        bootstrap.protocol === "http:" &&
          bootstrap.hostname === "keycloak" &&
          bootstrap.port === "8080",
        "Keycloak bootstrap must target the project identity service",
      );
      const ports = [environment.PORTAL_PORT, environment.IDENTITY_PORT, port];
      assert.ok(
        ports.every(
          (value) =>
            /^\d{1,5}$/u.test(value ?? "") &&
            Number(value) > 1023 &&
            Number(value) < 65536,
        ),
      );
      assert.equal(
        new Set(ports.map(Number)).size,
        3,
        "duplicate loopback ports",
      );
      assert.ok(
        password && !/[\r\n]/u.test(password),
        "database credential missing",
      );
      result = { port, password };
    }
    console.log(JSON.stringify(result));
  } catch {
    console.error("DEV_CONTAINER_STACK_FAILED " + action);
    process.exitCode = 1;
  }
}
