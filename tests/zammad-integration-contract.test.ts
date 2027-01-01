import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {readFile} from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {runInNewContext} from "node:vm";
const workspace=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
test("the WasalX compiler delegates package frontend validation to Zammad", async () => {
  const tsconfig = JSON.parse(
    await readFile(path.join(workspace, "tsconfig.json"), "utf8"),
  ) as { exclude?: string[] };
  assert.ok(
    tsconfig.exclude?.includes("zammad-package/app/frontend/**/*"),
    "Zammad-only aliases must be compiled by Zammad's pinned frontend toolchain",
  );
  assert.ok(
    tsconfig.exclude?.includes("tests/fixtures/zammad-*/app/frontend/**/*"),
    "Staged upstream snapshots are add-on fixtures, not platform TypeScript inputs",
  );
});

test("Zammad compatibility lets Docker assign loopback ports", async () => {
  const source = await readFile(path.join(workspace, "tests/zammad-image-browser-compat.test.mjs"), "utf8");
  assert.ok(!source.includes("availablePort("), "Keep port allocation and binding in Docker");
  assert.ok(source.includes('ports: ["127.0.0.1::8080"]'), "Nginx must publish an ephemeral loopback port");
  assert.ok(source.includes('ports = ["127.0.0.1::5432"]'), "PostgreSQL must publish an ephemeral loopback port");
});

test("native expected denials reject timeout, signal and unknown process failures", async () => {
  const source = await readFile(path.join(workspace, "tests/zammad-image-browser-compat.test.mjs"), "utf8");
  const start = source.indexOf("async function rejectedDocker("), end = source.indexOf("\nfunction fixtureEndpoint()", start);
  assert.ok(start >= 0 && end > start);
  const rejected = runInNewContext(source.slice(start, end) + ";rejectedDocker");
  const denied = Object.assign(new Error("rollback blocked"), { status: 1 });
  assert.match(await rejected(() => Promise.reject(denied)), /rollback blocked/u);
  for (const error of [
    Object.assign(new Error("timeout"), { code: "ETIMEDOUT", status: 1 }),
    Object.assign(new Error("signal"), { status: 1, signal: "SIGKILL" }),
    Object.assign(new Error("killed container"), { status: 137 }),
    Object.assign(new Error("spawn"), { code: "ENOENT", status: null }),
    Object.assign(new Error("unknown"), { status: null }),
  ]) {
    await assert.rejects(rejected(() => Promise.reject(error)), value => value === error);
  }
  await assert.rejects(rejected(() => Promise.resolve("")), /unexpectedly succeeded/u);
});

test("runtime steps capture failed container logs and force cleanup", { timeout: 1_000 }, async () => {
  const source = await readFile(path.join(workspace, "tests/zammad-image-browser-compat.test.mjs"), "utf8");
  const start = source.indexOf("async function runCompose(");
  const end = source.indexOf("\nasync function rejectedDocker(", start);
  assert.ok(start >= 0 && end > start);
  const name = "fixture-runtime-container-id";
  for (const status of ["0", "1", undefined]) {
    const commands: string[][] = [];
    const kills: [number, string][] = [];
    const diagnostics: string[] = [];
    const { runRuntimeContainer, withStepDiagnostics } =
      runInNewContext(source.slice(start, end) + ";({ runRuntimeContainer, withStepDiagnostics })", {
      assert,
      composeArgs: (_directory: string, _project: string, args: string[]) => args,
      process: {
        platform: "linux", env: {}, kill: (pid: number, signal: string) => kills.push([pid, signal]),
        stdout: { write() {} },
        stderr: { write: (line: string) => diagnostics.push(line) },
      },
      performance: { now: () => 0 },
      image: "fixture",
      randomUUID: () => "container-id",
      execFile: (_command: string, args: string[], _options: object, callback: (error: null, stdout: string, stderr: string) => void) => {
        const [command] = args;
        commands.push([...args]);
        if (command === "logs") queueMicrotask(() => callback(null, "fixture stdout", "fixture stderr"));
        else if (command !== "wait" || status) queueMicrotask(() => callback(null, status ?? "", ""));
        return { pid: 7, stdin: { end() {} }, stdout: { destroy() {} }, stderr: { destroy() {} } };
      },
      setTimeout: (callback: () => void, timeout: number) => {
        const timer = { cancelled: false };
        if (commands.at(-1)?.[0] === "wait" && timeout === 240_000) {
          queueMicrotask(() => { if (!timer.cancelled) callback(); });
        }
        return timer;
      },
      clearTimeout(timer: { cancelled: boolean }) { timer.cancelled = true; },
    });
    const completion = withStepDiagnostics("Install fixture package", 240_000, ["fixture secret"],
      () => runRuntimeContainer("fixture", "fixture", ["zammad-package-predecessor", "wasalx-package-install"], 240_000));
    if (status === "0") {
      assert.equal(await completion, "fixture stdout");
      assert.deepEqual(diagnostics, []);
    } else {
      const failure = `Install fixture package failed (${status ?? "ETIMEDOUT"}):\nfixture stdout\nfixture stderr`;
      await assert.rejects(completion, { message: failure, status: status ? Number(status) : undefined });
      assert.deepEqual(diagnostics, [`${failure}\n`]);
    }
    assert.deepEqual(kills, status ? [] : [[-7, "SIGKILL"]]);
    assert.deepEqual(commands, [
      ["run", "--detach", "--name", name, "--no-deps", "--no-TTY", "--interactive=false",
        "zammad-package-predecessor", "wasalx-package-install"],
      ["wait", name],
      status === "0" ? ["logs", name] : ["logs", "--tail", "50", name],
      ["rm", "-f", name],
    ]);
  }
});

