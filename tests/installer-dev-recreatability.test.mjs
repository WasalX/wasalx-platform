import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseEnv } from "node:util";
import { composePreimage, composeProfiles, resolveComposeServiceReferences, sha256 } from "../scripts/release/installer-artifacts.mjs";
import { activeServiceNames, assertSmokePorts, oneShotServiceNames, projectStack } from "../scripts/release/installer-stack.mjs";
import { checkSmokeHttp } from "../scripts/release/docker-smoke-http.mjs";
import { formatComposeFailure, waitForComposeBinary } from "./support/compose-readiness.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const fixture = name => new URL(`./fixtures/dev-live-compose/${name}`, import.meta.url);
const expectedRefusals = ["keycloak-bootstrap.compose.config-hash", "keycloak-bootstrap.network_mode"];
const referenceFields = ["network_mode", "ipc", "pid", "volumes_from"];
const dockerEnvironment = {
  COMPOSE_PROFILES: "",
  PORTAL_FIXTURE_ROLE: "",
  DOCKER_CONTEXT: "",
  DOCKER_HOST: "tcp://127.0.0.1:0",
  DOCKER_TLS: "",
  DOCKER_TLS_VERIFY: "",
};

function composeInvocation(...options) {
  const binary = process.env.WASALX_DEV_COMPOSE_BINARY;
  return binary ? [binary, ...options] : ["docker", ...options, "compose"];
}

function runnerPressure() {
  return Promise.all(
    ["cpu", "io"].map(async (resource) => {
      const pressure = await readFile(`/proc/pressure/${resource}`, "utf8").catch(
        () => "",
      );
      const total = /^some .* total=(\d+)$/mu.exec(pressure)?.[1];
      return total === undefined ? null : Number(total);
    }),
  );
}

async function renderCompose(t, project, overlay, profiles = [], environment, resolveEnvFiles = false) {
  const composeBinary = process.env.WASALX_DEV_COMPOSE_BINARY;
  const observeRunner = process.platform === "linux" && composeBinary !== undefined;
  const invocation = composeInvocation("--debug");
  const options = {
    cwd: repository,
    // Compose probes the Engine at startup even though this local render needs no daemon.
    env: {
      ...(environment
        ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...environment }
        : process.env),
      // The Go runtime can emit progress before Compose initializes debug logging.
      ...(observeRunner && {
        GODEBUG: [process.env.GODEBUG, "inittrace=1,schedtrace=1000,scheddetail=0"]
          .filter(Boolean)
          .join(","),
      }),
      ...dockerEnvironment,
    },
    encoding: "utf8",
    windowsHide: true,
  };
  waitForComposeBinary(invocation, options);
  const pressureBefore = observeRunner ? await runnerPressure() : null;
  const renderWallTime = new Date().toISOString();
  const renderStart = process.hrtime.bigint();
  const [binary, ...prefix] = invocation;
  const render = spawnSync(
    binary,
    [
      ...prefix,
      "--env-file",
      ".env.example",
      "--file",
      "compose.yaml",
      "--file",
      overlay,
      ...profiles.flatMap((profile) => ["--profile", profile]),
      "--project-name",
      project,
      "config",
      ...(environment ? [] : ["--no-interpolate"]),
      ...(resolveEnvFiles ? [] : ["--no-env-resolution"]),
      "--format",
      "json",
    ],
    { ...options, timeout: 10_000 },
  );
  const elapsed = (Number(process.hrtime.bigint() - renderStart) / 1e6).toFixed(
    1,
  );
  if (render.error || render.status !== 0) {
    t.diagnostic(
      `Docker spawn at ${renderWallTime} (${renderStart} monotonic ns), returned after ${elapsed} ms`,
    );
    t.diagnostic(
      `Compose pid=${render.pid ?? "unavailable"} status=${render.status} signal=${render.signal} stdout_bytes=${Buffer.byteLength(render.stdout ?? "")} stderr_bytes=${Buffer.byteLength(render.stderr ?? "")}`,
    );
    if (pressureBefore) {
      const pressureAfter = await runnerPressure();
      const stallUs = pressureAfter.map((total, index) => {
        const before = pressureBefore[index];
        return before === null || total === null ? "unavailable" : total - before;
      });
      t.diagnostic(`Runner CPU/I/O stall during render (us): ${stallUs.join("/")}`);
    }
    if (render.stderr) t.diagnostic(render.stderr);
    if (render.error) throw render.error;
    assert.equal(
      render.status,
      0,
      `Docker Compose config failed for ${overlay} (${render.signal ?? render.status})`,
    );
  }
  t.diagnostic(`Candidate Compose render with ${overlay} took ${elapsed} ms`);
  return JSON.parse(render.stdout);
}

