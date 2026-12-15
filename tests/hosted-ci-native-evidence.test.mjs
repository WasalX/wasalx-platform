import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

test("native reconciliation binds every result and archive to the producing attempt", () => {
  execFileSync("python3", [
    "-I",
    "-B",
    "-c",
    String.raw`
import sys, io, hashlib, zipfile, json
sys.path.insert(0, ".github/ci-evidence")
import verify as v

def reject(reason, fn, *args):
    try:
        fn(*args)
    except v.EvidenceError:
        return
    raise AssertionError(reason)

row = dict(suite="unit", discovered=["a","b"], selected=["a","b"],
           results=[["b","pass"],["a","pass"]], errors=[], filters=[])
v.reconcile(row, set())
policy=json.load(open(".github/ci-evidence/plan.json"))
mobile="mobile-390/application.spec.ts/test"
desktop="desktop/application.spec.ts/test"
skip="skip:tests/e2e/application.spec.ts:35"
allowed=v.allowed_skips(policy,"en/tenant_owner",[mobile,desktop])
assert (mobile,skip) in allowed and (desktop,skip) not in allowed
assert (mobile,"skip:tests/e2e/application.spec.ts:161") not in allowed
assert not v.allowed_skips(policy,"unit",["a"])
assert len(list(v.native_jobs(policy,{"changes":{"outputs":{}}},"schedule")))==28
for patch in [
    dict(results=[["a","pass"],["a","pass"]]),
    dict(discovered=["a","a"]), dict(selected=["b"]), dict(results=[]),
    dict(errors=["import failed"]), dict(errors=["collection error"]),
    *[dict(results=[["b","pass"],["a",status]]) for status in ("skip","fail","cancelled","unknown")],
    *[dict(filters=[flag]) for flag in ("--test-only","--test-name-pattern","--test-skip-pattern","--grep",".only","NODE_OPTIONS=--test-only")],
]:
    reject(patch, v.reconcile, row | patch, set())

job = dict(name="Unit 1/2",run_attempt=1,run_id=42,head_sha="h",conclusion="success",
           started_at="2026-01-01T00:00:00Z",completed_at="2026-01-01T00:01:00Z")
context = dict(repository="org/repo", event_name="pull_request", base_sha="b",
               head_sha="h", tested_sha="m", workflow=".github/workflows/ci.yml", run_id="42")
identity = dict(context, job="checks",leg=job["name"],run_attempt="1")
def archive(provenance):
    buf=io.BytesIO()
    with zipfile.ZipFile(buf,"w") as z:
        z.writestr("evidence.json",json.dumps(dict(provenance=provenance,suites=[row])))
    return buf.getvalue()

def read(job, data, **patch):
    item=dict(id=13,size_in_bytes=len(data),name="native-1-Unit_1_2",expired=False,workflow_run=dict(id=42,head_sha="h"),
              created_at="2026-01-01T00:00:30Z",digest="sha256:"+hashlib.sha256(data).hexdigest())
    return v.read_native(context, "checks", job, [item | patch], lambda i:{13:data}[i])

data=archive(identity)
v.attempt_listing=lambda repo, run, attempt: [job] if attempt==1 else []
carried,=v.attempt_jobs("org/repo",42,2)
assert read(carried,data)==[row]
# GitHub copies green jobs into the new listing with a fresh job ID and attempt.
v.attempt_listing=lambda repo,run,n:[job|dict(id=n,run_attempt=n)]
copied,=v.attempt_jobs("org/repo",42,2)
assert copied["run_attempt"]==1 and read(copied,data)==[row]
rerun=job|dict(run_attempt=2,started_at="2026-01-01T00:02:00Z",completed_at="2026-01-01T00:03:00Z")
v.attempt_listing=lambda repo,run,n:[job if n==1 else rerun]
fresh,=v.attempt_jobs("org/repo",42,2)
assert fresh==rerun
reject("re-execution cannot borrow a stale success",read,fresh,data)
reject("missing artifact",v.read_native,context,"checks",job,[],None)
reject("stale rerun",read,job|dict(run_attempt=2),data)
assert read(job|dict(run_attempt=2),archive(identity|dict(run_attempt="2")),name="native-2-Unit_1_2")==[row]
for key in identity:
    reject(key,read,job,archive(identity|{key:"wrong"}))
for patch in [dict(digest="sha256:"+"0"*64),dict(expired=True),dict(created_at="2026-01-01T00:02:00Z")]:
    reject(patch,lambda:read(job,data,**patch))
`,
  ]);
});

