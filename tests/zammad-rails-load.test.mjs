import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { railsLoadModel, assertRailsLoadOutput, successMarker, withRailsLoadCleanup } from "../scripts/check-zammad-rails-load.mjs";

const image = "wasalx/rails-load:00000000-0000-4000-8000-000000000001";
const base = `ghcr.io/zammad/zammad@sha256:${"a".repeat(64)}`;

test("cold Rails boot uses the current package and a fresh base schema without workers or compatibility", () => {
  const model = railsLoadModel(image, base);
  assert.deepEqual(Object.keys(model.services).sort(), ["zammad-init", "zammad-load", "zammad-memcached", "zammad-postgresql", "zammad-redis"]);
  assert.equal(model.services["zammad-init"].image, base);
  assert.deepEqual(model.services["zammad-init"].command, ["zammad-init"]);
  const load = model.services["zammad-load"];
  assert.equal(load.image, image);
  assert.deepEqual(load.command, ["bundle", "exec", "rails", "runner", `Rails.application.eager_load!; puts '${successMarker}'`]);
  assert.equal(load.environment.RAILS_ENV, "production");
  assert.equal(Object.hasOwn(load.environment, "ZAMMAD_SAFE_MODE"), false);
});

test("cold Rails fixture has no published ports, external network, host data or provider credentials", () => {
  const model = railsLoadModel(image, base);
  assert.deepEqual(model.networks, { default: { internal: true } });
  assert.deepEqual(Object.keys(model.volumes).sort(), ["zammad-backup", "zammad-storage"]);
  for (const service of Object.values(model.services)) {
    assert.equal(Object.hasOwn(service, "ports"), false);
    assert.equal(service.mem_limit, service.memswap_limit);
    assert.ok(service.cpus > 0 && service.cpus <= 2);
    for (const value of service.volumes ?? []) assert.match(value, /^zammad-(?:storage|backup):/u);
    assert.ok(!Object.keys(service.environment ?? {}).some(key => /META|WAHA|ACCESS_TOKEN|SERVICE_TOKEN|GITHUB|OIDC/iu.test(key)));
  }
  assert.deepEqual(model.services["zammad-postgresql"].tmpfs, ["/var/lib/postgresql/data"]);
  assert.equal(model.services["zammad-load"].environment.WASALX_CONTROL_URL, "http://127.0.0.1:9");
});

test("cold Rails fixture refuses foreign or mutable image references", () => {
  for (const invalid of ["zammad:latest", "wasalx/rails-load:latest", image + ";other"]) {
    assert.throws(() => railsLoadModel(invalid, base));
  }
  for (const invalid of ["ghcr.io/zammad/zammad:latest", "foreign.example/zammad@sha256:" + "a".repeat(64)]) {
    assert.throws(() => railsLoadModel(image, invalid));
  }
});

test("Rails success requires the complete marker emitted after eager loading", () => {
  assertRailsLoadOutput(`booted\n${successMarker}\r\n`);
  for (const output of ["", "booted", successMarker + " extra", "prefix " + successMarker]) {
    assert.throws(() => assertRailsLoadOutput(output));
  }
});

