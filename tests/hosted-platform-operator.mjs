import assert from "node:assert/strict";
import { seedBillingRevenue } from "./support/billing-revenue.mjs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  assertSignedPrivacyPaging,
  assertSignedSliceFiveJourneys,
  tenantId,
  tenantName,
  withSignedPlatformFixture,
} from "./support/signed-platform-fixture.mjs";
import { assertSignedOperatorDenial } from "./support/signed-operator-denial.mjs";
import {
  assertSignedOperatorDeletionReview,
  withSignedPublicDeletionClock,
} from "./support/signed-platform-operator-journeys.mjs";
import {
  operatorAssertionMessage,
  operatorCaseProgress,
  operatorFailureSummary,
  operatorPageUnresponsive,
} from "./support/operator-case-progress.mjs";

const standardCases = new Map([
  ["meta-cost-operator.spec.ts", 5],
  ["meta-transition-operator.spec.ts", 5],
  ["meta-deletion.fixture.ts", 1],
  ["platform-operations.spec.ts", 15],
  ["platform-releases.spec.ts", 1],
  ["platform-worker-conflict.spec.ts", 1],
]);
const projects = new Map([
  [
    "desktop",
    new Map([...standardCases, ["meta-deletion-operator.spec.ts", 5]]),
  ],
  [
    "mobile-390",
    new Map([...standardCases, ["meta-deletion-operator.spec.ts", 4]]),
  ],
  [
    "tablet-820",
    new Map([
      ["meta-cost-operator.spec.ts", 1],
      ["meta-deletion-operator.spec.ts", 1],
      ["meta-transition-operator.spec.ts", 1],
    ]),
  ],
]);
const expected = new Map(
  [...projects].flatMap(([project, files]) =>
    [...files].map(([file, count]) => [file + "/" + project, count]),
  ),
);
const workerKey = "fixture-operations-worker";
const run = promisify(execFile);
const sanitizer = fileURLToPath(
  new URL("./helpers/public-browser-trace.py", import.meta.url),
);

async function verifyWorkerModeReplay(request, portalOrigin, csrfToken, admin) {
  const replayWorker = "fixture-replay-worker";
  await admin.query(
    `INSERT INTO waha_workers (worker_key, engine, base_url, secret_reference, capacity, version)
     VALUES ($1, 'GOWS', 'https://waha-replay.example.test', 'secret://fixture/replay-worker', 10, 7)`,
    [replayWorker],
  );
  const path = `${portalOrigin}/api/platform-console/waha-workers/${replayWorker}/mode`;
  const patch = (data, key) =>
    request.patch(path, {
      data,
      headers: {
        origin: portalOrigin,
        "x-wasalx-platform-csrf": csrfToken,
        "idempotency-key": key,
      },
    });
  const key = randomUUID();
  const drain = {
    version: 7,
    lifecycleState: "DRAINING",
    rolloutMode: "STABLE",
    reason: "Fixture worker maintenance",
  };
  const first = await patch(drain, key);
  assert.equal(first.status(), 200);
  const original = await first.json();
  assert.equal(original.version, 8);
  assert.equal(original.lifecycleState, "DRAINING");

  const reactivate = {
    ...drain,
    version: original.version,
    lifecycleState: "ACTIVE",
  };
  const nextKey = randomUUID();
  assert.equal(
    (await patch(drain, nextKey)).status(),
    409,
    "A fresh key still checks the version",
  );
  const next = await patch(reactivate, nextKey);
  assert.equal(next.status(), 200, "An unadmitted change leaves no receipt");
  const current = await next.json();
  assert.equal(current.version, 9);

  const replay = await patch(drain, key);
  assert.equal(
    replay.status(),
    200,
    "The original key replays after the worker changes again",
  );
  assert.deepEqual(await replay.json(), original);
  assert.equal(
    (await patch({ ...drain, version: current.version }, key)).status(),
    409,
    "A key cannot change intent",
  );
  const { rows } = await admin.query(
    `SELECT (event.safe_metadata->>'version')::integer AS version
       FROM waha_worker_events event JOIN waha_workers worker ON worker.id = event.waha_worker_id
      WHERE worker.worker_key = $1 AND event.action = 'worker.mode_changed'
      ORDER BY version`,
    [replayWorker],
  );
  assert.deepEqual(rows, [{ version: 8 }, { version: 9 }]);
  const modeFunction =
    "app.set_waha_worker_mode(text,bigint,text,text,integer,text,text,text)";
  const privileges = await admin.query(
    `SELECT has_function_privilege('wasalx_waha_operator_client', $1, 'EXECUTE') AS operator,
            has_function_privilege('wasalx_waha_registry_client', $1, 'EXECUTE') AS registry,
            has_function_privilege('wasalx_waha_rollout_gate_client', $1, 'EXECUTE') AS rollout_gate,
            has_function_privilege('wasalx_app', $1, 'EXECUTE') AS tenant`,
    [modeFunction],
  );
  assert.deepEqual(privileges.rows, [
    { operator: true, registry: false, rollout_gate: false, tenant: false },
  ]);
  await admin.query("DELETE FROM waha_workers WHERE worker_key = $1", [
    replayWorker,
  ]);
}