test("failed Rails commands report both Docker callback streams", async () => {
  const source = await readFile(path.join(workspace, "tests/zammad-image-browser-compat.test.mjs"), "utf8");
  const start = source.indexOf("async function runCompose(");
  const end = source.indexOf("\nasync function rejectedDocker(", start);
  assert.ok(start >= 0 && end > start);
  const diagnostics: string[] = [];
  const { runCompose, withStepDiagnostics } =
    runInNewContext(source.slice(start, end) + ";({ runCompose, withStepDiagnostics })", {
      composeArgs: () => ["exec", "-T", "zammad-railsserver", "rails", "runner", "fixture"],
      process: {
        platform: "linux", env: {},
        stdout: { write() {} },
        stderr: { write: (line: string) => diagnostics.push(line) },
      },
      image: "fixture",
      execFile: (_command: string, _args: string[], _options: object, callback: (error: Error, stdout: string, stderr: string) => void) => {
        const error = Object.assign(new Error("Docker command failed"), { code: 1 });
        queueMicrotask(() => callback(error, "fixture stdout", "legacy assertion failed"));
        return { stdin: { end() {} } };
      },
      setTimeout,
      clearTimeout,
    });
  const run = () => runCompose("fixture", "fixture", [], 5_000);
  await assert.rejects(withStepDiagnostics("Verify legacy transport", 5_000, [], run),
    /Verify legacy transport failed \(1\):\nfixture stdout\nlegacy assertion failed/u);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /fixture stdout\nlegacy assertion failed/u);

  await assert.rejects(withStepDiagnostics("Verify legacy transport", 5_000, ["legacy assertion failed"], run),
    /fixture diagnostics contained a secret; output suppressed/u);
  assert.equal(diagnostics.length, 1);
});

test("the package installer enables readiness checks after native migrations", async () => {
  const installer = await readFile(path.join(workspace, "infra/docker/full/zammad/install-package.sh"), "utf8");
  const commands = installer.split(/\r?\n/u).filter(line => line.startsWith("/opt/zammad/bin/") || line.startsWith("export "));
  assert.deepEqual(commands, [
    "/opt/zammad/bin/rails runner /usr/local/lib/wasalx/install-package.rb",
    "/opt/zammad/bin/rake zammad:package:migrate",
    "export RAILS_CHECK_PENDING_MIGRATIONS=true",
    "/opt/zammad/bin/rake zammad:package:verify",
    "/opt/zammad/bin/rails runner /usr/local/lib/wasalx/verify-package.rb",
  ]);
  assert.doesNotMatch(installer, /RAILS_CHECK_PENDING_MIGRATIONS=false|unset RAILS_CHECK_PENDING_MIGRATIONS/u);
});

