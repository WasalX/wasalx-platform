import { readFile, readlink } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "yaml";

const rulesPath = new URL(
  "../infra/helm/wasalx/files/observability-rules.yaml",
  import.meta.url,
);
const runbookPath = new URL(
  "../docs/runbooks/alert-response.md",
  import.meta.url,
);

async function loadRules() {
  return parse(await readFile(rulesPath, "utf8"));
}

test("Compose and Helm consume one Prometheus rule source", async () => {
  const [compose, alertsLink, recordingLink] = await Promise.all([
    readFile(new URL("../compose.full.yaml", import.meta.url), "utf8"),
    readlink(
      new URL("../infra/docker/full/prometheus/alerts.yaml", import.meta.url),
    ),
    readlink(
      new URL(
        "../infra/docker/full/prometheus/recording-rules.yaml",
        import.meta.url,
      ),
    ),
  ]);
  assert.equal(
    alertsLink,
    "../../../helm/wasalx/files/observability-rules.yaml",
  );
  assert.equal(recordingLink, alertsLink);
  assert.equal((compose.match(/\/etc\/prometheus\/rules\//gu) ?? []).length, 1);
});

test("monitoring rules have unique alerts and actionable runbook anchors", async () => {
  const rules = await loadRules();
  const runbook = await readFile(runbookPath, "utf8");
  const headings = new Set(
    [...runbook.matchAll(/^## ([A-Za-z0-9 -]+)$/gmu)].map((match) =>
      match[1].toLowerCase().replaceAll(" ", "-"),
    ),
  );
  const alerts = rules.groups
    .flatMap((group) => group.rules)
    .filter((rule) => rule.alert);
  assert.ok(alerts.length >= 35);
  const names = new Set();
  const anchors = new Set();
  for (const rule of alerts) {
    assert.equal(names.has(rule.alert), false, `duplicate alert ${rule.alert}`);
    names.add(rule.alert);
    const match = rule.annotations?.runbook_url?.match(/#([a-z0-9-]+)$/u);
    assert.ok(match, `${rule.alert} is missing a runbook anchor`);
    assert.equal(
      headings.has(match[1]),
      true,
      `${rule.alert} links to a missing runbook heading`,
    );
    assert.equal(
      anchors.has(match[1]),
      false,
      `runbook anchor reused by ${rule.alert}`,
    );
    anchors.add(match[1]);
  }
  for (const name of [
    "WasalXWebhookSLOBurnRateHigh",
    "WasalXTicketOperationSLOBurnRateHigh",
    "WasalXProviderSendSLOBurnRateHigh",
  ]) {
    const rule = alerts.find((candidate) => candidate.alert === name);
    assert.match(rule.expr, /error_ratio5m/u);
    assert.match(rule.expr, /error_ratio1h/u);
    assert.match(rule.expr, /error_ratio30m/u);
    assert.match(rule.expr, /error_ratio6h/u);
    assert.equal(rule.for, "5m");
  }
});

test("Alertmanager receiver configuration is environment-parameterized", async () => {
  const [config, compose] = await Promise.all([
    readFile(
      new URL(
        "../infra/docker/full/alertmanager/alertmanager.yaml",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(new URL("../compose.full.yaml", import.meta.url), "utf8"),
  ]);
  assert.match(config, /receiver: \$\{ALERTMANAGER_DEFAULT_RECEIVER\}/u);
  assert.match(config, /url: \$\{ALERTMANAGER_WEBHOOK_URL\}/u);
  assert.match(compose, /--config\.expand-env/u);
  assert.match(
    compose,
    /ALERTMANAGER_WEBHOOK_URL: \$\{ALERTMANAGER_WEBHOOK_URL:-http:\/\/alertmanager:9093\/-\/ready\}/u,
  );
  assert.doesNotMatch(config, /https?:\/\/[^$\s]+/u);
});
