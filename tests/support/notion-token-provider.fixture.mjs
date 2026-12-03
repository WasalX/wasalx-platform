import assert from "node:assert/strict";

const fetchOutsideProvider = globalThis.fetch;

// The control API uses Notion's fixed token URL. Keep that exchange inside
// the disposable test process and preserve all other fetch behavior.
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://api.notion.com")
    return fetchOutsideProvider(input, options);
  assert.equal(url.pathname, "/v1/oauth/token");
  assert.equal(options.method, "POST");
  const grant = JSON.parse(options.body);
  assert.equal(grant.grant_type, "authorization_code");
  const suffix = /^qa-notion-([1-4])$/u.exec(grant.code)?.[1];
  assert.ok(suffix, "the simulated provider accepted an unexpected OAuth code");
  assert.equal(
    new URL(grant.redirect_uri).pathname,
    "/api/client-routing/oauth/notion/callback",
  );
  return Response.json({
    access_token: "synthetic-notion-access-value",
    workspace_id: `10400000-0000-4000-8000-00000000000${suffix}`,
    workspace_name: `Synthetic Notion workspace ${suffix}`,
  });
};