test("the immutable package registers through Zammad's native file options", async () => {
  const installer = await readFile(path.join(workspace, "infra/docker/full/zammad/install-package.rb"), "utf8");
  assert.match(installer, /Package\.install\(file: artifact, write_files: !immutable/u);
  assert.match(installer, /Package\.uninstall\([\s\S]*?remove_files: !immutable/u);
  assert.doesNotMatch(installer, /Package\.define_singleton_method|native package file contract changed/u);
});

test("package verification checks frontend files and the rating window schema for archives that require it", () => {
  const verifier = path.join(workspace, "infra/docker/full/zammad/verify-package.rb");
  const probe = String.raw`
    require 'base64'
    require 'digest'
    require 'fileutils'
    require 'json'
    require 'tmpdir'

    Package = Struct.new(:name, :version, :state) do
      def self.find_by!(name:)
        new(name, ENV.fetch('WASALX_PACKAGE_VERSION'), 'installed')
      end

      def self._get_bin(_name, _version)
        File.binread(ENV.fetch('WASALX_ZPM_PATH'))
      end
    end

    Permission = Struct.new(:name, :active) do
      def self.find_by!(name:)
        new(name, true)
      end
    end

    module ObjectManager
      Attribute = Struct.new(:active) do
        def self.get(object:, name:)
          new(true)
        end
      end
    end

    class Ticket
      def self.column_names
        %w[
          wasalx_reference wasalx_group_id wasalx_group_name wasalx_connection_id
          wasalx_provider wasalx_source_message_id wasalx_correlation_key
          wasalx_latest_external_message_id wasalx_rule_version wasalx_correlation_status
          wasalx_delivery_status wasalx_assignment_mode wasalx_default_priority
          wasalx_sla_policy_id wasalx_business_hours_mode wasalx_business_hours_calendar_id
        ]
      end

      module Article
        Type = Struct.new(:name, :active, :communication) do
          def self.find_by!(name:)
            new(name, true, true)
          end
        end
      end
    end

    Dir.mktmpdir do |root|
      Rails = Struct.new(:root).new(root)
      verifier, location, rating_schema = ARGV
      locations = [location]
      if rating_schema
        locations << 'db/addon/wasalx/202701010001_add_wasalx_rating_delivery_window.rb'
        column = Struct.new(:type, :null, :default, :default_function).new(:jsonb, true, nil, nil)
        column.type = :text if rating_schema == 'wrong-type'
        column.null = false if rating_schema == 'required'
        column.default = '{}' if rating_schema == 'default'
        column.default_function = 'jsonb_build_object()' if rating_schema == 'function'
        WasalxRatingRequest = Class.new do
          def self.reset_column_information; end
          define_singleton_method(:columns_hash) { rating_schema == 'missing' ? {} : { 'delivery_window' => column } }
        end
      end
      source = 'synthetic package content'
      files = locations.map do |name|
        installed = File.join(root, name)
        FileUtils.mkdir_p(File.dirname(installed))
        File.write(installed, source)
        File.chmod(0o644, installed)
        { location: name, permission: '644', content: Base64.strict_encode64(source) }
      end
      artifact = File.join(root, 'contrib', 'wasalx.zpm')
      FileUtils.mkdir_p(File.dirname(artifact))
      archive = JSON.generate(name: 'wasalx', version: '0.0.1', files: files)
      File.binwrite(artifact, archive)
      ENV['WASALX_PACKAGE_VERSION'] = '0.0.1'
      ENV['WASALX_PACKAGE_SHA256'] = Digest::SHA256.hexdigest(archive)
      ENV['WASALX_ZPM_PATH'] = artifact
      load verifier
    end
  `;
  const verify = (location: string, ...schema: string[]) =>
    spawnSync("ruby", ["-e", probe, verifier, location, ...schema], { encoding: "utf8", timeout: 10_000 });
  const frontend = verify("app/frontend/shared/fixture.ts");
  assert.ifError(frontend.error);
  assert.equal(frontend.status, 0, frontend.stderr);
  assert.equal(JSON.parse(frontend.stdout).frontend_files, true);

  const backend = verify("app/frontend-placeholder/fixture.ts");
  assert.ifError(backend.error);
  assert.equal(backend.status, 1, backend.stderr);
  assert.match(backend.stderr, /WasalX frontend package files are not registered/u);

  const current = verify("app/frontend/shared/fixture.ts", "nullable");
  assert.ifError(current.error);
  assert.equal(current.status, 0, current.stderr);
  for (const schema of ["missing", "wrong-type", "required", "default", "function"]) {
    const invalid = verify("app/frontend/shared/fixture.ts", schema);
    assert.ifError(invalid.error);
    assert.equal(invalid.status, 1, schema);
    assert.match(invalid.stderr, /WasalX rating delivery storage is unavailable/u);
  }
});

test("the service identity fixture reports the Ruby failure location and filters credentials", async () => {
  const source = (await readFile(path.join(workspace, "tests/zammad-service-identity-integration.rb"), "utf8")).replace(/\r\n/gu, "\n");
  const start = source.lastIndexOf("\nrescue StandardError => error\n");
  const end = source.indexOf("\nensure\n", start);
  assert.ok(start >= 0 && end > start, "The service identity fixture must report runner failures");
  const result = spawnSync("ruby", ["-e", `
    diagnostic_secrets = ['synthetic-diagnostic-token']
    fail_request = -> { eval("raise NoMethodError, 'Invalid response synthetic-diagnostic-token'", binding, 'native-transport.rb', 12) }
    begin
      eval('fail_request.call', binding, 'service-identity-integration.rb', 34)
    ${source.slice(start, end)}
    end
  `], { encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trim(), "NoMethodError: Invalid response [FILTERED] (native-transport.rb:12, service-identity-integration.rb:34)");
});

test("the exact-image gate proves rollback and every compiled Zammad extension surface", async () => {
  const gate = await readFile(path.join(workspace, "tests/zammad-image-browser-compat.test.mjs"), "utf8");
  assert.match(gate, /await installPackage\("Install the browser fixture's predecessor add-on", "zammad-package-predecessor"\);/u);
  assert.match(gate, /await installPackage\("Install WasalX 0\.5\.90", \.\.\.runtimeArgs\(previousService, upgradeDatabase\)\);/u);
  assert.match(
    gate,
    /if \(compatibilityPart === "all" \|\| compatibilityPart === "upgrade"\) \{\s*await rehearseZammadDatabaseUpgrade\(runStep, runRuntimeStep, installPackage\);\s*if \(compatibilityPart === "upgrade"\) return;\s*\}\s*await runRuntimeStep\("Initialize the browser fixture schema",/u,
    "The upgrade shard must finish the rehearsal before returning, and all-mode must continue to the browser fixture",
  );
  assert.match(gate, /if \(compatibilityPart === "native"\) \{\s*await runNativeChecks\([^\n]+\);\s*return;\s*\}[\s\S]*?chromium\.launch/u);
  assert.match(gate, /const installPackage = \(step, \.\.\.args\) => runRuntimeStep\(step, 120_000, \.\.\.args, "wasalx-package-install"\);/u);
  assert.doesNotMatch(gate, /(?:docker|runStep)\([^\n]*"run", "--rm"/u);
  assert.match(gate, /const blockedUpgrade = await rejectedDocker\(\(\) => installPackage\("Attempt upgrade with a referenced attribute", "zammad-package"\)\);/u);
  const installCurrent = gate.indexOf('await installPackage("Upgrade the browser fixture add-on", "zammad-package");');
  const rollbackCurrent = gate.indexOf('await installPackage("Roll back the browser fixture add-on", "zammad-package-rollback");', installCurrent);
  const reinstallCurrent = gate.indexOf('await installPackage("Reinstall the current browser add-on", "zammad-package");', rollbackCurrent);
  assert.ok(installCurrent >= 0 && installCurrent < rollbackCurrent && rollbackCurrent < reinstallCurrent);
  assert.match(
    gate.slice(rollbackCurrent, reinstallCurrent),
    /const rollbackAssignmentOutput = await runStep\("Verify the rolled-back assignment revision", 60_000,[\s\S]*?`\);\s+const rollbackAssignmentProof = JSON\.parse\(rollbackAssignmentOutput\.split\(/u,
    "Await the rollback query before splitting its output",
  );
  assert.match(gate, /assignmentProof[\s\S]*revision\), 2/u);
  assert.match(gate, /rollbackAssignmentProof[\s\S]*revision\), 4/u);
  assert.match(gate, /routing_assignment_revision[\s\S]*revision\), 1/u);
  assert.match(gate, /prepare-zammad-compatibility-artifacts\.mjs/u);

  assert.match(gate, /name: "Reply on WhatsApp"/u);
  assert.match(gate, /name: "WasalX operations"/u);
  assert.match(gate, /getByRole\("region", \{ name: "Riyadh Operations" \}\)/u);
  assert.match(gate, /for \(const width of \[820, 390\]\)/u);
  assert.match(gate, /page\.setViewportSize\(\{ width, height: 844 \}\)/u);
  assert.match(gate, /page\.setViewportSize\(\{ width: 1440, height: 1000 \}\)/u);
  assert.match(gate, /articleBubble\.getByRole\("button", \{ name: "Reply on WhatsApp" \}\)/u);
  assert.match(gate, /compiledPlugins: \{ workspaceRoute: true, ticketSidebar: true, ticketArticleAction: true \}/u);
  assert.match(gate, /postmaster_routing_jobs_in_transaction: postmaster_routing_jobs_in_transaction/u);
  assert.match(gate, /postmaster_routing_jobs_rolled_back: postmaster_routing_jobs_rolled_back/u);
  assert.match(gate, /postmaster_pending_marker_rolled_back: postmaster_pending_marker_rolled_back/u);
  assert.match(gate, /committed_job\.payload_object\.perform/u);
  assert.match(gate, /routing_jobs_after_success: routing_jobs_after_success/u);
  assert.match(gate, /Service::Ticket::Article::Type::WasalxGroupMessage::Deliver\.execute/u);
  assert.equal(gate.match(/EventBuffer\.list\('transaction'\)\.empty\?/gu)?.length, 2);
  assert.match(gate, /assert\.equal\(seeded\.routing_event_buffer_empty, true\)/u);
  assert.match(gate, /assert\.equal\(seeded\.delivery_event_buffer_empty, true\)/u);
});

test("proprietary preflight preserves the add-on integration route", async () => {
 const internalControllerSource=await readFile(path.join(workspace,"services/control-api/src/zammad-internal.controller.ts"),"utf8");
  assert.match(internalControllerSource, /@Get\("outbound\/preflight"\)/);
});