async function retainFailureAttachments(
  attachments,
  results,
  output,
  scratch,
  caseName,
) {
  for (const attachment of attachments ?? []) {
    const filename = attachment.path && basename(attachment.path);
    const screenshot =
      attachment.name === "screenshot" &&
      attachment.contentType === "image/png" &&
      /^test-failed-\d+\.png$/u.test(filename ?? "");
    const trace =
      attachment.name === "trace" &&
      attachment.contentType === "application/zip" &&
      filename === "trace.zip";
    if (!screenshot && !trace) continue;
    try {
      const source = await realpath(attachment.path);
      const child = relative(await realpath(results), source);
      assert(
        child && !isAbsolute(child) && child.split(sep)[0] !== "..",
        "Failure attachment must be in the Playwright results directory",
      );
      await mkdir(output, { recursive: true });
      const target = join(output, `${caseName}-${filename}`);
      if (screenshot) {
        await copyFile(source, target);
      } else {
        const sanitized = join(scratch, "sanitized.zip");
        await run("python3", ["-I", "-B", sanitizer, source, sanitized]);
        await copyFile(sanitized, target);
      }
    } catch {
      console.error(
        `Unable to retain the ${attachment.name} for operator case ${caseName}`,
      );
    }
  }
}

async function runRegisteredCases(locale, env, scratch) {
  const results = join(scratch, "results");
  const failureOutput = env.WASALX_E2E_OPERATOR_FAILURE_DIR;
  const args = [
    "node_modules/@playwright/test/cli.js",
    "test",
    "--config",
    "playwright.application.config.ts",
    "--reporter=json",
    "--output",
    results,
  ];
  if (!failureOutput) args.push("--trace", "off");
  for (const project of projects.keys()) args.push("--project", project);
  const execution = await run(process.execPath, args, {
    env,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  }).catch((error) => error);
  const report = JSON.parse(execution.stdout);
  const selected = new Map();
  function collect(suite) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        const key = spec.file + "/" + test.projectName;
        const cases = selected.get(key) ?? [];
        cases.push({ spec, test });
        selected.set(key, cases);
      }
    }
    for (const child of suite.suites ?? []) collect(child);
  }
  for (const suite of report.suites) collect(suite);
  const expectedCount = [...expected.values()].reduce(
    (total, count) => total + count,
    0,
  );
  let executed = 0;
  let passed = 0;
  const outcomes = [];
  for (const [key, cases] of selected) {
    for (const { spec, test } of cases) {
      const [first] = test.results;
      if (first && !["skipped", "interrupted"].includes(first.status))
        executed++;
      if (
        test.expectedStatus === "passed" &&
        test.results.length === 1 &&
        first?.status === "passed"
      )
        passed++;
      const status = first?.status ?? "unreported";
      const message = first?.error?.message ?? "";
      const action =
        /\b(locator\.(?:click|fill|selectOption|setInputFiles|check)|page\.(?:goto|evaluate|reload)|expect(?:\(locator\))?\.(?:poll|toBeVisible|toHaveCount|toBeDisabled|toEqual))\b/u.exec(
          message,
        )?.[0];
      const stackLine =
        /\/tests\/e2e\/[a-z0-9-]+\.(?:spec|fixture)\.ts:(\d+):\d+/u.exec(
          first?.error?.stack ?? "",
        )?.[1];
      const line =
        first?.error?.location?.line ??
        (stackLine ? Number(stackLine) : undefined);
      const progress = {
        ...operatorCaseProgress(test, first),
        pageUnresponsive: operatorPageUnresponsive(first) || undefined,
      };
      outcomes.push({ key, line: spec.line, status, ...progress });
      console.log(
        JSON.stringify({
          locale,
          case: key,
          specLine: spec.line,
          assertionLine: line,
          status,
          action,
          assertion: operatorAssertionMessage(message),
          durationMs: first?.duration,
          ...progress,
        }),
      );
      if (
        failureOutput &&
        (status === "failed" || status === "timedOut") &&
        expected.has(key) &&
        Number.isSafeInteger(spec.line)
      ) {
        const caseName = `${spec.file.replace(/\.(?:spec|fixture)\.ts$/u, "")}-${test.projectName}-${spec.line}`;
        await retainFailureAttachments(
          first.attachments,
          results,
          failureOutput,
          scratch,
          caseName,
        );
      }
    }
  }
  console.log(
    JSON.stringify({ locale, expected: expectedCount, executed, passed }),
  );
  failedCases = operatorFailureSummary(outcomes, expected);
  assert.equal(selected.size, expected.size);
  for (const [key, count] of expected) {
    assert.equal(
      selected.get(key)?.length,
      count,
      `Unexpected case count for ${key}`,
    );
  }
  assert.equal(report.errors.length, 0);
  assert.equal(executed, expectedCount);
  assert.equal(passed, expectedCount);
  assert.equal(execution.code, undefined);
}

