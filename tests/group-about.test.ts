import assert from "node:assert/strict";
import test from "node:test";
import {
  groupAboutForm,
  laterGroupAbout,
  mergeGroupAbout,
  sameGroupAbout,
} from "../app/groups/group-about.ts";

const before = { ownerUserId: "a", tags: ["VIP", "Late"], note: "Old" };

test("spaces around the note are not a change, a new tag is", () => {
  const form = groupAboutForm({
    version: 0,
    owner: null,
    tags: [],
    note: null,
  });
  assert.deepEqual(form, { ownerUserId: "", tags: [], note: "" });
  assert.equal(sameGroupAbout(form, { ...form, note: " \n" }), true);
  assert.equal(sameGroupAbout(form, { ...form, tags: ["VIP"] }), false);
});

test("after a conflict only this person's own changes stay on top", () => {
  const theirs = {
    ownerUserId: "b",
    tags: ["VIP", "Late", "New"],
    note: "Theirs",
  };
  assert.deepEqual(mergeGroupAbout(before, before, theirs), {});
  assert.deepEqual(
    mergeGroupAbout(before, { ...before, note: "Mine" }, theirs),
    { note: "Mine" },
  );
  assert.deepEqual(
    mergeGroupAbout(
      before,
      { ownerUserId: "", tags: ["VIP", "Mine"], note: "Old" },
      theirs,
    ),
    { ownerUserId: "", tags: ["VIP", "New", "Mine"] },
  );
});

test("a change made while a save was on its way is kept, what the save carried is not", () => {
  assert.deepEqual(laterGroupAbout(before, { ...before }), {});
  assert.deepEqual(
    laterGroupAbout(before, { tags: ["VIP", "Late", "New"], note: "Old" }),
    { tags: ["VIP", "Late", "New"] },
  );
});
