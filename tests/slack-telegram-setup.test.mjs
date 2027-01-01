import assert from "node:assert/strict";
import test from "node:test";
import { bindSetup } from "../app/channels/slack-telegram-setup.ts";
import { arabicSlackTelegram as ar } from "../lib/i18n/messages/ar/slack-telegram-setup.ts";
import { englishSlackTelegram as en } from "../lib/i18n/messages/en/slack-telegram-setup.ts";

const scope = {
  workspaceKey: "session",
  revision: "first",
  provider: "telegram",
};
const grant = { ...scope, authorized: true, phase: "setup" };
const signal = new AbortController().signal;
const actions = {
  isCurrent: () => true,
  refresh: async () => {},
  submitTelegramToken: async () => "submitted",
};

test("both lazy dictionaries cover the same setup and health states", () => {
  assert.deepEqual(Object.keys(ar).sort(), Object.keys(en).sort());
});

test("require current, unambiguous authorization, expected provider and callbacks", async () => {
  let writes = 0;
  const handlers = { ...actions, submitTelegramToken: () => writes++ };
  for (const snapshot of [
    undefined,
    { ...grant, authorized: false },
    { ...grant, workspaceKey: "other" },
    { ...grant, provider: "slack" },
    { ...grant, revision: "older" },
    { ...grant, redirect: "https://example.invalid" },
    { ...grant, phase: "diagnostics", access: "verified" },
    { ...grant, phase: "diagnostics", access: "verified", webhook: "healthy" },
  ]) {
    const setup = bindSetup(scope, snapshot, handlers);
    assert.equal(setup.current(), false);
    await setup.submit(signal, "synthetic");
  }
  assert.equal(writes, 0);
  for (const key of Object.keys(actions)) {
    assert.equal(
      bindSetup(scope, grant, { ...actions, [key]: undefined }).current(),
      false,
    );
  }
});

test("lock before handing off the exact token and ignore late or cancelled results", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const deferred = Promise.withResolvers();
    let current = true;
    const calls = [];
    const setup = bindSetup(scope, grant, {
      ...actions,
      isCurrent: () => current,
      submitTelegramToken: (...args) => {
        calls.push(args);
        return deferred.promise;
      },
    });
    const write = setup.submit(controller.signal, "synthetic");
    setup.submit(signal, "again");
    if (cancel) controller.abort();
    else current = false;
    deferred.resolve("submitted");
    await write;
    assert.equal(setup.read().phase, cancel ? "uncertain" : "stale");
    setup.submit(signal, "again");
    assert.deepEqual(calls, [[scope, controller.signal, "synthetic"]]);
  }
});

test("never follow redirects or reflect thrown details and never infer health from Slack initiation", async () => {
  const slack = { ...scope, provider: "slack" };
  for (const [response, expected] of [
    ["submitted", "pending"],
    ["denied", "denied"],
    ["stale", "stale"],
    ["invalidToken", "uncertain"],
    [{ url: "https://example.invalid" }, "uncertain"],
    [new Error("private detail"), "uncertain"],
  ]) {
    const calls = [];
    const setup = bindSetup(
      slack,
      { ...grant, ...slack },
      {
        ...actions,
        startSlackOAuth: (...args) => {
          calls.push(args);
          if (response instanceof Error) throw response;
          return Promise.resolve(response);
        },
      },
    );
    await setup.submit(signal);
    await setup.submit(signal);
    assert.deepEqual(calls, [[slack, signal]]);
    assert.deepEqual(setup.read(), { phase: expected });
  }
});

test("only a definite token rejection permits a corrected submission", async () => {
  let calls = 0;
  const setup = bindSetup(scope, grant, {
    ...actions,
    submitTelegramToken: async () =>
      ++calls === 1 ? "invalidToken" : "submitted",
  });
  for (const value of ["", " ", " synthetic ", "synthetic"]) {
    await setup.submit(signal, value);
    assert.equal(setup.read().phase, "invalidToken");
  }
  await setup.submit(signal, "corrected");
  assert.deepEqual(setup.read(), { phase: "pending" });
  assert.equal(calls, 2);
});

test("stale checks and failed refresh cannot leave a verified snapshot on screen", async () => {
  const health = {
    ...grant,
    phase: "diagnostics",
    access: "verified",
    webhook: "verified",
  };
  let current = true;
  const setup = bindSetup(scope, health, {
    ...actions,
    isCurrent: () => current,
    refresh: async () => {
      throw new Error("synthetic");
    },
  });
  assert.deepEqual(setup.read(), health);
  await assert.rejects(setup.refresh(signal));
  assert.deepEqual(setup.read(), { phase: "uncertain" });
  current = false;
  assert.deepEqual(setup.read(), { phase: "stale" });
});
