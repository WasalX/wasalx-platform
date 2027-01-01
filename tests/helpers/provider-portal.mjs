import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";
import { after } from "node:test";

// Run the real route, auth, bounded reader and bridge. Only the cookie jar,
// session storage and control API's network response are synthetic.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/headers")
      return {
        url: "data:text/javascript,export const cookies = async () => ({ get: () => ({ value: 'bridge' }) })",
        shortCircuit: true,
      };
    if (specifier === "./portal-session-store.ts")
      return {
        url: "data:text/javascript,export const loadStoredPortalSession = async id => globalThis.providerSessions[id]",
        shortCircuit: true,
      };
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.includes("/packages/") &&
      context.parentURL.endsWith(".ts")
    )
      return next(specifier.slice(0, -3) + ".ts", context);
    if (specifier.startsWith(".") && !/\.[a-z]+$/u.test(specifier))
      return next(specifier + ".ts", context);
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith("/lib/control-plane-data.ts"))
      return {
        format: "module",
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        }).outputText,
        shortCircuit: true,
      };
    return next(url, context);
  },
});
after(() => hooks.deregister());
export const origin = "https://portal.example.test";
export const base = "https://control.example.test";

export function mockProviderPortal(t, admin, upstream) {
  const env = {
    PORTAL_DATA_BACKEND: "control-plane",
    PORTAL_COOKIE_SECURE: "false",
    PORTAL_PUBLIC_ORIGIN: origin,
    CONTROL_API_URL: base,
  };
  const previous = new Map(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  globalThis.providerSessions = { request: admin, bridge: admin };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (endpoint, init) => {
    calls.push({ endpoint, init });
    return upstream();
  });
  t.after(() => {
    delete globalThis.providerSessions;
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  return calls;
}
