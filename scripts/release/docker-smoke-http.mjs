import assert from "node:assert/strict";

export function dockerSmokeHttp(compose, model) {
  for (const name of ["portal", "control-api"]) {
    // Reuse the direct HTTP probes declared by the services, including the internal API port.
    const [mode, ...probe] = model.services[name]?.healthcheck?.test ?? [];
    assert.equal(mode, "CMD", "HTTP smoke requires an exec-form health check");
    assert.ok(probe.length, "HTTP smoke command is missing");
    compose("exec", "-T", name, ...probe);
  }
}