test("build and Rails-load failures each settle once and retain their original failure", async () => {
  for (const phase of ["build", "load"]) {
    const primary = new Error(`${phase} failed`), signals = new EventEmitter(), events = [];
    await assert.rejects(withRailsLoadCleanup({ signals,
      run: async () => { events.push(phase); throw primary; },
      cleanup: async ({ primaryError, remaining }) => {
        events.push("cleanup"); assert.equal(primaryError, primary); assert.ok(remaining() <= 60_000);
      },
    }), error => error === primary);
    assert.deepEqual(events, [phase, "cleanup"]);
    assert.equal(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM"), 0);
  }
});

test("cleanup failure denies success and preserves a simultaneous primary failure", async () => {
  for (const primary of [undefined, new Error("Rails failed")]) {
    const settlement = new Error("owned volume remains");
    await assert.rejects(withRailsLoadCleanup({ signals: new EventEmitter(),
      run: async () => { if (primary) throw primary; }, cleanup: async () => { throw settlement; },
    }), error => primary ? error instanceof AggregateError && error.errors.includes(primary) && error.errors.includes(settlement) : error === settlement);
  }
});

test("INT and TERM abort the active command and bound owned settlement without converting cancellation to success", async () => {
  for (const [signalName, budget] of [["SIGINT", 6000], ["SIGTERM", 2000]]) {
    const signals = new EventEmitter(); let cancelled, settled = 0;
    await assert.rejects(withRailsLoadCleanup({ signals,
      run: signal => new Promise((resolveCommand, reject) => {
        signal.addEventListener("abort", () => { cancelled = signal.aborted; reject(signal.reason); }, { once: true });
        setImmediate(() => signals.emit(signalName));
      }),
      cleanup: async ({ primaryError, remaining }) => {
        settled++; assert.match(primaryError.message, new RegExp(signalName));
        assert.ok(remaining() > 0 && remaining() <= budget);
      },
    }), new RegExp(signalName));
    assert.equal(cancelled, true); assert.equal(settled, 1);
    assert.equal(signals.listenerCount(signalName), 0);
  }
});

test("a signal aborts in-flight settlement and leaves a fresh bounded signal for subsequent cleanup", async () => {
  const signals = new EventEmitter(); let settled = 0;
  await assert.rejects(withRailsLoadCleanup({ signals, run: async () => {},
    cleanup: async ({ signal, remaining }) => {
      const active = signal();
      const pending = new Promise((resolveCommand, reject) => active.addEventListener("abort", () => reject(active.reason), { once: true }));
      setImmediate(() => signals.emit("SIGTERM"));
      await assert.rejects(pending, /SIGTERM/u);
      assert.equal(active.aborted, true); assert.equal(signal().aborted, false);
      assert.ok(remaining() > 0 && remaining() <= 2000);
      settled++;
    },
  }), /SIGTERM/u);
  assert.equal(settled, 1);
});

test("the cold-boot image target unpacks the exact package before optional frontend asset compilation", async () => {
  const dockerfile = await readFile(new URL("../infra/docker/Dockerfile.zammad", import.meta.url), "utf8");
  const source = dockerfile.indexOf(" AS package-source");
  const verify = dockerfile.indexOf("sha256sum --check --strict", source);
  const unpack = dockerfile.indexOf("node /tmp/unpack-zpm.mjs", verify);
  const assets = dockerfile.indexOf("FROM package-source AS package-build", unpack);
  assert.ok(source > 0 && verify > source && unpack > verify && assets > unpack);
  assert.ok(dockerfile.indexOf("pnpm install --frozen-lockfile", assets) > assets);
});

test("Zammad verifies the architecture-specific OpenSSL APK before offline installation", async () => {
  const dockerfile = await readFile(new URL("../infra/docker/Dockerfile.zammad", import.meta.url), "utf8");
  assert.match(dockerfile, /x86_64\) sha256=[a-f0-9]{64}/u);
  assert.match(dockerfile, /aarch64\) sha256=[a-f0-9]{64}/u);
  assert.match(dockerfile, /apk_name="openssl-dev-\$\{OPENSSL_VERSION\}\.apk"/u);
  assert.match(dockerfile, /for apk_entry in APKINDEX\.tar\.gz "\$apk_name"; do/u);
  const fetch = dockerfile.indexOf('--output "$apk_repository/$apk_arch/$apk_entry" "https://apk.cgr.dev/chainguard/$apk_arch/$apk_entry"');
  const verify = dockerfile.indexOf('"$apk_repository/$apk_arch/$apk_name" | sha256sum --check --strict', fetch);
  const install = dockerfile.indexOf('apk --no-network --repositories-file /dev/null --repository "$apk_repository" add --no-cache "openssl-dev=${OPENSSL_VERSION}"', verify);
  assert.ok(fetch > 0 && verify > fetch && install > verify, "install the pinned package by version through the signed local index");
  assert.doesNotMatch(dockerfile, /--allow-untrusted|apk add --no-cache ['"]openssl-dev=/u);
});

test("the Zammad runtime image serves the platform's Arabic font and its licence for the add-on panel", async () => {
  const dockerfile = await readFile(new URL("../infra/docker/Dockerfile.zammad", import.meta.url), "utf8");
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const app = runtime.indexOf("--from=package-build /opt/zammad /opt/zammad");
  // The add-on's @font-face loads /assets/wasalx/NotoSansArabic-Variable.woff2 (wasalx-zammad-addon#90).
  const font = runtime.indexOf("COPY --chown=1000:1000 public/fonts/NotoSansArabic-Variable.woff2 public/fonts/NotoSansArabic-OFL.txt /opt/zammad/public/assets/wasalx/\n");
  assert.ok(app > 0 && font > app);
});

test("runtime bootstrap looks up the Zammad sample customer by its seeded email", async () => {
  const bootstrap = await readFile(new URL("../infra/docker/full/zammad/bootstrap-runtime.rb", import.meta.url), "utf8");
  const email = /^ *sample_customer = User\.find_by\(email: '([^']+)'\)$/mu.exec(bootstrap)?.[1] ?? "";
  assert.doesNotMatch(email, /[@.]example\.test$/iu);
  // Zammad 7.2.3, db/seeds/community_user_resources.rb.
  assert.equal(email, "nicole.braun@zammad.org");
});

