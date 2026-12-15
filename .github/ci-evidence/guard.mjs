// Unit isolation guard and full-file wall-time receipt. The unit shard runner
// preloads this module into each test file process (the Node test runner's
// child-v8 context) and names the receipt in NATIVE_UNIT_GUARD. The variable is
// removed at once, so runners that a test launches stay unguarded and cannot
// write this shard's receipt.
import { appendFileSync } from "node:fs";
import net from "node:net";
import { relative } from "node:path";
import { performance } from "node:perf_hooks";

const receipt = process.env.NATIVE_UNIT_GUARD;
if (receipt !== undefined && process.env.NODE_TEST_CONTEXT === "child-v8") {
  delete process.env.NATIVE_UNIT_GUARD;
  install(receipt);
}

// Loopback names and addresses only. Any other host, including one that a
// custom lookup cannot prove resolves to loopback, is outside the unit layer.
export function isLoopback(host) {
  if (host === undefined || host === null || host === "") return true;
  const name = String(host)
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (net.isIPv4(name)) return name.split(".")[0] === "127";
  if (!net.isIPv6(name)) return false;
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(name);
  if (mapped) return mapped[1].split(".")[0] === "127";
  return /^(?:0{0,4}:){7}0{0,3}1$|^::(?:0{0,4}:){0,5}0{0,3}1$/u.test(name);
}

function blocked(target) {
  const error = new Error(
    "Unit isolation blocked an outbound connection to " +
      target +
      "; unit tests use loopback fakes only",
  );
  error.code = "ERR_UNIT_ISOLATION";
  return error;
}

// Socket#connect receives (options[, listener]), (port[, host][, listener]),
// (path[, listener]) or the array that net.connect normalizes them into.
function destination(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === "object") {
    if (first.path !== undefined && first.path !== null) return null;
    return { host: first.host, port: first.port, options: first };
  }
  if (typeof first === "string" && !/^\s*\d+\s*$/u.test(first)) return null;
  return {
    host: typeof args[1] === "string" ? args[1] : undefined,
    port: first,
  };
}

export function install(path, report = (line) => appendFileSync(path, line)) {
  const violations = [];
  const fail = (target) => {
    const error = blocked(target);
    violations.push(error.message);
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
    return error;
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const target = destination(args);
    if (target && !isLoopback(target.host)) {
      const { options } = target;
      const name = String(target.host) + ":" + String(target.port);
      // A custom lookup (such as a fake DNS answer) may map a name to
      // loopback. Check every address it returns before any socket opens.
      if (
        options &&
        typeof options.lookup === "function" &&
        !net.isIP(String(target.host))
      ) {
        const lookup = options.lookup;
        const guarded = { ...options };
        guarded.lookup = (host, lookupOptions, callback) =>
          lookup(host, lookupOptions, (error, address, family) => {
            if (error) return callback(error);
            const addresses = Array.isArray(address)
              ? address.map((entry) => entry.address)
              : [address];
            if (!addresses.length || !addresses.every(isLoopback))
              return callback(fail(name + " via " + addresses.join(",")));
            return callback(null, address, family);
          });
        const rest = Array.isArray(args[0]) ? args[0].slice(1) : args.slice(1);
        if (Array.isArray(args[0])) {
          const normalized = [guarded, ...rest];
          for (const symbol of Object.getOwnPropertySymbols(args[0]))
            normalized[symbol] = args[0][symbol];
          return connect.call(this, normalized);
        }
        return connect.call(this, guarded, ...rest);
      }
      const error = fail(name);
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return connect.apply(this, args);
  };
  const file = relative(process.cwd(), process.argv[1] ?? "");
  const timeout = testTimeout(process.execArgv);
  process.on("exit", () => {
    if (violations.length) process.exitCode = 1;
    report(
      JSON.stringify({
        file,
        seconds: performance.now() / 1000,
        test_timeout_ms: timeout,
        violations: violations.length,
      }) + "\n",
    );
  });
  return violations;
}

export function testTimeout(execArgv) {
  let value = null;
  for (const [index, arg] of execArgv.entries()) {
    if (arg.startsWith("--test-timeout=")) value = arg.slice(15);
    else if (arg === "--test-timeout") value = execArgv[index + 1];
  }
  return value !== null && /^[1-9]\d*$/u.test(value) ? Number(value) : null;
}
