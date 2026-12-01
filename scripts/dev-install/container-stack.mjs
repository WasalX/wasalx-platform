import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { repositoryDigestMatches } from "../installer-evidence.mjs";
import { readHostedInventory } from "../release/installer-hosted-images.mjs";
import { admitHostedMigrations } from "../release/installer-stages.mjs";
import { activeServiceNames, candidateIdForService, projectStack } from "../release/installer-stack.mjs";
import { dockerSmokeHttp } from "../release/docker-smoke-http.mjs";

const action = process.argv[2];
try {
  const { offer, work, docker, compose, override, project } = JSON.parse(readFileSync(0, "utf8"));
  const repository = process.cwd();
  const catalog = JSON.parse(readFileSync("release/installer-images.json", "utf8"));
  const context = {
    candidateSha: offer.commit, candidateTree: offer.tree, catalog, project, target: "dev",
    hostedImages: resolve(work, "images-manifest.json"), hostedImagesSha256: offer.manifestDigest.slice(7),
  };
  const inventory = await readHostedInventory(context);
  const execute = (tool, args) => {
    const prefix = tool === "docker" ? docker : [tool];
    return execFileSync(prefix[0], [...prefix.slice(1), ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
      killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
    }).trim();
  };
  const config = ["config", "--no-interpolate", "--no-env-resolution", "--format", "json"];
  if (action === "plan") {
    const model = JSON.parse(execute("docker", [...compose, "--profile", "*", ...config]));
    const pins = {};
    for (const [name, service] of Object.entries(model.services)) {
      if (!service.build) continue;
      const id = candidateIdForService(service, catalog);
      assert.ok(id, "Compose build is absent from the published catalog");
      pins[name] = { image: inventory.images[id].pullReference };
    }
    assert.ok(pins.migrate && pins["control-api"] && pins.portal, "required product services are missing");
    console.log(JSON.stringify(pins));
  } else {
    const runCompose = (...args) => execute("docker", [...compose, "-f", override, ...args]);
    const model = JSON.parse(runCompose(...config));
    const activeServices = activeServiceNames(model, ["full", "runtime-workers"]);
    const references = new Set(), candidates = new Map();
    for (const name of activeServices) {
      const service = model.services[name];
      const id = candidateIdForService(service, catalog);
      assert.match(service.image ?? "", /@sha256:[0-9a-f]{64}$/u, "unpinned Compose image");
      if (service.build) {
        assert.equal(service.image, inventory.images[id]?.pullReference, "Compose image differs from verified candidate");
        candidates.set(id, service.image);
      }
      references.add(service.image);
    }
    const inspectImage = reference => {
      const [details] = JSON.parse(execute("docker", ["image", "inspect", reference]));
      assert.ok(details.RepoDigests.some(digest => repositoryDigestMatches(reference, digest)),
        "local image does not resolve to its pinned repository digest");
      return details;
    };
    if (action === "admit-hosted") {
      const migration = inventory.images["control-api"];
      const details = inspectImage(migration.pullReference);
      assert.equal(details.Id, migration.configDigest, "migration image config differs from hosted manifest");
      const pending = await admitHostedMigrations({ ...context, model, command: execute },
        { images: [{ id: "control-api", imageId: details.Id }] });
      console.log(JSON.stringify(pending));
    } else {
      assert.equal(action, "smoke");
      dockerSmokeHttp(runCompose, model);
      const ids = runCompose("ps", "--all", "--quiet").split(/\s+/u).filter(Boolean);
      assert.ok(ids.length);
      const containers = JSON.parse(execute("docker", ["inspect", "--type", "container", ...ids])).map(row => {
        const labels = row.Config.Labels;
        assert.equal(labels["com.docker.compose.project"], project, "unexpected Compose project");
        return { ...row, service: labels["com.docker.compose.service"] };
      });
      projectStack({
        ...context, compose: model, containers, activeServices, repositoryRoot: repository,
        imageInspections: [...references].map(reference => ({ reference, details: inspectImage(reference) })),
        candidateImages: [...candidates].map(([id, reference]) => ({ id, reference })), fullCatalog: "active",
      });
      console.log("true");
    }
  }
} catch {
  // The Compose model and command errors can include values from the private environment.
  console.error("DEV_CONTAINER_STACK_FAILED " + action);
  process.exitCode = 1;
}
