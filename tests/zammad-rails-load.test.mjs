import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { budget } from "./helpers/test-budget.mjs";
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

test("runtime bootstrap binds valid OIDC subjects, ignores blank legacy subjects, and fails closed on invalid or missing fresh subjects", budget(import.meta.url, "runtime bootstrap binds valid OIDC subjects, ignores blank legacy subjects, and fails closed on invalid or missing fresh subjects"), () => {
  const bootstrap = fileURLToPath(new URL("../infra/docker/full/zammad/bootstrap-runtime.rb", import.meta.url));
  const harness = `
    require 'fileutils'
    require 'json'
    require 'pathname'
    require 'tmpdir'

    FRESH_DB = ENV.fetch('BOOTSTRAP_TEST_FRESH_DB', 'false') == 'true'
    SETTINGS = {
      'system_init_done' => !FRESH_DB,
      'product_name' => 'WasalX Support',
      'user_create_account' => false,
      'http_type' => 'https',
      'fqdn' => 'support.example.test',
      'auth_third_party_auto_link_at_inital_login' => false,
      'auth_third_party_linking_notification' => false,
    }
    BINDINGS = []
    TOKENS = []
    STATE = { fresh_provisioned: nil, in_transaction: false }

    class IndifferentHash < Hash
      def to_h = self
      def with_indifferent_access = self
    end

    def Time.current = Time.now.utc

    module TZInfo
      InvalidTimezoneIdentifier = Class.new(StandardError)
      class Timezone
        def self.get(identifier)
          raise InvalidTimezoneIdentifier unless identifier == 'Asia/Riyadh'
        end
      end
    end

    module Wasalx
      class ServiceIdentity
        def self.handover_evidence? = false
        def self.legacy_bootstrap_allowed! = true
        def self.provision_fresh!(owner:, subject:, email:, secrets:)
          STATE[:fresh_provisioned] = {
            owner_id: owner.id,
            subject: subject,
            email: email,
            secret_keys: secrets.keys.sort,
            transactional: STATE[:in_transaction],
          }
        end
      end
    end

    class Transaction
      def self.execute
        STATE[:in_transaction] = true
        yield
      ensure
        STATE[:in_transaction] = false
      end
    end

    class User
      attr_reader :id, :email, :login, :verified
      def initialize(id:, email:)
        @id = id
        @email = email
        @login = email
        @verified = true
      end
      def self.owner = @owner ||= new(id: 1, email: ENV.fetch('WASALX_ZAMMAD_BOOTSTRAP_EMAIL'))
      def self.find_by(email:)
        email == owner.email ? owner : nil
      end
      def active? = true
      def permissions?(name) = %w[admin ticket.agent].include?(name)
      def lock! = self
      def reload = self
      def update!(attrs)
        @login = attrs[:login] if attrs.key?(:login)
        @email = attrs[:email] if attrs.key?(:email)
        @verified = attrs[:verified] if attrs.key?(:verified)
        self
      end
    end

    class Auth
      def initialize(_login, _password, only_verify_password: false) = nil
      def valid! = true
    end

    class UserInfo
      class << self
        attr_accessor :current_user_id
      end
    end

    class Setting
      def self.find_by!(name:)
        value = SETTINGS.fetch(name)
        Struct.new(:state_current).new(IndifferentHash[value: value])
      end
      def self.exists?(name:) = SETTINGS.key?(name)
      def self.get(name) = SETTINGS.fetch(name)
      def self.set(name, value)
        SETTINGS[name] = value
      end
    end

    class AuthorizationRecord
      attr_reader :user_id, :provider, :uid, :username
      def initialize(user_id:, provider:, uid:, username:)
        @user_id = user_id
        @provider = provider
        @uid = uid
        @username = username
      end
      def to_h = { user_id: @user_id, provider: @provider, uid: @uid, username: @username }
    end

    class AuthorizationRelation
      def initialize(records) = @records = records
      def lock = self
      def to_a = @records.dup
      def where = self
      def not(uid:) = AuthorizationRelation.new(@records.reject { |record| record.uid == uid })
      def exists? = !@records.empty?
    end

    class Authorization
      def self.transaction = yield
      def self.where(filters)
        AuthorizationRelation.new(BINDINGS.select do |record|
          filters.all? { |key, value| record.public_send(key) == value }
        end)
      end
      def self.create!(user:, provider:, uid:, username:)
        record = AuthorizationRecord.new(user_id: user.id, provider: provider, uid: uid, username: username)
        BINDINGS << record
        record
      end
      def self.find_by!(provider:, uid:)
        BINDINGS.find { |record| record.provider == provider && record.uid == uid } || raise('missing authorization')
      end
    end

    class Token
      attr_accessor :action, :persistent, :user_id, :name, :token, :preferences, :expires_at
      def self.find_by(**filters)
        TOKENS.find { |entry| filters.all? { |key, value| entry.public_send(key) == value } }
      end
      def self.find_or_initialize_by(**filters)
        find_by(**filters) || new.tap { |entry| filters.each { |key, value| entry.public_send(:"#{key}=", value) } }
      end
      def save!
        TOKENS << self unless TOKENS.include?(self)
        true
      end
      def update_columns(token:, updated_at: nil)
        @token = token
        true
      end
    end

    class Rails
      def self.root = Pathname.new(Dir.pwd)
      def self.cache = self
      def self.clear = nil
    end

    class AutoWizard
      def self.setup = true
    end

    if (raw_key = ENV.delete('BOOTSTRAP_TEST_RAW_ENV_KEY'))
      ENV[raw_key] = [ENV.delete('BOOTSTRAP_TEST_RAW_ENV_HEX')].pack('H*')
    end

    Dir.mktmpdir do |root|
      Dir.chdir(root) do
        FileUtils.mkdir_p('lib/wasalx')
        File.write('lib/wasalx/bootstrap_settings.rb', "module Wasalx; module BootstrapSettings; def self.apply!; end; end; end\\n")
        load ARGV.fetch(0)
        puts JSON.generate(bindings: BINDINGS.map(&:to_h), fresh_provisioned: STATE[:fresh_provisioned])
      end
    end
  `;
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:WASALX_|ZAMMAD_|BOOTSTRAP_TEST_)/iu.test(key)));
  Object.assign(baseEnv, {
    WASALX_ZAMMAD_BOOTSTRAP_EMAIL: "operator@example.test",
    WASALX_ZAMMAD_BOOTSTRAP_NAME: "Fixture Operator",
    WASALX_ZAMMAD_BOOTSTRAP_PASSWORD: "synthetic-owner-password",
    WASALX_ZAMMAD_DISPLAY_TIMEZONE: "Asia/Riyadh",
    ZAMMAD_SERVICE_TOKEN: "synthetic-service-token",
    ZAMMAD_PRIVACY_TOKEN: "synthetic-privacy-token",
    ZAMMAD_HTTP_TYPE: "https",
    ZAMMAD_FQDN: "support.example.test",
    AUTOWIZARD_RELATIVE_PATH: "auto_wizard.json",
  });

  const runCase = (overrides) => {
    const env = { ...baseEnv };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const result = spawnSync("ruby", ["-e", harness, bootstrap], { env, encoding: "utf8", windowsHide: true });
    assert.ifError(result.error);
    return result;
  };

  for (const blankSubject of [undefined, ""]) {
    const legacy = runCase({
      BOOTSTRAP_TEST_FRESH_DB: "false",
      WASALX_SERVICE_IDENTITY_MODE: "",
      WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT: blankSubject,
    });
    assert.equal(legacy.status, 0, legacy.stderr);
    const lines = legacy.stdout.trim().split(/\r?\n/u);
    assert.equal(lines[0], "WASALX_ZAMMAD_BOOTSTRAP_OK");
    assert.deepEqual(JSON.parse(lines[1]), { bindings: [], fresh_provisioned: null });

    const freshMissing = runCase({
      BOOTSTRAP_TEST_FRESH_DB: "true",
      WASALX_SERVICE_IDENTITY_MODE: "fresh",
      WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT: blankSubject,
    });
    assert.equal(freshMissing.status, 1, freshMissing.stderr);
    assert.equal(freshMissing.stderr.trim(), "WASALX_ZAMMAD_BOOTSTRAP_FRESH_OWNER_SUBJECT_MISSING");
  }

  for (const subject of ["10000000-0000-4000-8000-000000000001", "s".repeat(250)]) {
    const legacyBound = runCase({
      BOOTSTRAP_TEST_FRESH_DB: "false",
      WASALX_SERVICE_IDENTITY_MODE: "",
      WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT: subject,
    });
    assert.equal(legacyBound.status, 0, legacyBound.stderr);
    const legacyLines = legacyBound.stdout.trim().split(/\r?\n/u);
    assert.equal(legacyLines[0], "WASALX_ZAMMAD_BOOTSTRAP_OK");
    assert.deepEqual(JSON.parse(legacyLines[1]), {
      bindings: [{ user_id: 1, provider: "openid_connect", uid: subject, username: subject }],
      fresh_provisioned: null,
    });
  }

  const freshSubject = "10000000-0000-4000-8000-000000000002";
  const freshBound = runCase({
    BOOTSTRAP_TEST_FRESH_DB: "true",
    WASALX_SERVICE_IDENTITY_MODE: "fresh",
    WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT: freshSubject,
  });
  assert.equal(freshBound.status, 0, freshBound.stderr);
  const freshLines = freshBound.stdout.trim().split(/\r?\n/u);
  assert.equal(freshLines[0], "WASALX_ZAMMAD_BOOTSTRAP_OK");
  assert.deepEqual(JSON.parse(freshLines[1]), {
    bindings: [{ user_id: 1, provider: "openid_connect", uid: freshSubject, username: freshSubject }],
    fresh_provisioned: {
      owner_id: 1,
      subject: freshSubject,
      email: "operator@example.test",
      secret_keys: ["privacy", "runtime"],
      transactional: true,
    },
  });

  const invalidSubjects = [
    "   ",
    "\t",
    " owner-subject",
    "owner-subject ",
    "\u00A0subject",
    "subject\u00A0",
    "\u3000",
    "\u2003",
    "owner\x07subject",
    "owner\nsubject",
    "owner\rsubject",
    "owner\u200bsubject",
    "sub\u2028ject",
    "sub\u2029ject",
    "a".repeat(251),
  ];

  for (const mode of [
    { label: "legacy", BOOTSTRAP_TEST_FRESH_DB: "false", WASALX_SERVICE_IDENTITY_MODE: "" },
    { label: "fresh", BOOTSTRAP_TEST_FRESH_DB: "true", WASALX_SERVICE_IDENTITY_MODE: "fresh" },
  ]) {
    for (const invalidSubject of invalidSubjects) {
      const invalid = runCase({
        BOOTSTRAP_TEST_FRESH_DB: mode.BOOTSTRAP_TEST_FRESH_DB,
        WASALX_SERVICE_IDENTITY_MODE: mode.WASALX_SERVICE_IDENTITY_MODE,
        WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT: invalidSubject,
      });
      assert.equal(invalid.status, 1, `expected ${mode.label}-mode rejection for ${JSON.stringify(invalidSubject)}`);
      assert.equal(invalid.stderr.trim(), "WASALX_ZAMMAD_BOOTSTRAP_CONFIGURATION_INVALID:WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT");
    }

    for (const rawCase of [
      { label: "invalid UTF-8 under UTF-8 locale", env: { LC_ALL: undefined, LC_CTYPE: undefined, LANG: "C.UTF-8" }, hex: "6162ff6364" },
      { label: "invalid UTF-8 under C locale", env: { LC_ALL: "C", LC_CTYPE: undefined, LANG: "C" }, hex: "6162ff6364" },
      { label: "leading NBSP under C locale", env: { LC_ALL: "C", LC_CTYPE: undefined, LANG: "C" }, hex: "c2a07375626a656374" },
      { label: "line separator under C locale", env: { LC_ALL: "C", LC_CTYPE: undefined, LANG: "C" }, hex: "737562e280a86a656374" },
    ]) {
      const invalid = runCase({
        ...rawCase.env,
        BOOTSTRAP_TEST_FRESH_DB: mode.BOOTSTRAP_TEST_FRESH_DB,
        WASALX_SERVICE_IDENTITY_MODE: mode.WASALX_SERVICE_IDENTITY_MODE,
        BOOTSTRAP_TEST_RAW_ENV_KEY: "WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT",
        BOOTSTRAP_TEST_RAW_ENV_HEX: rawCase.hex,
      });
      assert.equal(invalid.status, 1, `expected ${mode.label}-mode rejection for ${rawCase.label}`);
      assert.equal(
        invalid.stderr.trim(),
        "WASALX_ZAMMAD_BOOTSTRAP_CONFIGURATION_INVALID:WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT",
        `expected named configuration error for ${mode.label}-mode ${rawCase.label}, got: ${invalid.stderr}`,
      );
    }

    const cLocaleNonAscii = runCase({
      LC_ALL: "C",
      LC_CTYPE: undefined,
      LANG: "C",
      BOOTSTRAP_TEST_FRESH_DB: mode.BOOTSTRAP_TEST_FRESH_DB,
      WASALX_SERVICE_IDENTITY_MODE: mode.WASALX_SERVICE_IDENTITY_MODE,
      WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT: "owner-caf\u00e9",
    });
    assert.equal(cLocaleNonAscii.status, 0, `expected ${mode.label}-mode C-locale valid UTF-8 subject to succeed, got: ${cLocaleNonAscii.stderr}`);
    const cLocaleLines = cLocaleNonAscii.stdout.trim().split(/\r?\n/u);
    assert.equal(cLocaleLines[0], "WASALX_ZAMMAD_BOOTSTRAP_OK");
    assert.deepEqual(JSON.parse(cLocaleLines[1]).bindings, [
      { user_id: 1, provider: "openid_connect", uid: "owner-caf\u00e9", username: "owner-caf\u00e9" },
    ]);
  }

  const invalidEmailUtf8 = runCase({
    LC_ALL: undefined,
    LC_CTYPE: undefined,
    LANG: "C.UTF-8",
    BOOTSTRAP_TEST_FRESH_DB: "false",
    WASALX_SERVICE_IDENTITY_MODE: "",
    WASALX_ZAMMAD_BOOTSTRAP_OIDC_SUBJECT: "",
    BOOTSTRAP_TEST_RAW_ENV_KEY: "WASALX_ZAMMAD_BOOTSTRAP_EMAIL",
    BOOTSTRAP_TEST_RAW_ENV_HEX: "6162ff6364",
  });
  assert.equal(invalidEmailUtf8.status, 1, "expected rejection for invalid UTF-8 email");
  assert.equal(
    invalidEmailUtf8.stderr.trim(),
    "WASALX_ZAMMAD_BOOTSTRAP_CONFIGURATION_INVALID:WASALX_ZAMMAD_BOOTSTRAP_EMAIL",
    `expected named configuration error for invalid UTF-8 email, got: ${invalidEmailUtf8.stderr}`,
  );
});