test("native Node registration reports real focus, omission and skip signals", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-events-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, "cases.mjs");
  const receipt = join(dir, "native.jsonl");
  writeFileSync(
    join(dir, "assigned.json"),
    JSON.stringify({ candidates: [fixture], selected: [fixture] }),
  );
  function run(code, args = []) {
    writeFileSync(fixture, 'import test from "node:test";\n' + code);
    writeFileSync(receipt, "");
    const env = { ...process.env, RUNNER_TEMP: dir };
    delete env.NODE_TEST_CONTEXT;
    execFileSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=./.github/ci-evidence/unit.mjs",
        ...args,
        fixture,
      ],
      { env },
    );
    return JSON.parse(readFileSync(receipt, "utf8").trim().split("\n").at(-1));
  }
  const code = 'test("a",()=>{});test("b",()=>{});';
  const clean = run(code);
  assert.deepEqual(
    clean.discovered,
    clean.results.map(([id]) => id),
  );
  assert.equal(clean.discovered.length, 2);
  assert.deepEqual(clean.errors, []);
  assert.deepEqual(clean.filters, []);
  assert.deepEqual(run('test.only("a",()=>{});').errors, ["focused test"]);
  assert.equal(run('test.skip("a",()=>{});').results[0][1], "skip");
  for (const flag of [
    "--test-only",
    "--test-name-pattern=a",
    "--test-skip-pattern=b",
  ])
    assert.deepEqual(run(code, [flag]).filters, ["filtered invocation"]);
});

test("the protected gate reconciles a full matrix and rejects cross-shard overlap", () => {
  execFileSync("python3", [
    "-I",
    "-B",
    "-c",
    String.raw`
import sys,json
sys.path.insert(0,".github/ci-evidence")
import verify as v
policy=json.load(open(v.POLICY_PATH))
needs={"changes":{"outputs":{}}}
plan=list(v.native_jobs(policy,needs,"schedule"))
files=["tests/a.test.mjs","tests/b.test.mjs"]
evidence=dict(repository="org/repo",event="schedule",pr=None,needs=needs,
    jobs=[{"name":leg} for _,leg,_ in plan],run={"id":42},tested={"sha":"m"},
    inventory={"candidate":{"unitList":"export const unitFiles = "+json.dumps(files)+";"}})
v.github=lambda path:dict(artifacts=[],total_count=0)
reports={}
for name,leg,suites in plan:
    rows=reports[leg]=[]
    for suite in suites:
        selected=discovered=[leg]
        if suite=="unit-files":
            discovered=files
            selected=[files[int(leg[5])-1]]
        if suite=="postgres":
            discovered=list("abcd")
            selected=[discovered[int(leg.split()[1][0])-1]]
        if name=="application-e2e":
            discovered=["desktop/example.spec.ts/"+i for i in "123"]
            if "shard " in leg:
                selected=[discovered[int(leg.split("shard ")[1][0])-1]]
            else:
                selected=discovered
        rows.append(dict(suite=suite,selected=selected,discovered=discovered,
            results=[[key,"pass"] for key in selected],filters=[],errors=[]))
v.read_native=lambda context,name,job,artifacts,download:reports[job["name"]]
v.native_gate(evidence,policy)
for left,right in [("PostgreSQL 1/4","PostgreSQL 2/4"),
                   ("Application E2E (ar, tenant_owner, shard 1/3)","Application E2E (ar, tenant_owner, shard 2/3)"),
                   ("Unit 1/2","Unit 2/2")]:
    saved=reports[right]
    reports[right]=reports[left]
    try:
        v.native_gate(evidence,policy)
    except v.EvidenceError as error:
        assert "duplicate" in str(error)
    else:
        raise AssertionError(right)
    reports[right]=saved
`,
  ]);
});

