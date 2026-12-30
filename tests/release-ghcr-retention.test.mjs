import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {dirname, resolve} from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const python = (source) => execFileSync("python3", ["-c", source], {cwd: root, encoding: "utf8"}).trim();

test("source fingerprints are deterministic and cover every catalog image", () => {
  const output = python(`
import importlib.util, json
import sys; sys.path.insert(0, "scripts/release")
s=importlib.util.spec_from_file_location("images", "scripts/release/images-by-digest.py")
m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
print(json.dumps({r["image"]: m.source_input_fingerprint(r, addon=r.get("stagesAddon", False)) for r in m.catalog()}))
`);
  const fingerprints = JSON.parse(output);
  assert.equal(Object.keys(fingerprints).length, 21);
  for (const digest of Object.values(fingerprints)) assert.match(digest, /^[0-9a-f]{64}$/u);
});

test("retention keeps protected tags and recent manifest digests", () => {
  const output = python(`
import importlib.util, json
import sys; sys.path.insert(0, "scripts/release")
from datetime import datetime, timezone
s=importlib.util.spec_from_file_location("retention", "scripts/release/prune-ghcr-images.py")
m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
now=datetime(2026,12,30,tzinfo=timezone.utc)
def row(i,d,tags,days=40):
  return {"id":i,"name":d,"created_at":"2026-11-01T00:00:00Z","metadata":{"container":{"tags":tags}}}
old="a"*40; digest="sha256:"+"1"*64
rows=[row(1,digest,[old]),row(2,"sha256:"+"2"*64,["main"]),row(3,"sha256:"+"3"*64,["latest"]),row(4,"sha256:"+"4"*64,["v0.4.0"])]
print(json.dumps(m.plan_prune(rows, protected_digests={digest}, now=now)))
`);
  const decisions = JSON.parse(output);
  assert.deepEqual(decisions.map((row) => row.delete), [false, false, false, false]);
});

test("retention prunes only stale commit images and their own referrers", () => {
  const output = python(`
import importlib.util, json
import sys; sys.path.insert(0, "scripts/release")
from datetime import datetime, timezone
s=importlib.util.spec_from_file_location("retention", "scripts/release/prune-ghcr-images.py")
m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
now=datetime(2026,12,30,tzinfo=timezone.utc)
def row(i,d,tags,created="2026-11-01T00:00:00Z"):
  return {"id":i,"name":d,"created_at":created,"metadata":{"container":{"tags":tags}}}
parent="1"*64
rows=[row(1,"sha256:"+parent,["a"*40]),row(2,"sha256:"+"2"*64,["sha256-"+parent+".sig"]),row(3,"sha256:"+"3"*64,["b"*40],"2026-12-20T00:00:00Z")]
print(json.dumps(m.plan_prune(rows, protected_digests=set(), now=now)))
`);
  const decisions = JSON.parse(output);
  assert.deepEqual(decisions.map((row) => row.delete), [true, true, false]);
});