function nativeCompose(command, args, environment) {
  assert.equal(command, "docker");
  assert.equal(args[0], "compose");
  const [binary, ...prefix] = composeInvocation();
  const options = {
    cwd: repository, env: { ...environment, ...dockerEnvironment }, encoding: "utf8", windowsHide: true,
  };
  waitForComposeBinary([binary, ...prefix], options);
  const started = performance.now();
  const result = spawnSync(binary, [...prefix, ...args.slice(1)], { ...options, timeout: 10_000 });
  if (result.status !== 0) {
    throw new Error(`Docker Compose failed ${formatComposeFailure(result, Math.round(performance.now() - started))}`);
  }
  return result.stdout.trim();
}

async function nativeServiceHashes(context, arguments_, hashFile, rendered, rows) {
  const model = structuredClone(rendered);
  for (const [name, config] of Object.entries(rendered.services)) {
    const { service } = resolveComposeServiceReferences(config, rows, context.project);
    model.services[name] = service;
    // As in the single-service preimage, Compose loads bare volume IDs as dependencies.
    for (const reference of service.volumes_from ?? []) model.services[reference] ??= { image: "scratch" };
  }
  await writeFile(hashFile, JSON.stringify(model));
  const output = context.command("docker", [...arguments_, "--file", hashFile,
    "config", "--no-normalize", "--no-consistency", "--hash", "*"], context.environment);
  const hashes = new Map();
  for (const line of output.split("\n")) {
    const [name, hash, extra] = line.trim().split(/\s+/u);
    assert.ok(!hashes.has(name) && !extra && /^[0-9a-f]{64}$/u.test(hash), "invalid Compose service hash");
    hashes.set(name, hash);
  }
  return hashes;
}

