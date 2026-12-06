import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parse } from "yaml";

export function zammadBuildConfig(source) {
  const { services } = parse(source, { merge: true, logLevel: "error" });
  const { image, build } = services["zammad-railsserver"];
  assert.match(image, /^[a-z0-9][a-z0-9._/:@-]{1,255}$/u);
  assert.match(build.args.ZAMMAD_BASE_IMAGE, /@sha256:[a-f0-9]{64}$/u);
  // Buildx receives the candidate identity separately on each build.
  const args = { ...build.args };
  delete args.COMMIT_SHA;
  delete args.WASALX_CANDIDATE_TREE;
  return {
    image,
    context: build.context,
    dockerfile: build.dockerfile,
    args: Object.fromEntries(Object.entries(args).sort()),
  };
}

export function zammadBuildFingerprint(config) {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}
