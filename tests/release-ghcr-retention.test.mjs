import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const python = (source) =>
  execFileSync("python3", ["-c", source], {
    cwd: root,
    encoding: "utf8",
  }).trim();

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
  for (const digest of Object.values(fingerprints))
    assert.match(digest, /^[0-9a-f]{64}$/u);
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
  assert.deepEqual(
    decisions.map((row) => row.delete),
    [false, false, false, false],
  );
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
  assert.deepEqual(
    decisions.map((row) => row.delete),
    [true, true, false],
  );
});

test("release assets are fetched through explicit pagination", () => {
  const output = python(`
import importlib.util, json
import sys; sys.path.insert(0, "scripts/release")
s=importlib.util.spec_from_file_location("retention", "scripts/release/prune-ghcr-images.py")
m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
calls=[]
def api(args, **kwargs):
  calls.append(args)
  if args[-1].startswith("repos/WasalX/wasalx-platform/releases?"): return json.dumps([[{"id":42,"tag_name":"v0.1.0"}]])
  if args[-1].startswith("repos/WasalX/wasalx-platform/releases/42/assets?"): return json.dumps([[]])
  raise AssertionError(args)
m.gh_api=api
print(json.dumps(sorted(m.release_protection()[0]) + [calls[1][-1]]))
`);
  const result = JSON.parse(output);
  assert.deepEqual(result, [
    "v0.1.0",
    "repos/WasalX/wasalx-platform/releases/42/assets?per_page=100",
  ]);
});

test("GHCR API subprocesses always receive a finite timeout", () => {
  const output = python(`
import importlib.util, json
import sys; sys.path.insert(0, "scripts/release")
s=importlib.util.spec_from_file_location("retention", "scripts/release/prune-ghcr-images.py")
m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
seen={}
def check(command, **kwargs):
  seen.update(kwargs); return b"[]"
m.subprocess.check_output=check
m.gh_api(["repos/WasalX/wasalx-platform/releases?per_page=100"])
print(json.dumps(seen))
`);
  assert.equal(JSON.parse(output).timeout, 30);
});

test("pre-delete recheck refuses a version inside the safety grace window", () => {
  const output = python(`
import importlib.util, json
from datetime import datetime, timezone
import sys; sys.path.insert(0, "scripts/release")
s=importlib.util.spec_from_file_location("retention", "scripts/release/prune-ghcr-images.py")
m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
now=datetime(2026,12,30,tzinfo=timezone.utc)
calls=[]
def api(args, **kwargs):
  calls.append(args)
  if args[-1].endswith("/versions/7"):
    return json.dumps({"id":7,"name":"sha256:"+"1"*64,"created_at":"2026-12-29T12:00:00Z","metadata":{"container":{"tags":[]}}})
  if "releases?" in args[-1] or "runs?" in args[-1]: return json.dumps([[]])
  raise AssertionError(args)
m.gh_api=api
try: m.delete_version_safely("portal",7,now=now)
except ValueError as error: print(json.dumps({"error":str(error),"deleted":any("DELETE" in call for call in calls)}))
`);
  const result = JSON.parse(output);
  assert.match(result.error, /safety grace window/u);
  assert.equal(result.deleted, false);
});

test("pre-delete recheck refuses a stale version that acquired an unexpected tag", () => {
  const output = python(`
import importlib.util, json
from datetime import datetime, timezone
import sys; sys.path.insert(0, "scripts/release")
s=importlib.util.spec_from_file_location("retention", "scripts/release/prune-ghcr-images.py")
m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
now=datetime(2026,12,30,tzinfo=timezone.utc)
commit="a"*40
digest="sha256:"+"1"*64
def row(tags):
  return {"id":7,"name":digest,"created_at":"2026-11-01T00:00:00Z","metadata":{"container":{"tags":tags}}}
initial=row([commit])
assert m.plan_prune([initial], protected_digests=set(), now=now)[0]["delete"]
fresh=row([commit, "custom-alias"])
calls=[]
def api(args, **kwargs):
  calls.append(args)
  if args[-1].endswith("/versions/7") and "DELETE" not in args:
    return json.dumps(initial)
  if args[-1].endswith("/versions?per_page=100"):
    return json.dumps([[fresh]])
  if "releases?" in args[-1] or "runs?" in args[-1]: return json.dumps([[]])
  if "DELETE" in args: raise AssertionError("unexpected deletion")
  raise AssertionError(args)
m.gh_api=api
try: m.delete_version_safely("portal",7,now=now)
except ValueError as error: print(json.dumps({"error":str(error),"deleted":any("DELETE" in call for call in calls)}))
`);
  const result = JSON.parse(output);
  assert.match(result.error, /stale deletion criteria/u);
  assert.equal(result.deleted, false);
});
