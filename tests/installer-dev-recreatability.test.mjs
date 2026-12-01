import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { composePreimage, composeProfiles, resolveComposeServiceReferences, sha256 } from "../scripts/release/installer-artifacts.mjs";
import { activeServiceNames, assertSmokePorts, oneShotServiceNames, projectStack } from "../scripts/release/installer-stack.mjs";
import { checkSmokeHttp } from "../scripts/release/docker-smoke-http.mjs";
import { waitForComposeBinary } from "./support/compose-readiness.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const fixture = name => new URL(`./fixtures/dev-live-compose/${name}`, import.meta.url);
const expectedRefusals = ["keycloak-bootstrap.compose.config-hash", "keycloak-bootstrap.network_mode"];
const referenceFields = ["network_mode", "ipc", "pid", "volumes_from"];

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

async function renderCompose(t, project, overlay, profiles = [], interpolate = false) {
  const composeBinary = process.env.WASALX_DEV_COMPOSE_BINARY;
  const observeRunner = process.platform === "linux" && composeBinary !== undefined;
  const invocation = [
    composeBinary ?? "docker",
    "--debug",
    ...(composeBinary === undefined ? ["compose"] : []),
  ];
  const options = {
    cwd: repository,
    // Compose probes the Engine at startup even though this local render needs no daemon.
    env: {
      ...(interpolate ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } : process.env),
      // The Go runtime can emit progress before Compose initializes debug logging.
      ...(observeRunner && {
        GODEBUG: [process.env.GODEBUG, "inittrace=1,schedtrace=1000,scheddetail=0"]
          .filter(Boolean)
          .join(","),
      }),
      COMPOSE_PROFILES: "",
      PORTAL_FIXTURE_ROLE: "",
      DOCKER_CONTEXT: "",
      DOCKER_HOST: "tcp://127.0.0.1:0",
      DOCKER_TLS: "",
      DOCKER_TLS_VERIFY: "",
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
      ...(interpolate ? [] : ["--no-interpolate"]),
      "--no-env-resolution",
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

test("DEV preimage replay: recorded hash outcomes, modeled refusals", async t => {
  const composeFile = "compose-config.scrubbed.yaml";
  const factsFile = "container-facts.scrubbed.json";
  const [composeBytes, factsBytes, checksums] = await Promise.all([
    readFile(fixture(composeFile)), readFile(fixture(factsFile)), readFile(fixture("SHA256SUMS"), "utf8"),
  ]);
  assert.equal(checksums.trim(), `${sha256(composeBytes)}  ${composeFile}\n${sha256(factsBytes)}  ${factsFile}`);
  const live = JSON.parse(composeBytes);
  const { project, compose_version: version, containers, preflight } = JSON.parse(factsBytes);
  const candidate = await renderCompose(t, project, "compose.full.yaml", composeProfiles);

  const deployed = await mkdtemp(join(tmpdir(), "wasalx-dev-compose-fixture-"));
  t.after(() => rm(deployed, { recursive: true, force: true }));
  // Exercise the native private-file path using public fixture bytes in the runner's temp directory.
  if (process.platform !== "win32") t.mock.method(process, "getuid", () => 0);
  const deployedFile = join(deployed, composeFile);
  const envFile = join(deployed, "replay.env");
  await copyFile(fixture(composeFile), deployedFile);
  await writeFile(envFile, "");
  const rows = Object.values(containers).map(({ inspect }) => inspect);
  for (const [name, { inspect }] of Object.entries(containers)) {
    const labels = inspect.Config.Labels;
    assert.equal(labels["com.docker.compose.service"], name);
    assert.equal(labels["com.docker.compose.project"], project);
    labels["com.docker.compose.project.working_dir"] = deployed;
    labels["com.docker.compose.project.config_files"] = deployedFile;
    if (labels["com.docker.compose.project.environment_file"]) labels["com.docker.compose.project.environment_file"] = envFile;
  }
  const configHash = name => containers[name].inspect.Config.Labels["com.docker.compose.config-hash"];
  assert.equal(configHash(preflight.target_service), preflight.label_hash);
  assert.deepEqual(resolveComposeServiceReferences(live.services[preflight.target_service], rows, project).references,
    preflight.service_references);

  for (const model of [live, candidate]) {
    const refusals = [];
    const context = { repository, project, environment: {}, command: async (command, args) => {
      assert.equal(command, "docker");
      assert.ok(args.includes("config"));
      if (!args.includes("--hash")) return JSON.stringify(model);
      const name = args.at(-1);
      const input = JSON.parse(await readFile(args[args.lastIndexOf("--file") + 1], "utf8"));
      const expected = resolveComposeServiceReferences(live.services[name], rows, project).service;
      // Any candidate-side change to these resolved references requires a recapture, even if preflight would accept it because it renders the deployed chain.
      for (const field of referenceFields) assert.deepEqual(input.services[name][field], expected[field], `${name}.${field}`);
      // shortcut: hashes are replayed from the capture, not computed (scrubbing changes hash inputs); config-hash drift on other services is not detected until a recapture records their rerendered hashes
      const hash = name === preflight.target_service ? preflight.rerendered_hash : configHash(name);
      return `${name} ${hash}`;
    } };
    for (const [name, { inspect, image }] of Object.entries(containers)) {
      assert.ok(model.services[name], `${name} is missing from the Compose model`);
      try {
        await composePreimage(inspect, context, { Config: { Labels: image.labels } }, version, rows);
      } catch (error) {
        if (!error.rollbackFields) throw error;
        refusals.push(...error.rollbackFields);
      }
    }
    assert.deepEqual(refusals.sort(), expectedRefusals);
  }
});

test("Smoke Compose overlay preserves disposable database settings and private ports", async t => {
  const compose = await renderCompose(t, "wasalx-smoke-fixture", "compose.smoke.yaml", [], true);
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
