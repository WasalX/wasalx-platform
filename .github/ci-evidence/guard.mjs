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

// Socket#connect normalizes its arguments with net._normalizeArgs unless it
// receives an array that function already produced (net.connect passes one).
// The guard uses the same function and symbol, so it reads (options[, listener]),
// (port[, host][, listener]) and (path[, listener]) exactly as Node does.
const normalizeArgs = net._normalizeArgs;
const normalizedArgs =
  typeof normalizeArgs === "function"
    ? Object.getOwnPropertySymbols(normalizeArgs([]))[0]
    : undefined;

const receipt = process.env.NATIVE_UNIT_GUARD;
if (receipt !== undefined && process.env.NODE_TEST_CONTEXT === "child-v8") {
  delete process.env.NATIVE_UNIT_GUARD;
  install(receipt);
}

// Loopback addresses only, in the exact form Node's net.isIP accepts: a
// bracketed, padded or otherwise decorated address is not an IP literal to
// Node, so it is not one here either. A name is never trusted by itself: every
// address a lookup answers for it, including for localhost, must pass this check.
export function isLoopback(address) {
  const name = typeof address === "string" ? address : "";
  if (net.isIPv4(name)) return name.split(".")[0] === "127";
  if (!net.isIPv6(name)) return false;
  const lower = name.toLowerCase();
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(lower);
  if (mapped) return mapped[1].split(".")[0] === "127";
  return /^(?:0{0,4}:){7}0{0,3}1$|^::(?:0{0,4}:){0,5}0{0,3}1$/u.test(lower);
}

// Names that may reach the system resolver. Any other name, including a case,
// padding or trailing-dot variant, needs a custom lookup (such as a fake DNS
// answer); without one it is refused before any resolver runs.
function localName(name) {
  return /^(?:[a-z\d-]+\.)*localhost$/u.test(name);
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

export function install(path, report = (line) => appendFileSync(path, line)) {
  const violations = [];
  const fail = (target) => {
    const error = blocked(target);
    violations.push(error.message);
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
    return error;
  };
  if (typeof normalizedArgs !== "symbol")
    throw new Error("Unit isolation needs net._normalizeArgs; none was found");
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const [options, listener] =
      Array.isArray(args[0]) && args[0][normalizedArgs]
        ? args[0]
        : normalizeArgs(args);
    // Node reads every option from this one snapshot, so the values the guard
    // checks are the values the runtime connects with.
    const checked = { ...options };
    const forward = (extra) => {
      const normalized = [{ ...checked, ...extra }, listener];
      normalized[normalizedArgs] = true;
      return connect.call(this, normalized);
    };
    // Node treats any truthy path as a local pipe and ignores host and port.
    if (checked.path) return forward();
    // Node connects to options.host || "localhost": directly when net.isIP
    // accepts that exact string, and through options.lookup or dns.lookup
    // otherwise.
    const host = checked.host || "localhost";
    const name = String(host) + ":" + String(checked.port);
    const refuse = (error) => {
      process.nextTick(() => this.destroy(error));
      return this;
    };
    if (typeof host !== "string") return refuse(fail(name));
    if (net.isIP(host))
      return isLoopback(host) ? forward() : refuse(fail(name));
    // Every other host reaches a lookup, so the guard always supplies one.
    const custom = checked.lookup ?? null;
    if (custom !== null && typeof custom !== "function")
      return refuse(fail(name));
    if (!custom && !localName(host)) return refuse(fail(name));
    return forward({
      lookup: guardLookup(custom ?? dns.lookup, (via) =>
        fail(name + " (" + via + ")"),
      ),
    });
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