test("DEV preimage detects native Compose hash drift for every active service", async t => {
  const composeFile = "compose-config.scrubbed.yaml";
  const factsFile = "container-facts.scrubbed.json";
  const [composeBytes, factsBytes, checksums] = await Promise.all([
    readFile(fixture(composeFile)), readFile(fixture(factsFile)), readFile(fixture("SHA256SUMS"), "utf8"),
  ]);
  assert.equal(checksums.trim(), `${sha256(composeBytes)}  ${composeFile}\n${sha256(factsBytes)}  ${factsFile}`);
  const live = JSON.parse(composeBytes);
  const { project, compose_version: version, containers, preflight } = JSON.parse(factsBytes);
  const candidate = await renderCompose(t, project, "compose.full.yaml", composeProfiles);

  const recordedRows = Object.values(containers).map(({ inspect }) => inspect);
  for (const [name, { inspect }] of Object.entries(containers)) {
    const labels = inspect.Config.Labels;
    assert.equal(labels["com.docker.compose.service"], name);
    assert.equal(labels["com.docker.compose.project"], project);
    assert.equal(labels["com.docker.compose.version"], version);
    assert.ok(candidate.services[name], `${name} is missing from the Compose model`);
    const expected = resolveComposeServiceReferences(live.services[name], recordedRows, project).service;
    const actual = resolveComposeServiceReferences(candidate.services[name], recordedRows, project).service;
    for (const field of referenceFields) assert.deepEqual(actual[field], expected[field], `${name}.${field}`);
  }
  const { target_service: target } = preflight;
  assert.equal(containers[target].inspect.Config.Labels["com.docker.compose.config-hash"], preflight.label_hash);
  assert.notEqual(preflight.label_hash, preflight.rerendered_hash);
  assert.deepEqual(preflight.refusal_fields, expectedRefusals);
  assert.deepEqual(resolveComposeServiceReferences(live.services[target], recordedRows, project).references,
    preflight.service_references);

  // Scrubbing altered hash inputs and even some Compose keys. Use the recorded
  // census and namespace reference as evidence, and derive the test's hash inputs
  // from the current Compose chain with synthetic values for required variables.
  const example = parseEnv(await readFile(join(repository, ".env.example"), "utf8"));
  const environment = Object.fromEntries(
    [...JSON.stringify(candidate).matchAll(/\$\{([A-Z0-9_]+):?\?/gu)]
      .map(([, name]) => [name, example[name] || `synthetic-${name.toLowerCase()}`]),
  );
  const rendered = await renderCompose(t, project, "compose.full.yaml", composeProfiles, environment, true);
  const deployed = await mkdtemp(join(tmpdir(), "wasalx-dev-compose-fixture-"));
  t.after(() => rm(deployed, { recursive: true, force: true }));
  if (process.platform !== "win32") t.mock.method(process, "getuid", () => 0);

  const deployedFile = join(deployed, "compose.json");
  const hashFile = join(deployed, "hash-input.json");
  const arguments_ = ["compose", "--project-directory", deployed,
    ...composeProfiles.flatMap(profile => ["--profile", profile]), "--project-name", project];
  const context = { repository, project, environment: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    command: nativeCompose };
  const nativeVersion = nativeCompose("docker", ["compose", "version", "--short"], context.environment);
  const names = activeServiceNames(rendered, composeProfiles);
  const rows = names.map(name => ({
    Id: containers[name]?.inspect.Id ?? sha256(name),
    Config: { Labels: {
      "com.docker.compose.service": name,
      "com.docker.compose.project": project,
      "com.docker.compose.project.working_dir": deployed,
      "com.docker.compose.project.config_files": deployedFile,
      "com.docker.compose.version": nativeVersion.replace(/^v/u, "").split("+")[0],
    } },
  }));
  const hash = model => nativeServiceHashes(context, arguments_, hashFile, model, rows);
  const baseline = await hash(rendered);
  for (const [index, name] of names.entries()) {
    assert.ok(baseline.has(name), `${name} is missing a native Compose hash`);
    rows[index].Config.Labels["com.docker.compose.config-hash"] = baseline.get(name);
  }

  // Re-render a separate on-disk copy through the same path used by preflight.
  const readDeployed = () => JSON.parse(context.command("docker",
    [...arguments_, "--file", deployedFile, "config", "--format", "json"], context.environment));
  await writeFile(deployedFile, JSON.stringify(rendered));
  assert.deepEqual(await hash(readDeployed()), baseline);

  const rowFor = name => {
    const row = rows.find(row => row.Config.Labels["com.docker.compose.service"] === name);
    assert.ok(row, `${name} is missing from the active Compose model`);
    return row;
  };
  const capture = name => composePreimage(rowFor(name), context, { Config: {} }, nativeVersion, rows);
  await capture(target);
  await capture("postgres");

  // Reproduce the recorded stale namespace ID and change a hash input in all
  // other services while retaining the labels computed for the baseline.
  const peerName = preflight.service_references.network_mode.service;
  rowFor(peerName).Id = sha256(`recreated-${peerName}`);
  for (const name of names.filter(name => name !== target)) {
    const service = rendered.services[name];
    service.environment = { ...service.environment, DEV_PREIMAGE_DRIFT: "synthetic-drift" };
  }
  await writeFile(deployedFile, JSON.stringify(rendered));
  const drifted = await hash(readDeployed());
  assert.deepEqual([...drifted.keys()].sort(), [...baseline.keys()].sort());
  for (const name of names) {
    assert.notEqual(drifted.get(name), baseline.get(name), `${name} must report config-hash drift`);
  }
  await assert.rejects(() => capture(target), { rollbackFields: expectedRefusals });
  await assert.rejects(() => capture("postgres"), { rollbackFields: ["postgres.compose.config-hash"] });
});

test("Smoke Compose overlay preserves disposable database settings and private ports", async t => {
  const compose = await renderCompose(t, "wasalx-smoke-fixture", "compose.smoke.yaml", [], {});
  const { services } = compose;
  assert.deepEqual(services.postgres.command, [
    "postgres", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off",
  ], "Smoke PostgreSQL must start with the settings checked by docker:smoke");
  assert.deepEqual(services.postgres.healthcheck.test,
    ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U wasalx -d wasalx"]);
  assertSmokePorts(compose);
  const sidecarKey = services["secret-sidecar"].environment.DEV_SECRET_STORE_ENCRYPTION_KEY;
  const decodedKey = Buffer.from(sidecarKey, "base64");
  assert.equal(decodedKey.length, 32, "Smoke sidecar needs a 32-byte encryption key");
  assert.equal(decodedKey.toString("base64"), sidecarKey, "Smoke sidecar needs canonical base64");
  assert.ok(services["control-api"].environment.INVITATION_TOKEN_ENCRYPTION_PUBLIC_KEY);

  const catalog = JSON.parse(await readFile(new URL("../release/installer-images.json", import.meta.url), "utf8"));
  const active = activeServiceNames(compose);
  const oneShots = oneShotServiceNames(compose, active);
  const candidateImages = (process.env.WASALX_SMOKE_IMAGES ?? "").trim().split(/\s+/u).map(entry => {
    const [id, reference] = entry.split("=");
    assert.ok(id && reference, "Docker smoke must supply its image references");
    assert.ok(catalog.images.some(image => image.id === id), `Smoke image missing from catalog: ${id}`);
    return { id, reference };
  });
  const candidateSha = "a".repeat(40);
  const candidateTree = "b".repeat(40);
  const references = new Set([...active.map(name => services[name].image), ...candidateImages.map(image => image.reference)]);
  const imageInspections = [...references].map((reference, index) => ({
    reference,
    details: {
      Id: `sha256:${index.toString(16).padStart(64, "0")}`,
      RepoDigests: reference.includes("@") ? [reference.replace(/:[^/@]+@/u, "@")] : [],
      Config: { Labels: { "org.opencontainers.image.revision": candidateSha, "io.wasalx.source.tree": candidateTree } },
    },
  }));
  const containers = active.map(service => {
    const { image, healthcheck, restart } = services[service];
    const oneShot = oneShots.includes(service);
    return {
      service,
      Image: imageInspections.find(entry => entry.reference === image).details.Id,
      Config: { Image: image, Healthcheck: { Test: healthcheck?.test } },
      HostConfig: { RestartPolicy: { Name: restart } },
      RestartCount: 0,
      State: {
        Running: !oneShot,
        Paused: false,
        Status: oneShot ? "exited" : "running",
        ExitCode: 0,
        Health: { Status: "healthy" },
      },
    };
  });
  const inputs = { compose, containers, imageInspections, catalog, candidateImages, candidateSha, candidateTree };
  assert.equal(projectStack(inputs).services.length, active.length);
  assert.throws(() => projectStack({ ...inputs, candidateTree: "c".repeat(40) }), /another source tree/u);
});

test("Smoke HTTP probes require healthy services and the expected page markup", async () => {
  const responses = {
    "/api/health": "",
    "/": '<h1 id="marketing-title">Synthetic portal</h1>',
    "/app": "<title>Operational overview · WasalX</title><h1>Operational overview</h1>",
    "/health/ready": "",
  };
  const fixtureRequest = (broken, status = 200) => async url => {
    const { pathname } = new URL(url);
    assert.ok(Object.hasOwn(responses, pathname), `Unexpected smoke request: ${pathname}`);
    return pathname === broken ? new Response("", { status }) : new Response(responses[pathname]);
  };
  await checkSmokeHttp("portal", fixtureRequest());
  await checkSmokeHttp("control-api", fixtureRequest());
  await assert.rejects(checkSmokeHttp("portal", fixtureRequest("/api/health", 503)), /Portal is unhealthy/u);
  await assert.rejects(checkSmokeHttp("portal", fixtureRequest("/")), /Public site did not render/u);
  await assert.rejects(checkSmokeHttp("portal", fixtureRequest("/app")), /Portal application shell did not render/u);
  await assert.rejects(checkSmokeHttp("control-api", fixtureRequest("/health/ready", 503)), /Control API is not ready/u);
});