test("fresh runtime bootstrap completes sample customer cleanup before marking setup done", async () => {
  const bootstrap = await readFile(new URL("../infra/docker/full/zammad/bootstrap-runtime.rb", import.meta.url), "utf8");
  const fresh = /^run_bootstrap = lambda do\r?\nif fresh_database\r?\n([\s\S]*?)^end$/mu.exec(bootstrap)?.[1];
  assert.ok(fresh, "expected the fresh database guard");
  const positions = [
    "AutoWizard.setup",
    "sample_customer = User.find_by",
    "Ticket.where(customer_id: sample_customer.id).find_each(&:destroy!)",
    "sample_customer.update!(active: false)",
    "Setting.set('system_init_done', true)",
  ].map(step => fresh.indexOf(step));
  assert.ok(positions.every((position, index) => position > (positions[index - 1] ?? -1)),
    "setup must stay pending if sample customer cleanup fails");
});

test("fresh runtime bootstrap rejects invalid display time zones and passes valid ones to Zammad", () => {
  const bootstrap = fileURLToPath(new URL("../infra/docker/full/zammad/bootstrap-runtime.rb", import.meta.url));
  const harness = `
    require 'pathname'
    require 'tmpdir'

    module TZInfo
      InvalidTimezoneIdentifier = Class.new(StandardError)

      class Timezone
        def self.get(identifier)
          raise InvalidTimezoneIdentifier unless identifier == 'Asia/Tokyo'
        end
      end
    end
    module Wasalx
      class ServiceIdentity
        def self.handover_evidence? = false
        def self.legacy_bootstrap_allowed! = true
      end
    end
    class User
      def self.find_by(email:) = new
    end
    class Token
      def self.find_by(action:, token:) = nil
    end
    class Setting
      def self.find_by!(name:) = self
      def self.state_current = self
      def self.to_h = self
      def self.with_indifferent_access = { value: false }
    end
    class Rails
      def self.root = Pathname.new(Dir.pwd)
      def self.cache = self
      def self.clear = nil
    end
    class AutoWizard
      def self.setup
        settings = JSON.parse(File.read(ENV.fetch('AUTOWIZARD_RELATIVE_PATH'))).fetch('Settings')
        puts settings.find { |setting| setting.fetch('name') == 'timezone_default' }.fetch('value')
        exit
      end
    end

    Dir.mktmpdir { |root| Dir.chdir(root) { load ARGV.fetch(0) } }
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:WASALX_|ZAMMAD_)/iu.test(key)));
  Object.assign(env, {
    WASALX_ZAMMAD_BOOTSTRAP_EMAIL: "operator@example.test",
    WASALX_ZAMMAD_BOOTSTRAP_NAME: "Fixture Operator",
    WASALX_ZAMMAD_BOOTSTRAP_PASSWORD: "synthetic-owner-password",
    ZAMMAD_SERVICE_TOKEN: "synthetic-service-token",
    ZAMMAD_PRIVACY_TOKEN: "synthetic-privacy-token",
    ZAMMAD_HTTP_TYPE: "https",
    ZAMMAD_FQDN: "support.example.test",
    AUTOWIZARD_RELATIVE_PATH: "auto_wizard.json",
  });
  for (const configured of ["Asia/Tokyo", undefined, "", "Not/AZone", "+03:00", "Asia/tokyo"]) {
    const result = spawnSync("ruby", ["-e", harness, bootstrap], {
      env: { ...env, WASALX_ZAMMAD_DISPLAY_TIMEZONE: configured }, encoding: "utf8", windowsHide: true,
    });
    assert.ifError(result.error);
    if (configured === "Asia/Tokyo") {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), configured);
    } else {
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.trim(), "WASALX_ZAMMAD_BOOTSTRAP_CONFIGURATION_INVALID:WASALX_ZAMMAD_DISPLAY_TIMEZONE");
    }
  }
});