test("unit IDs distinguish importing entries but reject duplicates in one entry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const candidates = ["entry.mjs", "shared.mjs"];
  writeFileSync(join(dir, "entry.mjs"), 'import "./shared.mjs";');
  const shared = join(dir, "shared.mjs");
  writeFileSync(shared, 'import test from "node:test"; test("shared",()=>{});');
  const reporter = new URL("../.github/ci-evidence/unit.mjs", import.meta.url);
  function run(selected) {
    const env = { ...process.env, RUNNER_TEMP: dir };
    delete env.NODE_TEST_CONTEXT;
    writeFileSync(
      join(dir, "assigned.json"),
      JSON.stringify({ candidates, selected }),
    );
    const receipt = join(dir, "native.jsonl");
    writeFileSync(receipt, "");
    execFileSync(
      process.execPath,
      ["--test", `--test-reporter=${reporter.href}`, ...selected],
      { cwd: dir, env },
    );
    const [files, units] = readFileSync(receipt, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.deepEqual(
      files.results.sort(),
      selected.map((file) => [file, "pass"]).sort(),
    );
    return units;
  }
  const together = run(candidates);
  const split = candidates.map((file) => run([file]));
  assert.equal(together.discovered.length, 2);
  assert.deepEqual(
    split.flatMap((row) => row.discovered).sort(),
    [...together.discovered].sort(),
  );
  writeFileSync(
    shared,
    'import test from "node:test"; for(let i=0;i<2;i++) test("shared",()=>{});',
  );
  const duplicate = run(["shared.mjs"]);
  execFileSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `
import json,sys
sys.path.insert(0,".github/ci-evidence")
import verify as v
together, left, right, duplicate = json.load(sys.stdin)
for row in (together,left,right):
    v.reconcile(row,set())
assert set(left["selected"]).isdisjoint(right["selected"])
try:
    v.reconcile(duplicate,set())
except v.EvidenceError as error:
    assert "duplicate inventory" in str(error)
else:
    raise AssertionError("accepted duplicate registration")
`,
    ],
    { input: JSON.stringify([together, ...split, duplicate]) },
  );
});

function reconcileNative(row, duplicate = false) {
  execFileSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `
import json,sys
sys.path.insert(0,".github/ci-evidence")
import verify as v
row, duplicate = json.load(sys.stdin)
try:
    v.reconcile(row, set())
except v.EvidenceError as error:
    if not duplicate or "duplicate inventory" not in str(error):
        raise
else:
    assert not duplicate, "accepted duplicate registration"
`,
    ],
    { input: JSON.stringify([row, duplicate]) },
  );
}

test("nested unit registrations distinguish ancestors and reject sibling duplicates", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-nested-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, "nested.mjs");
  writeFileSync(
    join(dir, "assigned.json"),
    JSON.stringify({ candidates: [fixture], selected: [fixture] }),
  );
  const env = { ...process.env, RUNNER_TEMP: dir };
  delete env.NODE_TEST_CONTEXT;
  for (const duplicate of [false, true]) {
    writeFileSync(
      fixture,
      `
import test from "node:test";
for (const name of ["first", "second"])
  test(name, async t => {
    await t.test("parent", async t => {
      for (let i=0; i<${duplicate ? 2 : 1}; i++) await t.test("leaf",()=>{});
    });
  });
`,
    );
    execFileSync(
      process.execPath,
      ["--test", "--test-reporter=./.github/ci-evidence/unit.mjs", fixture],
      { env },
    );
    const row = JSON.parse(
      readFileSync(join(dir, "native.jsonl"), "utf8").trim().split("\n").at(-1),
    );
    assert.equal(row.discovered.length, duplicate ? 8 : 6);
    reconcileNative(row, duplicate);
  }
});

test("Playwright list and execution reconcile each project and suite", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const require = createRequire(import.meta.url);
  const projects = [{ name: "desktop" }, { name: "mobile-390" }];
  writeFileSync(
    join(dir, "playwright.config.cjs"),
    "module.exports=" + JSON.stringify({ projects, retries: 0, workers: 1 }),
  );
  writeFileSync(
    join(dir, "cases.spec.cjs"),
    `
const {test}=require(${JSON.stringify(require.resolve("@playwright/test"))});
for (const title of ["first","second"]) test.describe(title,()=>test("ok",()=>{}));
`,
  );
  const reporter = join(process.cwd(), ".github/ci-evidence/native.mjs");
  const env = { ...process.env, RUNNER_TEMP: dir, GITHUB_JOB: "browser" };
  delete env.NODE_TEST_CONTEXT;
  const report = JSON.parse(
    execFileSync(
      process.execPath,
      [
        require.resolve("@playwright/test/cli"),
        "test",
        `--reporter=${reporter},json`,
      ],
      { cwd: dir, env, encoding: "utf8" },
    ),
  );
  assert.equal(report.stats.expected, 4);
  const row = JSON.parse(readFileSync(join(dir, "native.jsonl"), "utf8"));
  assert.equal(row.discovered.length, 4);
  for (const { name } of projects)
    assert.equal(
      row.discovered.filter((key) => key.startsWith(name + "/cases.spec.cjs/"))
        .length,
      2,
    );
  reconcileNative(row);
});
