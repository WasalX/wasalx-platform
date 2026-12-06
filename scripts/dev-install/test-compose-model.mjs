import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { profiles, render } from "./container-stack.mjs";

const binary = process.env.WASALX_TEST_COMPOSE;
export const compose = (args, options = {}) =>
  execFileSync(binary ?? "docker", binary ? args : ["compose", ...args], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });
export const model = () =>
  JSON.parse(
    compose([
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
    ]),
  );

export function admitted(source = model()) {
  return render(source, {
    repository: process.cwd(),
    catalog: JSON.parse(readFileSync("release/installer-images.json", "utf8")),
    smoke: readFileSync("scripts/release/docker-smoke-http.mjs", "utf8"),
  });
}

export function environmentMap(environment) {
  if (!Array.isArray(environment)) return environment;
  return Object.fromEntries(
    environment.map((entry) => {
      const separator = entry.indexOf("=");
      return separator === -1
        ? [entry, null]
        : [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );
}
