import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:net";
import { after, before, test } from "node:test";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { pollFor } from "./support/poll-for.mjs";
import appFirstLoadJsBudget from "./app-first-load-js-budget.json" with { type: "json" };

let port;
let server;
let serverError = "";
let serverExit;
const origin = () => `http://127.0.0.1:${port}`;

before(async () => {
  port = await freePort();
  server = spawn(process.execPath, ["node_modules/vinext/dist/cli.js", "start", "-p", String(port)], {
    cwd: new URL("../", import.meta.url),
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PORTAL_DATA_BACKEND: "fixture",
      PORTAL_FIXTURE_ROLE: "tenant_owner",
      WRANGLER_LOG_PATH: ".wrangler/test.log",
    },
  });
  server.stdout.on("data", (chunk) => { serverError += String(chunk); });
  server.stderr.on("data", (chunk) => { serverError += String(chunk); });
  server.once("exit", (code, signal) => { serverExit = { code, signal }; });
  try {
    await pollFor(async () => {
      if (serverExit) throw new Error(`Test server exited before readiness (${JSON.stringify(serverExit)}).`);
      try { return (await fetch(`${origin()}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; }
      catch (error) { if (error instanceof Error) serverError += `\n${error.message}`; return false; }
    }, "Test server did not become ready", 60_000, 250);
  } catch (error) { throw new Error("Test server readiness failed. " + serverError, { cause: error }); }
});

after(() => { server?.kill("SIGTERM"); });

async function render(path = "/app") { return fetch(`${origin()}${path}`, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(10_000) }); }

async function freePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.listen(0, "127.0.0.1", resolve).once("error", reject));
  const address = listener.address(); assert.ok(address && typeof address === "object");
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

test("server-renders the WasalX operational portal", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);
  const html = await response.text();
  assert.match(html, /<title>Home · WasalX<\/title>/i);
  assert.doesNotMatch(html, /WasalX · WasalX/i);
  assert.match(html, /<h1[^>]*>Home<\/h1>/);
  assert.match(html, /Northstar Services/);
  assert.match(html, /href="\/app\?view=library"/);
  // Home counts what needs a person in the navigation and lists the first of it in words.
  const [, attention] = html.match(/aria-label="Home, (\d+) needs? attention"/) ?? [];
  assert.ok(Number(attention) > 3, "the fixture has more to do than Home lists at first");
  assert.match(html, new RegExp(`See all (?:<!-- -->)?${attention}\\b`, "u"));
  assert.match(html, /Returns desk\u2069 is disconnected/u);
  assert.match(html, /Was this reply sent\?/);
  assert.match(html, /A reply was not sent/);
  assert.doesNotMatch(html, /Your site is taking shape|react-loading-skeleton/);
});

test("includes semantic navigation without promotional social images", async () => {
  const html = await (await render()).text();
  assert.doesNotMatch(html, /wasalx-social\.png/);
  assert.match(html, /aria-label="Main navigation"/);
  assert.match(html, /title="Your account"/);
});

test("rules sample keeps an explicit accessible label with prefilled text", async () => {
  const html = await (await render("/app?view=rules")).text();
  assert.match(html, /<label for="rule-test-sample">/);
  assert.match(html, /<span id="rule-test-sample-label">Message<\/span>/);
  assert.match(html, /<textarea[^>]*id="rule-test-sample"[^>]*aria-labelledby="rule-test-sample-label"[^>]*>[^<]+<\/textarea>/);
});

test("audit scope cannot change before hydration", async () => {
  const html = await (await render("/app?view=audit")).text();
  assert.match(html, /<select\b[^>]*\sdisabled=""[^>]*><option value="exclude"/u);
});

test("public and app pages serve the WX browser icon with a purple X", async () => {
  for (const path of ["/", "/app"]) {
    const html = await (await render(path)).text();
    const link = html.match(/<link\b(?=[^>]*rel="icon")(?=[^>]*href="([^"]+)")[^>]*>/u);
    assert.ok(link, `${path} has a browser icon`);
    assert.equal(link[1], "/favicon.svg?v=wx-1");
    const icon = await fetch(new URL(link[1], origin()), { signal: AbortSignal.timeout(10_000) });
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get("content-type"), /image\/svg\+xml/u);
    const svg = await icon.text();
    assert.match(svg, /aria-label="W"/u);
    assert.match(svg, /aria-label="X"[^>]+fill="#6557d8"/u);
    assert.doesNotMatch(svg, /<script|<image|<text|<foreignObject/u);
  }
});

test("server-renders the public product landing page", async () => {
  const response = await render("/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /One shared inbox for your team · WasalX/iu);
  assert.match(html, /All your conversations/iu);
  assert.match(html, /Your team’s workspace/iu);
  assert.match(html, /Request #4821/iu);
  assert.match(html, /Handed over by bot/iu);
  assert.match(html, /mailto:contact@example\.invalid/u);
  assert.match(html, /Customer support/u);
  assert.match(html, /Technical support/u);
  assert.match(html, /href="\/auth\/login\?return_to=\/app"/u);
});

test("unknown and inherited invitation states render the safe failure page", async () => {
  for (const state of ["unknown", "constructor", "__proto__"]) {
    const response = await render(`/invitations/result?state=${state}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /We couldn.t complete the invitation/u);
    assert.match(html, /Reopen the original invitation link/u);
    assert.match(html, /noindex/u);
    assert.match(html, /no-referrer/u);
  }
});

test("legacy tenant deep links redirect to the route-backed console", async () => {
  const response = await fetch(`${origin()}/?view=connections&connection=connection-1`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "/app?view=connections&connection=connection-1");
});

function assertAppFirstLoadJsBudget({ gzip, brotli }, limits = appFirstLoadJsBudget, what = "/app first-load JS") {
  for (const [encoding, size] of Object.entries({ gzip, brotli })) {
    const budget = limits[encoding];
    assert.ok(Number.isSafeInteger(budget) && budget > 0, `Invalid ${encoding} byte limit in app-first-load-js-budget.json`);
    assert.ok(size <= budget, `${what} ${encoding} is ${size} B, over the ${budget} B budget`);
  }
}

test("allows /app first-load JS at the budget and rejects either encoding one byte over", () => {
  assertAppFirstLoadJsBudget(appFirstLoadJsBudget);
  for (const encoding of ["gzip", "brotli"]) {
    const budget = appFirstLoadJsBudget[encoding];
    const size = budget + 1;
    assert.throws(() => assertAppFirstLoadJsBudget({ ...appFirstLoadJsBudget, [encoding]: size }), {
      code: "ERR_ASSERTION",
      message: `/app first-load JS ${encoding} is ${size} B, over the ${budget} B budget`,
    });
  }
});

// The build id is the Git source tree (next.config.ts), so it changes with every commit, even docs-only
// ones. It reaches client bytes only as the RSC compatibility id derived from it
// (patches/vinext@1.0.0-beta.5.patch) and as the content hashes in client file names, which change
// when a chunk embeds or imports that id. Swap both for same-length stand-ins, so the compressed size
// measures code and not the tree hash (#1459). Each file's stand-in hashes its stem and its content
// with every build-id string fixed: it is stable across build ids and distinct per file, because
// identical stand-ins would compress better than the distinct names users download.
const standIn = (seed, length, encoding) => createHash("sha256").update(`wasalx-budget:${seed}`).digest(encoding).slice(0, length);
const rscCompatibilityId = (buildId) => createHash("sha256").update(`vinext-rsc-compatibility:${buildId}`).digest("hex").slice(0, 32);
const swapAll = (text, swaps) => swaps.reduce((out, [from, to]) => out.replaceAll(from, to), text);

function withoutBuildId(clientFiles, buildId) {
  const compatibilityId = rscCompatibilityId(buildId);
  const texts = new Map([...clientFiles].map(([file, body]) => [file, body.toString("latin1")]));
  assert.ok([...texts.values()].some((text) => text.includes(compatibilityId)), "the RSC compatibility id derived from the build id is in the client build");
  const names = [...texts.keys()].flatMap((file) => {
    const name = /(?:^|\/)(([^/]+)-[\w-]{8}\.(js|css))$/u.exec(file);
    return name ? [{ file, name: name[1], stem: name[2], ext: name[3] }] : [];
  });
  const fixed = [[compatibilityId, "0".repeat(32)], ...names.map(({ name, stem, ext }) => [name, `${stem}-${"0".repeat(8)}.${ext}`])];
  const swaps = [[compatibilityId, standIn("rsc-compatibility-id", 32, "hex")], ...names.map(({ file, name, stem, ext }) =>
    [name, `${stem}-${standIn(`${stem}\0${swapAll(texts.get(file), fixed)}`, 8, "base64url")}.${ext}`])];
  const originals = new Map(swaps.map(([from, to]) => [to, from]));
  for (const [from, to] of swaps) assert.equal(originals.get(to), from, `${from} and ${originals.get(to)} map to the same stand-in ${to}`);
  return new Map([...texts].map(([file, text]) => [file, Buffer.from(swapAll(text, swaps), "latin1")]));
}

function measureFirstLoadJs(bodies) {
  const size = { raw: 0, gzip: 0, brotli: 0 };
  for (const body of bodies) {
    size.raw += body.length;
    size.gzip += gzipSync(body, { level: 9 }).length;
    size.brotli += brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  }
  return size;
}

test("measures /app first-load JS the same for any build id and still counts code growth (#1459)", () => {
  const build = (buildId, { code = "", sameIndexes = false } = {}) => {
    const name = (stem, part = "") => `${stem}-${createHash("sha256").update(`${stem}${part}:${buildId}`).digest("base64url").slice(0, 8)}.js`;
    const [app, indexA, indexB, busting] = [name("WasalXApp"), name("index", "a"), name("index", "b"), name("app-rsc-cache-busting")];
    const clientFiles = new Map(Object.entries({
      [app]: `import{a as e}from"./${indexA}";import{b as n}from"./${indexB}";import{c as t}from"./${busting}";export function App(){return e(t)+n()}${code}`,
      [indexA]: `const e=()=>import("./${app}");export{e as a};`.repeat(20),
      [indexB]: sameIndexes ? `const e=()=>import("./${app}");export{e as a};`.repeat(20) : `const b=()=>"index b";export{b};`,
      [busting]: `const c="${rscCompatibilityId(buildId)}";export{c};`,
    }).map(([file, text]) => [`/_next/static/chunks/${file}`, Buffer.from(text)]));
    const bodies = [...withoutBuildId(clientFiles, buildId).values()];
    return { size: measureFirstLoadJs(bodies), indexes: new Set(bodies[0].toString().match(/index-[\w-]{8}\.js/gu)) };
  };
  const before = build("a".repeat(40));
  assert.equal(before.indexes.size, 2, "chunks that share a stem keep distinct stand-ins");
  assert.deepEqual(build("b".repeat(40)), before);
  assert.deepEqual(build("0123456789abcdef0123456789abcdef01234567"), before);
  const grown = build("b".repeat(40), { code: "function grown(){return Math.random().toString(36)}" }).size;
  for (const encoding of ["raw", "gzip", "brotli"]) assert.ok(grown[encoding] > before.size[encoding], `${encoding} counts code growth`);
  assert.throws(() => build("a".repeat(40), { sameIndexes: true }), { code: "ERR_ASSERTION", message: /map to the same stand-in/u });
});

test("serves first-load scripts and styles compressed", async () => {
  const html = await (await render()).text();
  const assets = [...new Set(html.match(/\/_next\/static\/[^"\\ ]+\.(?:js|css)/gu))];
  assert.ok(assets.some((path) => path.endsWith(".css")) && assets.some((path) => path.endsWith(".js")));
  for (const path of assets) {
    const response = await fetch(`${origin()}${path}`, { headers: { "accept-encoding": "br" } });
    const size = (await response.arrayBuffer()).byteLength;
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("cache-control") ?? "", /immutable/u, path);
    if (size >= 4_096) assert.equal(response.headers.get("content-encoding"), "br", path);
  }
});

test("keeps the built /app first-load JavaScript within budget (#183)", async (t) => {
  const html = await (await render()).text();
  const dist = new URL("../dist/", import.meta.url);
  const manifest = (await import(new URL("server/__vite_rsc_assets_manifest.js", dist).href)).default;
  // Client references /app renders are the manifest ids present in its server-rendered payload.
  const refs = Object.entries(manifest.clientReferenceDeps).filter(([id]) => html.includes(id));
  assert.ok(refs.some(([, deps]) => /\/WasalXApp-[^/]*\.js$/u.test(deps.js[0])), "the /app shell reference is rendered");
  const files = new Set([...manifest.clientEntryDeps.js, ...refs.flatMap(([, deps]) => deps.js)]);
  const client = new URL("client/", dist);
  const paths = (await readdir(client, { recursive: true })).filter((path) => /\.(?:js|css)$/u.test(path));
  const clientFiles = new Map(await Promise.all(paths.map(async (path) => [`/${path}`, await readFile(new URL(path, client))])));
  const buildId = (await readFile(new URL("server/BUILD_ID", dist), "utf8")).trim();
  const neutral = withoutBuildId(clientFiles, buildId);
  const measured = (bodies) => [...files].map((file) => { assert.ok(bodies.has(file), `${file} is in the client build`); return bodies.get(file); });
  // The page loads one language's text as its own script. It has its own limit, so text cannot hide code growth or grow unseen.
  const isText = (file) => /\/(?:English|Arabic)Provider-[^/]*\.js$/u.test(file);
  const text = [...files].filter(isText);
  assert.equal(text.length, 1, "the page loads the text of one language only");
  assertAppFirstLoadJsBudget(measureFirstLoadJs(text.map((file) => neutral.get(file))), appFirstLoadJsBudget.messages, "/app first-load messages");
  assert.doesNotMatch(html, /tenant\.boundary\.error\.heading/u, "the page response does not repeat the text");
  text.forEach((file) => files.delete(file));
  const { raw, gzip, brotli } = measureFirstLoadJs(measured(neutral));
  const asBuilt = measureFirstLoadJs(measured(clientFiles));
  t.diagnostic(`/app first-load JS: ${JSON.stringify({
    references: refs.length, files: files.size, raw, gzip, brotli, asBuilt: { gzip: asBuilt.gzip, brotli: asBuilt.brotli }, budgetBytes: appFirstLoadJsBudget,
  })}`);
  assertAppFirstLoadJsBudget({ gzip, brotli });
});

test("leaves route handlers out of the page graph every page downloads", async () => {
  const client = new URL("../dist/client/", import.meta.url);
  const paths = (await readdir(client, { recursive: true })).filter((path) => path.endsWith(".js"));
  const bodies = await Promise.all(paths.map((path) => readFile(new URL(path, client), "utf8")));
  assert.ok(bodies.some((body) => body.includes("page:/app")), "the page graph is in the client build");
  assert.deepEqual(paths.filter((_, index) => bodies[index].includes("route-handler:/")), []);
});