export const expectedOperatorCases = expected;

let failedCases = "";

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const locale = process.argv[2];
  assert(["en", "ar"].includes(locale), "Expected en or ar");
  const scratch = await mkdtemp(join(tmpdir(), "wasalx-operator-e2e-"));
  let phase = "fixture";
  failedCases = "";
  try {
    await withSignedPlatformFixture(
      async ({
        resources,
        controlOrigin,
        portalOrigin,
        browserExecutable,
        signIn,
      }) => {
        await resources.admin.query(
          `INSERT INTO waha_workers (worker_key, engine, base_url, secret_reference, capacity, version)
         VALUES ($1, 'GOWS', 'https://waha.example.test', 'secret://fixture/worker', 10, 7)`,
          [workerKey],
        );
        phase = "signed session and tenant read";
        const context = await resources.browser.newContext();
        const page = await context.newPage();
        const session = await signIn(context, page);
        const cookies = (await context.cookies(portalOrigin)).filter(
          (cookie) => cookie.name === "wasalx_platform_session",
        );
        assert.equal(cookies.length, 1);
        const statePath = join(scratch, "session.json");
        await writeFile(statePath, JSON.stringify({ cookies, origins: [] }), {
          flag: "wx",
          mode: 0o600,
        });
        phase = "worker mode replay";
        await verifyWorkerModeReplay(
          context.request,
          portalOrigin,
          session.value.csrfToken,
          resources.admin,
        );
        phase = "signed deletion review and replay";
        const deletionReceipt = await assertSignedOperatorDeletionReview({
          admin: resources.admin,
          context,
          page,
          portalOrigin,
          session,
          locale,
        });
        phase = "signed operator denial and audit exports";
        await assertSignedOperatorDenial({
          resources,
          controlOrigin,
          portalOrigin,
          page,
          locale,
        });
        console.log(
          "Signed first and returning denials matched the audit list and CSV and JSON downloads",
        );
        await context.close();
        console.log(
          "Signed synthetic deletion review replay returned one persisted decision and audit event",
        );
        console.log(
          "Synthetic signed OIDC session and authenticated tenant read passed",
        );
        console.log(
          "Worker mode replay returned the original response with one audit row per applied change",
        );

        phase = "billing revenue fixture";
        await resources.admin.query("BEGIN");
        try {
          await seedBillingRevenue(resources.admin);
          await resources.admin.query("COMMIT");
        } catch (error) {
          await resources.admin.query("ROLLBACK");
          throw error;
        }
        phase = "registered cases";
        await withSignedPublicDeletionClock(
          resources.admin,
          deletionReceipt.id,
          (expired) =>
            runRegisteredCases(
              locale,
              {
                ...process.env,
                WASALX_E2E_LOCALE: locale,
                WASALX_E2E_PLATFORM_URL: portalOrigin + "/platform#tenants",
                WASALX_E2E_PLATFORM_STORAGE_STATE: statePath,
                WASALX_E2E_PLATFORM_TENANT_ID: tenantId,
                WASALX_E2E_PLATFORM_TENANT_NAME: tenantName,
                WASALX_E2E_PLATFORM_WORKER_KEY: workerKey,
                WASALX_E2E_DELETION_RECEIPT: deletionReceipt.locator,
                WASALX_E2E_EXPIRED_DELETION_RECEIPT: expired,
                WASALX_E2E_REUSE_SERVER: "1",
                WASALX_E2E_BROWSER_PATH: browserExecutable,
              },
              scratch,
            ),
        );
        phase = "signed privacy paging";
        await test("signed privacy settings expose all records", (t) =>
          assertSignedPrivacyPaging(t, resources, portalOrigin, locale));
        if (locale === "en") {
          phase = "signed slice 5 cases";
          await test("signed slice 5 operator and tenant journeys", (t) =>
            assertSignedSliceFiveJourneys(t, resources, portalOrigin));
        }
        phase = "fixture cleanup";
      },
    );
    phase = "session cleanup";
  } catch (error) {
    console.error(
      "Operator browser job failed during " +
        phase +
        " (" +
        error.name +
        ")" +
        (failedCases && ": " + failedCases),
    );
    process.exitCode = 1;
  } finally {
    await rm(scratch, { recursive: true, force: true });
    if (phase === "session cleanup")
      console.log("Synthetic platform fixture and session state cleaned up");
  }
}
