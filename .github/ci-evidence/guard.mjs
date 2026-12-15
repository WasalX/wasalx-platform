// Unit isolation guard and full-file wall-time receipt. The unit shard runner
// preloads this module into each test file process (the Node test runner's
// child-v8 context) and names the receipt in NATIVE_UNIT_GUARD. The variable is
// removed at once, so runners that a test launches stay unguarded and cannot
// write this shard's receipt.
import { appendFileSync } from "node:fs";
import dns from "node:dns";
import net from "node:net";
import { relative } from "node:path";
import { performance } from "node:perf_hooks";

const receipt = process.env.NATIVE_UNIT_GUARD;
if (receipt !== undefined && process.env.NODE_TEST_CONTEXT === "child-v8") {
  delete process.env.NATIVE_UNIT_GUARD;
  install(receipt);
}

// Loopback addresses only. A name is never trusted by itself: every address a
// lookup answers for it, including for localhost, must pass this check.
export function isLoopback(address) {
  const name = String(address ?? "")
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
  if (net.isIPv4(name)) return name.split(".")[0] === "127";
  if (!net.isIPv6(name)) return false;
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(name);
  if (mapped) return mapped[1].split(".")[0] === "127";
  return /^(?:0{0,4}:){7}0{0,3}1$|^::(?:0{0,4}:){0,5}0{0,3}1$/u.test(name);
}

// Names that may reach the system resolver. Any other name needs a custom
// lookup (such as a fake DNS answer); without one it is refused before any
// resolver runs.
function localName(name) {
  return name === "localhost" || name.endsWith(".localhost");
}

// Wrap a lookup so that an error passes through and any answer with an address
// other than loopback fails closed before a socket opens.
export function guardLookup(lookup, reject) {
  return (host, options, callback) =>
    lookup(host, options, (error, address, family) => {
      if (error) return callback(error);
      const addresses = Array.isArray(address)
        ? address.map((entry) => entry?.address)
        : [address];
      if (!addresses.length || !addresses.every(isLoopback))
        return callback(reject(host + " via " + addresses.join(",")));
      return callback(null, address, family);
    });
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
    if (!target) return connect.apply(this, args);
    // Socket#connect defaults an absent or empty host to localhost.
    const host =
      String(target.host ?? "")
        .toLowerCase()
        .replace(/^\[(.*)\]$/u, "$1") || "localhost";
    const name = host + ":" + String(target.port);
    const refuse = (error) => {
      process.nextTick(() => this.destroy(error));
      return this;
    };
    if (net.isIP(host))
      return isLoopback(host) ? connect.apply(this, args) : refuse(fail(name));
    const custom =
      typeof target.options?.lookup === "function"
        ? target.options.lookup
        : null;
    if (!custom && !localName(host)) return refuse(fail(name));
    const guarded = {
      ...(target.options ?? { port: target.port, host: target.host }),
      lookup: guardLookup(custom ?? dns.lookup, (via) =>
        fail(name + " (" + via + ")"),
      ),
    };
    if (Array.isArray(args[0])) {
      const normalized = [guarded, ...args[0].slice(1)];
      for (const symbol of Object.getOwnPropertySymbols(args[0]))
        normalized[symbol] = args[0][symbol];
      return connect.call(this, normalized);
    }
    const listener = args.find((arg) => typeof arg === "function");
    return listener
      ? connect.call(this, guarded, listener)
      : connect.call(this, guarded);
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
