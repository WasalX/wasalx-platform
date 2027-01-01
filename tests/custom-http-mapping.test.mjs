import assert from "node:assert/strict";
import test from "node:test";
import {
  getJsonPointer,
  mapInbound,
  mapOutbound,
  MappingError,
  renderTemplate,
} from "../services/connector-worker/dist/packages/connectors/src/custom-http/mapping.js";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";
import { parseCustomProviderDefinition } from "../services/connector-worker/dist/packages/connectors/src/custom-http/schema.js";

function withTargets(...targets) {
  const definition = structuredClone(customHttpPresets.genericRestWebhookChat);
  definition.mappings.outbound = targets.map((target) => ({
    source: "/text",
    target,
    required: true,
  }));
  return definition;
}

test("raw outbound rules cannot write through Object.prototype", () => {
  const key = "customHttpMappingProbe";
  assert.equal(Object.hasOwn(Object.prototype, key), false);
  try {
    const definition = withTargets(`/__proto__/${key}`);
    let error;
    try {
      mapOutbound(definition, { text: "probe" });
    } catch (caught) {
      error = caught;
    }
    assert.equal(Object.hasOwn(Object.prototype, key), false);
    assert.ok(error instanceof MappingError);
  } finally {
    Reflect.deleteProperty(Object.prototype, key);
  }
});

test("schema and raw engine reject reserved segments, including leaves and invalid escapes", () => {
  for (const path of [
    "/__proto__",
    "/nested/__proto__",
    "/constructor/prototype",
    "/a/prototype/b",
    "/bad~2",
    "/bad~",
  ]) {
    const definition = withTargets(path);
    assert.throws(() => parseCustomProviderDefinition(definition));
    assert.throws(() => mapOutbound(definition, { text: {} }), MappingError);
    definition.mappings.outbound = [];
    definition.mappings.inbound = [{ source: path, target: "/text" }];
    assert.throws(() => parseCustomProviderDefinition(definition));
    assert.throws(() => mapInbound(definition, {}), MappingError);
    assert.throws(() => renderTemplate(`{{${path}}}`, {}));
  }
});

test("targets cannot overwrite a leaf or descend into a mapped object in either order", () => {
  for (const targets of [
    ["/item", "/item"],
    ["/item", "/item/detail"],
    ["/item/detail", "/item"],
    ["/a~1b/data", "/a~1b/data/more"],
  ]) {
    const definition = withTargets(...targets);
    assert.throws(() => parseCustomProviderDefinition(definition));
    assert.throws(
      () => mapOutbound(definition, { text: { id: 1 } }),
      MappingError,
    );
  }
});

test("pointer reads ignore inherited fields and non-index array properties", () => {
  const data = Object.create({ inherited: true });
  Object.defineProperty(data, "computed", {
    get() {
      return assert.fail("must not invoke accessors");
    },
  });
  assert.equal(getJsonPointer(data, "/computed"), undefined);
  const rows = new Array(1);
  Object.setPrototypeOf(rows, { 0: "inherited" });
  assert.equal(getJsonPointer(data, "/inherited"), undefined);
  assert.equal(getJsonPointer(rows, "/0"), undefined);
  assert.equal(getJsonPointer(["first"], "/00"), undefined);
  assert.equal(getJsonPointer(["first"], "/length"), undefined);
  assert.equal(getJsonPointer(data, ""), data);
});

test("healthy sibling paths, escaped keys, empty tokens and array reads retain their meaning", () => {
  const definition = withTargets("/box/a~1b", "/box/a~0b", "/box/", "/box/a/b");
  const value = { id: 1 };
  const output = mapOutbound(parseCustomProviderDefinition(definition), {
    text: value,
  });
  assert.deepEqual(output, {
    box: { "a/b": value, "a~b": value, "": value, a: { b: value } },
  });
  assert.notEqual(output.box["a/b"], value);
  assert.equal(
    getJsonPointer([{ "a/b": { "~1": "ok" } }], "/0/a~1b/~01"),
    "ok",
  );
});

test("runtime rejects oversize and over-deep paths even for unparsed rules", () => {
  for (const path of ["/".repeat(513), "/" + "x".repeat(129), "/x".repeat(9)]) {
    const definition = withTargets(path);
    assert.throws(() => parseCustomProviderDefinition(definition));
    assert.throws(() => mapOutbound(definition, { text: "ok" }), MappingError);
  }
});

test("nested canonical pointers require slashes while provider keys may contain dots", () => {
  const definition = withTargets("/provider.status");
  definition.mappings.inbound = [
    { source: "/provider.status", target: "/receipt/status", required: true },
  ];
  definition.mappings.outbound[0].source = "/receipt/status";
  const parsed = parseCustomProviderDefinition(definition);
  const provider = { "provider.status": "read" };
  const canonical = { receipt: { status: "read" } };
  assert.deepEqual(mapInbound(parsed, provider), canonical);
  assert.deepEqual(mapOutbound(parsed, canonical), provider);

  definition.mappings.inbound[0].target = "/receipt.status";
  assert.throws(() => parseCustomProviderDefinition(definition));
  definition.mappings.inbound = [];
  definition.mappings.outbound[0].source = "/media.url";
  assert.throws(() => parseCustomProviderDefinition(definition));
});
