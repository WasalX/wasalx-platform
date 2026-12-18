import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

times=dict(files={"tests/a.test.mjs":1.25},test_timeouts_ms={"tests/a.test.mjs":208000})
def timing(provenance,member="walltime.json",report=None):
    buf=io.BytesIO()
    with zipfile.ZipFile(buf,"w") as z:
        z.writestr(member,json.dumps(report or dict(provenance=provenance,**times)))
    return buf.getvalue()
def read_times(job,data,**patch):
    item=dict(id=14,size_in_bytes=len(data),name="native-walltime-1-Unit_1_2",expired=False,workflow_run=dict(id=42,head_sha="h"),
              created_at="2026-01-01T00:00:30Z",digest="sha256:"+hashlib.sha256(data).hexdigest())
    return v.read_walltime(context,"checks",job,[item|patch],lambda i:{14:data}[i])
assert read_times(job,timing(identity))==dict(provenance=identity,**times)
reject("native evidence is not a wall-time report",read_times,job,timing(identity,"evidence.json"))
reject("missing wall-time archive",lambda:read_times(job,timing(identity),name="native-1-Unit_1_2"))
reject("stale wall-time attempt",read_times,job|dict(run_attempt=2),timing(identity))
reject("extra wall-time field",read_times,job,timing(identity,report=dict(provenance=identity,extra=1,**times)))
for key in identity:
    reject(key,read_times,job,timing(identity|{key:"wrong"}))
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
def walltime(rows):
    files,unit=v.walltime_files(rows)
    return dict(files={f:0.5 for f in files},test_timeouts_ms={f:208000 for f in unit})
times={leg:walltime(rows) for leg,rows in reports.items()}
assert times["Unit 1/2"]["files"]=={files[0]:0.5} and times["Lint"]["test_timeouts_ms"]=={}
assert set(times["Lint"]["files"])=={"tests/test_images_by_digest.py","tests/playwright-network-native.test.py","tests/test_public_privacy.py"}
read=[]
v.read_walltime=lambda context,name,job,artifacts,download:read.append(job["name"]) or times[job["name"]]
v.native_gate(evidence,policy)
# Browser and integration legs carry no file wall times; every file-bearing leg
# and every unit leg is read.
assert sorted(read)==sorted(leg for leg,rows in reports.items()
    if v.walltime_files(rows)[0] or any(r["suite"]=="unit-files" for r in rows))
times["Unit 1/2"]["files"][files[0]]=30.001
assert v.native_gate(evidence,policy)[2]["Unit 1/2"][1][files[0]]==30.001
times["Unit 1/2"]["files"][files[0]]=0.5
for leg,patch in [
    ("Unit 1/2",dict(files={})),
    ("Unit 1/2",dict(files={files[0]:float("inf")})),
    ("Unit 2/2",dict(files={files[1]:0.5,"tests/extra.test.mjs":0.5})),
    ("Lint",dict(files=dict(times["Lint"]["files"],**{"tests/test_images_by_digest.py":float("nan")}))),
    ("Lint",dict(files=dict(times["Lint"]["files"],**{"tests/test_images_by_digest.py":float("inf")}))),
    ("workflow-lint",dict(files=dict(times["workflow-lint"]["files"],**{"tests/test_verdict_rerun.py":-0.1}))),
    ("workflow-lint",dict(files=dict(times["workflow-lint"]["files"],**{"tests/test_verdict_rerun.py":"1"}))),
    ("workflow-lint",dict(files=dict(times["workflow-lint"]["files"],**{"tests/test_verdict_rerun.py":True}))),
    ("Unit 1/2",dict(test_timeouts_ms={})),
    ("Unit 1/2",dict(test_timeouts_ms={files[0]:0})),
    ("Unit 1/2",dict(test_timeouts_ms={files[0]:v.UNIT_TEST_TIMEOUT_MAX_MS+1})),
    ("Unit 1/2",dict(test_timeouts_ms={files[0]:1000.5})),
    ("Unit 1/2",dict(test_timeouts_ms={files[0]:None})),
]:
    saved=times[leg]
    times[leg]=saved|patch
    try:
        v.native_gate(evidence,policy)
    except v.EvidenceError as error:
        assert leg in str(error),error
    else:
        raise AssertionError((leg,patch))
    times[leg]=saved
for left,right in [("PostgreSQL 1/4","PostgreSQL 2/4"),
                   ("Application E2E (ar, tenant_owner, shard 1/3)","Application E2E (ar, tenant_owner, shard 2/3)"),
                   ("Unit 1/2","Unit 2/2")]:
    saved=reports[right],times[right]
    reports[right],times[right]=reports[left],times[left]
    try:
        v.native_gate(evidence,policy)
    except v.EvidenceError as error:
        assert "duplicate" in str(error)
    else:
        raise AssertionError(right)
    reports[right],times[right]=saved

# A one-file affected selection runs on shard 2 and leaves shard 1 empty. The
# empty shard still seals a provenance-bound wall-time report with no entries.
unit_plan=[item for item in plan if item[1].startswith("Unit ")]
assert [leg for _,leg,_ in unit_plan]==["Unit 1/2","Unit 2/2"]
v.native_jobs=lambda policy,needs,event:iter(unit_plan)
one=["tests/a.test.mjs"]
pr=dict(evidence,event="pull_request",pr={"base":"b","head":"h"},
    needs={"changes":{"outputs":{"full":"false","checks":"true"}}},
    jobs=[{"name":leg} for _,leg,_ in unit_plan])
reports["Unit 1/2"]=[dict(suite="unit-files",selected=[],discovered=one,results=[],filters=[],errors=[])]
reports["Unit 2/2"]=[dict(suite="unit-files",selected=one,discovered=one,results=[[one[0],"pass"]],filters=[],errors=[]),
    dict(suite="unit",selected=["u"],discovered=["u"],results=[["u","pass"]],filters=[],errors=[])]
times["Unit 1/2"]=dict(files={},test_timeouts_ms={})
times["Unit 2/2"]=dict(files={one[0]:0.5},test_timeouts_ms={one[0]:208000})
read.clear()
v.native_gate(pr,policy)
assert sorted(read)==["Unit 1/2","Unit 2/2"]
def missing(context,name,job,artifacts,download):
    if job["name"]=="Unit 1/2":
        raise v.EvidenceError("Unit 1/2: expected one native-walltime artifact for attempt 1")
    return times[job["name"]]
for patch in [dict(files={one[0]:0.5}),dict(files={"tests/extra.test.mjs":0.5}),
              dict(test_timeouts_ms={one[0]:208000}),dict(files={one[0]:0.5},test_timeouts_ms={one[0]:208000})]:
    saved=times["Unit 1/2"]
    times["Unit 1/2"]=saved|patch
    try:
        v.native_gate(pr,policy)
    except v.EvidenceError as error:
        assert "Unit 1/2" in str(error),error
    else:
        raise AssertionError(patch)
    times["Unit 1/2"]=saved
v.read_walltime=missing
try:
    v.native_gate(pr,policy)
except v.EvidenceError as error:
    assert "Unit 1/2" in str(error),error
else:
    raise AssertionError("missing empty-shard wall-time archive")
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

test("the unit guard blocks outbound sockets and records full-file wall time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const guard = new URL("../.github/ci-evidence/guard.mjs", import.meta.url);
  const receipt = join(dir, "walltime.jsonl");
  const marks = join(dir, "marks.jsonl");
  const write = (name, body) =>
    writeFileSync(
      join(dir, name),
      `import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
const mark = (at) => appendFileSync(${JSON.stringify(marks)}, JSON.stringify({ file: ${JSON.stringify(name)}, at, seconds: performance.now() / 1000 }) + "\\n");
mark("import");
test.after(() => mark("teardown"));
${body}`,
    );
  write(
    "loopback.test.mjs",
    `test("loopback and faked names stay open", async () => {
  assert.equal(process.env.NATIVE_UNIT_GUARD, undefined);
  const server = net.createServer((socket) => socket.end("ok"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  for (const options of [{ host: "127.0.0.1", port }, { host: "localhost", port }, { host: "api.example.test", port, lookup: (host, o, cb) => cb(null, o.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", 4) }]) {
    const [data] = await once(net.connect(options), "data");
    assert.equal(String(data), "ok");
  }
  server.close();
});`,
  );
  // The test swallows the error; the guard still fails the file closed.
  write(
    "outbound.test.mjs",
    `test("an external address is refused", async () => {
  const [error] = await once(net.connect({ host: "192.0.2.1", port: 443 }), "error");
  assert.equal(error.code, "ERR_UNIT_ISOLATION");
  const lookup = (host, o, cb) => cb(null, o.all ? [{ address: "192.0.2.1", family: 4 }] : "192.0.2.1", 4);
  const [faked] = await once(net.connect({ host: "api.example.test", port: 443, lookup }), "error");
  assert.equal(faked.code, "ERR_UNIT_ISOLATION");
  // A loopback name is checked by its answer too.
  const [local] = await once(net.connect({ host: "localhost", port: 443, lookup }), "error");
  assert.equal(local.code, "ERR_UNIT_ISOLATION");
  await assert.rejects(fetch("https://api.example.test/"), (e) => e.cause?.code === "ERR_UNIT_ISOLATION");
});`,
  );
  const env = { ...process.env, NATIVE_UNIT_GUARD: receipt };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      guard.href,
      "--test",
      "--test-timeout=30000",
      "--test-reporter=tap",
      "loopback.test.mjs",
      "outbound.test.mjs",
    ],
    { cwd: dir, env, encoding: "utf8" },
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^ok \d+ - loopback and faked names stay open$/mu);
  assert.match(run.stdout, /^ok \d+ - an external address is refused$/mu);
  assert.match(run.stdout, /^not ok \d+ - outbound\.test\.mjs$/mu);
  const rows = readFileSync(receipt, "utf8").trim().split("\n").map(JSON.parse);
  const marked = readFileSync(marks, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    rows
      .map(({ file, test_timeout_ms, violations }) => [
        file,
        test_timeout_ms,
        violations,
      ])
      .sort(),
    [
      ["loopback.test.mjs", 30000, 0],
      ["outbound.test.mjs", 30000, 4],
    ],
  );
  for (const { file, seconds } of rows) {
    // Wall time runs from process start, before the import, to after teardown.
    const [imported, torndown] = ["import", "teardown"].map(
      (at) =>
        marked.find((mark) => mark.file === file && mark.at === at).seconds,
    );
    assert(
      Number.isFinite(seconds) &&
        seconds >= torndown &&
        torndown >= imported &&
        imported > 0,
      file,
    );
  }
  // Each guarded file drops the variable (asserted above), so runners its tests
  // start cannot write this receipt. Outside a test file process the guard is
  // inert: it keeps the variable and leaves Socket#connect alone. No socket opens.
  const outside = {
    ...process.env,
    NATIVE_UNIT_GUARD: join(dir, "nested.jsonl"),
  };
  delete outside.NODE_TEST_CONTEXT;
  const nested = spawnSync(
    process.execPath,
    [
      "--import",
      guard.href,
      "-e",
      "if (require('node:net').Socket.prototype.connect.name === 'guardedConnect' || !process.env.NATIVE_UNIT_GUARD) process.exit(3)",
    ],
    { env: outside, encoding: "utf8" },
  );
  assert.equal(nested.status, 0, nested.stderr);
  assert.throws(() => readFileSync(join(dir, "nested.jsonl")), {
    code: "ENOENT",
  });
});

// P0-2 regression: the guard classifies the host and forwards it exactly as
// Node's Socket#connect reads them, so no decorated host, falsy path or
// non-decimal port can pass as loopback to the guard and reach an unguarded
// lookup or address in Node. Every refused case carries a fake answer or an
// address literal, so even a regressed guard reaches no resolver: it reaches
// 0.0.0.0 on this host only and fails this test at once.
test("the unit guard and Node read every connect form alike", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-guard-forms-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const guard = new URL("../.github/ci-evidence/guard.mjs", import.meta.url);
  const receipt = join(dir, "walltime.jsonl");
  writeFileSync(
    join(dir, "forms.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
const answer = (address, family) => (host, o, cb) =>
  cb(null, o.all ? [{ address, family }] : address, family);
const outside = answer("0.0.0.0", 4);
const local = answer("127.0.0.1", 4);
const outcome = (socket) =>
  Promise.race([
    once(socket, "error").then(([e]) => e.code),
    once(socket, "data").then(([d]) => String(d)),
  ]).finally(() => socket.destroy());
test("decorated hosts, falsy paths and non-decimal ports stay guarded", async () => {
  const server = net.createServer((socket) => socket.end("ok"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const hex = "0x" + port.toString(16);
  const blocked = {
    "bracketed IPv4 with a fake answer": () => net.connect({ host: "[127.0.0.1]", port, lookup: outside }),
    "bracketed IPv6 with a fake answer": () => net.connect({ host: "[::1]", port, lookup: outside }),
    "padded IPv4 with a fake answer": () => net.connect({ host: " 127.0.0.1 ", port, lookup: outside }),
    "trailing-dot IPv4 with a fake answer": () => net.connect({ host: "127.0.0.1.", port, lookup: outside }),
    "uppercase localhost with a fake answer": () => net.connect({ host: "LOCALHOST", port, lookup: outside }),
    "trailing-dot localhost without a lookup": () => net.connect({ host: "localhost.", port }),
    "uppercase localhost without a lookup": () => net.createConnection(port, "LOCALHOST"),
    "lookup that is not a function": () => net.connect({ host: "localhost", port, lookup: "dns" }),
    "empty path beside an address": () => net.connect({ path: "", host: "0.0.0.0", port }),
    "hexadecimal positional port": () => new net.Socket().connect(hex, "0.0.0.0"),
    "pre-normalized arguments": () => new net.Socket().connect(net._normalizeArgs([{ host: "[127.0.0.1]", port, lookup: outside }])),
  };
  for (const [name, open] of Object.entries(blocked))
    assert.equal(await outcome(open()), "ERR_UNIT_ISOLATION", name);
  const open = {
    "IPv4 literal": () => net.connect({ host: "127.0.0.1", port }),
    "bracketed name with a loopback answer": () => net.connect({ host: "[127.0.0.1]", port, lookup: local }),
    "positional decimal port": () => new net.Socket().connect(String(port), "127.0.0.1"),
    "hexadecimal positional port to loopback": () => new net.Socket().connect(hex, "127.0.0.1"),
    "pre-normalized loopback arguments": () => new net.Socket().connect(net._normalizeArgs([port, "127.0.0.1"])),
  };
  for (const [name, connect] of Object.entries(open))
    assert.equal(await outcome(connect()), "ok", name);
  server.close();
});
`,
  );
  const env = { ...process.env, NATIVE_UNIT_GUARD: receipt };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      guard.href,
      "--test",
      "--test-timeout=30000",
      "--test-reporter=tap",
      "forms.test.mjs",
    ],
    { cwd: dir, env, encoding: "utf8", timeout: 60000 },
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(
    run.stdout,
    /^ok \d+ - decorated hosts, falsy paths and non-decimal ports stay guarded$/mu,
    run.stdout + run.stderr,
  );
  const [row] = readFileSync(receipt, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(row.violations, 11);
});

test("the guard accepts only loopback addresses and reads the runner test timeout", async () => {
  const { guardLookup, isLoopback, testTimeout } =
    await import("../.github/ci-evidence/guard.mjs");
  for (const host of [
    "127.0.0.1",
    "127.9.8.7",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
    "::FFFF:127.0.0.1",
  ])
    assert.equal(isLoopback(host), true, String(host));
  for (const host of [
    "0.0.0.0",
    "198.51.100.7",
    "192.0.2.1",
    "128.0.0.1",
    "::",
    "::2",
    "2001:db8::1",
    "::ffff:192.0.2.1",
    // Not IP literals to Node's net.isIP, so not loopback addresses either.
    "[::1]",
    "[127.0.0.1]",
    " 127.0.0.1",
    "127.0.0.1 ",
    "127.0.0.1.",
    undefined,
    "",
    "localhost",
    "LOCALHOST",
    "api.localhost",
    "example.test",
    "localhost.example.test",
    "127.0.0.1.example.test",
  ])
    assert.equal(isLoopback(host), false, String(host));
  // Custom resolver fixtures: every answer for every name, localhost included,
  // must be loopback. No resolver or socket runs.
  const resolve = (answer, host = "localhost", options = {}) => {
    const rejected = [];
    let result;
    guardLookup(
      (name, opts, callback) => callback(...answer),
      (via) => {
        rejected.push(via);
        return Object.assign(new Error(via), { code: "ERR_UNIT_ISOLATION" });
      },
    )(host, options, (...args) => (result = args));
    return { rejected, result };
  };
  for (const [answer, options] of [
    [[null, "127.0.0.1", 4], {}],
    [[null, "::1", 6], {}],
    [
      [
        null,
        [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ],
      ],
      { all: true },
    ],
  ]) {
    const { rejected, result } = resolve(answer, "localhost", options);
    assert.deepEqual(rejected, []);
    assert.deepEqual(result, [null, answer[1], answer[2]]);
  }
  for (const host of ["localhost", "api.localhost", "api.example.test"])
    for (const answer of [
      [null, "192.0.2.1", 4],
      [null, "2001:db8::1", 6],
      [
        null,
        [
          { address: "127.0.0.1", family: 4 },
          { address: "192.0.2.1", family: 4 },
        ],
      ],
      [null, []],
      [null, undefined, 4],
    ]) {
      const { rejected, result } = resolve(answer, host);
      assert.equal(rejected.length, 1, host + " " + JSON.stringify(answer));
      assert.equal(result.length, 1);
      assert.equal(result[0].code, "ERR_UNIT_ISOLATION");
    }
  const failed = Object.assign(new Error("lookup failed"), {
    code: "ENOTFOUND",
  });
  const { rejected, result } = resolve([failed]);
  assert.deepEqual(rejected, []);
  assert.deepEqual(result, [failed]);
  assert.equal(testTimeout(["--test-timeout=208000"]), 208000);
  assert.equal(testTimeout(["--test-timeout", "5000"]), 5000);
  assert.equal(testTimeout(["--test-timeout=1", "--test-timeout=2"]), 2);
  for (const argv of [
    [],
    ["--test-timeout=0"],
    ["--test-timeout=Infinity"],
    ["--test-timeout=-1"],
    ["--test-timeout=1.5"],
  ])
    assert.equal(testTimeout(argv), null, argv.join(" "));
});

test("Python suites record full-file wall time and sealing rejects bad receipts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-python-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, "test_fixture.py");
  writeFileSync(
    fixture,
    "import unittest\n\nclass Case(unittest.TestCase):\n    def test_ok(self):\n        pass\n",
  );
  const event = join(dir, "event.json");
  writeFileSync(event, JSON.stringify({}));
  const output = join(dir, "output");
  const env = {
    ...process.env,
    RUNNER_TEMP: dir,
    GITHUB_EVENT_PATH: event,
    GITHUB_SHA: "m",
    NATIVE_LEG: "Lint",
    GITHUB_REPOSITORY: "org/repo",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_WORKFLOW_REF: "org/repo/.github/workflows/ci.yml@refs/heads/main",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_JOB: "checks",
    GITHUB_OUTPUT: output,
  };
  const record = join(process.cwd(), ".github/ci-evidence/record.py");
  execFileSync("python3", ["-I", "-B", record, fixture], {
    env,
    stdio: "pipe",
  });
  execFileSync("python3", ["-I", "-B", record, "seal"], { env });
  const report = JSON.parse(readFileSync(join(dir, "walltime.json"), "utf8"));
  assert.deepEqual(Object.keys(report).sort(), [
    "files",
    "provenance",
    "test_timeouts_ms",
  ]);
  assert.deepEqual(Object.keys(report.files), [fixture]);
  assert(Number.isFinite(report.files[fixture]) && report.files[fixture] >= 0);
  assert.deepEqual(report.test_timeouts_ms, {});
  assert.match(
    readFileSync(output, "utf8"),
    /^walltime=native-walltime-1-Lint$/mu,
  );
  const good = {
    file: "tests/a.test.mjs",
    seconds: 1,
    test_timeout_ms: 5000,
    violations: 0,
  };
  for (const lines of [
    [good, good],
    [{ ...good, seconds: -1 }],
    [{ ...good, seconds: "1" }],
    [{ ...good, seconds: true }],
    [{ ...good, violations: 1 }],
    [{ ...good, file: "" }],
  ]) {
    writeFileSync(
      join(dir, "walltime.jsonl"),
      lines.map((line) => JSON.stringify(line)).join("\n"),
    );
    assert.throws(
      () =>
        execFileSync("python3", ["-I", "-B", record, "seal"], {
          env,
          stdio: "pipe",
        }),
      JSON.stringify(lines),
    );
  }
  for (const bad of ["NaN", "Infinity"]) {
    writeFileSync(
      join(dir, "walltime.jsonl"),
      JSON.stringify(good).replace('"seconds":1', '"seconds":' + bad),
    );
    assert.throws(
      () =>
        execFileSync("python3", ["-I", "-B", record, "seal"], {
          env,
          stdio: "pipe",
        }),
      bad,
    );
  }
});

test("the plan verifier requires one literal, bounded limit on every planned job", () => {
  execFileSync("python3", [
    "-I",
    "-B",
    "-c",
    String.raw`
import sys,json
sys.path.insert(0,".github/ci-evidence")
import verify as v
policy=json.load(open(v.POLICY_PATH))
source=open(policy["workflow"]).read()
assert v.check_job_limits(policy,source)==[]
assert v.check_job_limits(policy,None)
head="    timeout-minutes: 6\n"
before,after=source.split("\n  checks:\n")
assert after.split("\n  integration:")[0].count(head)==1
def checks(value):
    return before+"\n  checks:\n"+after.replace(head,value,1)
for value in [
    "    timeout-minutes: $"+"{{ matrix.mode == 'unit' && 6 || 3 }}\n",
    "    timeout-minutes: *checks-timeout\n",
    "    timeout-minutes: 0\n",
    "    timeout-minutes: 61\n",
    "    timeout-minutes: 6.5\n",
    "    timeout-minutes:\n",
    "",
    head+head,
]:
    found=v.check_job_limits(policy,checks(value))
    assert len(found)==1 and found[0].startswith("job checks "),(value,found)
assert v.check_job_limits(policy,checks("    timeout-minutes: &checks-timeout 6  # slowest leg\n"))==[]
renamed=before+"\n  checks-renamed:\n"+after
assert v.check_job_limits(policy,renamed)==["job checks is missing from "+policy["workflow"]]
`,
  ]);
});

test("cost decisions bind clean history, isolated samples and non-renewing gaps", () => {
  execFileSync("python3", [
    "-I",
    "-B",
    "-c",
    String.raw`
import sys, json, unittest, io, zipfile, hashlib, os, tempfile
from unittest.mock import patch
from datetime import datetime, timezone, timedelta
sys.path.insert(0, ".github/ci-evidence")
import verify as v

now = datetime(2026,12,16,tzinfo=timezone.utc)
today = now.date()
file = "tests/example.test.mjs"
repo = "org/repo"
workflow = ".github/workflows/ci.yml"
tool = "a"*64
row = dict(repository=repo, workflow=workflow, branch="main", attempt=1, cached=False,
           conclusion="success", run_id=1, created_at=now.isoformat(), toolchain=tool,
           files={file:4}, workload="full")
config = json.load(open(".github/ci-evidence/budgets.json"))
v.validate_budget(config,today)
# Keep expiry regressions runnable after the bootstrap gap is retired.
gap = dict(scope="unit",id="baseline-comparison",reason="fixture history pending",
           owner=config["gap_owner"],tracking=config["gap_tracking"],due="2026-12-21")
config = dict(config,gaps=[gap])
# Reviewed runner attribution: per-observation median over untouched controls.
rules = dict(method="median_control_ratio", scope="observation", statistic="median",
             clamp_min=1.0, clamp_max=1.5, min_control_files=10, min_control_seconds=0.5,
             inert_patterns=[".github/workflows/**", ".github/ISSUE_TEMPLATE/**", "docs/**", "**/*.md"],
             global_invalidation_patterns=[".github/actions/**", ".github/ci-evidence/**",
                 "scripts/affected-unit-tests.mjs", "scripts/ci-selection.mjs", "scripts/hosted-ci*",
                 "scripts/test-unit.mjs", "tests/helpers/**", "tests/hosted-ci-support.mjs"])
attributed = dict(config, runner_attribution=rules)
# The checked-out workflow graph, as the gate reads it from the tested tree.
def disk(path):
    if not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8") as stream:
        return stream.read()

class Costs(unittest.TestCase):
    def decide(self, seconds, rows, **changes):
        return v.cost_decision(config, {file:seconds}, rows, repo, workflow, tool,
                               now, changes.get("workload","full"))[:2]
    def test_budget(self):
        for baseline, limit in [(4,6),(12,15),(28,30),(0,30)]:
            rows = [dict(row,files={file:baseline})]
            self.assertFalse(self.decide(limit,rows)[0])
            if limit<30:
                self.assertEqual(self.decide(limit+0.01,rows)[0],{file:limit})
        self.assertEqual(self.decide(7,[row,dict(row,run_id=2,files={file:25}),
                                       dict(row,run_id=3)])[0],{file:6})
    def test_cohort(self):
        for rows in ([],[dict(row,toolchain="b"*64)],
                     [dict(row,created_at=(now-timedelta(days=36)).isoformat())],
                     [dict(row,files={"tests/other.test.mjs":5})]):
            suspects,gaps=self.decide(30,rows)
            self.assertFalse(suspects)
            self.assertIn(file,gaps)
            self.assertEqual(self.decide(30.001,rows)[0],{file:30})
        self.assertIn("recent_gap", self.decide(12,[dict(row,toolchain="b"*64)])[1][file]["reason"])
        self.assertTrue(self.decide(7,[dict(row,created_at=(now-timedelta(days=35)).isoformat())])[0])
        self.assertFalse(self.decide(7,[row],workload="fast")[0])
    def test_split_history(self):
        rows=[row,dict(row,run_id=2,files={file:12})]
        suspects,gaps=self.decide(15,rows)
        self.assertFalse(suspects)
        self.assertIn("conflict_gap",gaps[file]["reason"])
        self.assertEqual(self.decide(31,rows)[0],{file:30})
    def test_untrusted(self):
        for key,value in (("repository","wrong"),("workflow","x"),("branch","fork"),
                          ("conclusion","failure"),("cached",True),("attempt",2),("attempt",True),
                          ("run_id",0),("run_id",True),("created_at","bad"),
                          ("created_at",(now+timedelta(seconds=1)).isoformat()),
                          ("toolchain","x"),("files",{file:float("nan")}),("files",{file:-1})):
            with self.subTest(key=key), self.assertRaises(v.EvidenceError):
                self.decide(4,[row|{key:value}])
        with self.assertRaises(v.EvidenceError):
            self.decide(4,[row,row])
    def test_gaps(self):
        v.validate_budget(config,today)
        for key in gap:
            with self.subTest(key=key), self.assertRaises(v.EvidenceError):
                v.validate_budget(config|dict(gaps=[{k:x for k,x in gap.items() if k!=key}]),today)
        for patch in [dict(due="2026-12-15"),dict(due="20261221"),dict(reason=" "),
                      dict(owner="x"),dict(tracking="x"),dict(id="")]:
            with self.assertRaises(v.EvidenceError):
                v.validate_budget(config|dict(gaps=[gap|patch]),today)
        dynamic=v.conflict_gap(config,file,today)
        self.assertEqual(dynamic["due"],"2026-12-30")
        self.assertEqual(v.conflict_gap(config,file,today+timedelta(days=14),dynamic),dynamic)
        with self.assertRaises(v.EvidenceError):
            v.conflict_gap(config,file,today+timedelta(days=15),dynamic)
    def test_head_ledger_and_run_clock(self):
        context=dict(repository=repo,workflow=workflow,base_sha="base",head_sha="head",tested_sha="merge")
        evidence=dict(pr=True,event="pull_request",apiRun=dict(created_at="2026-12-22T00:00:00Z"),
                      tree={key:tool for key in config["toolchain_files"]},
                      needs={"changes":{"outputs":{"full":"true"}}})
        def gate(head,shadow):
            def api(path,raw):
                return json.dumps(head if path.endswith("?ref=head") else config)
            with tempfile.TemporaryDirectory() as tmp, patch.object(v,"github",side_effect=api), \
                 patch.dict(os.environ,GITHUB_STEP_SUMMARY=tmp+"/summary",GITHUB_OUTPUT=tmp+"/output"), \
                 patch.object(v,"verify_confirmation",return_value={}):
                v.cost_gate(evidence,context,[],{},shadow)
        for shadow in (True,False):
            for head in [config,dict(config,gaps=[],gap_owner=" "),dict(config,gaps=[],gap_tracking="")]:
                with self.assertRaises(v.EvidenceError):
                    gate(head,shadow)
            gate(dict(config,gaps=[]),shadow)
            gate(dict(config,gaps=[dict(gap,due="2026-12-22")]),shadow)
            with patch.dict(evidence["apiRun"],created_at="2026-12-21T23:59:59Z"):
                gate(config,shadow)
    def test_carried_expiry(self):
        when=datetime(2026,12,30,tzinfo=timezone.utc)
        prior=v.conflict_gap(config,file,when.date()-timedelta(days=15))
        self.assertEqual(prior["due"],"2026-12-29")
        def decide(history,files):
            return v.cost_decision(dict(config,gaps=[]),files,history,repo,workflow,tool,
                                   when,"full",{file:prior})[:2]
        self.assertEqual(decide([row],{file:4}),({},{}))
        self.assertEqual(decide([],{}),({},{}))
        with self.assertRaisesRegex(v.EvidenceError,"expired"):
            decide([],{file:4})
        self.assertEqual(prior["due"],"2026-12-29")
    def test_schema(self):
        for change in [dict(ceiling_seconds=31),dict(noise_margin_seconds=True),
                       dict(noise_margin_ratio=0),dict(max_history_age_days=36),
                       dict(toolchain_files=[]),dict(baseline_statistic="mean"),
                       dict(confirmation=config["confirmation"]|dict(observations=1)),
                       dict(gaps=[gap,gap]),dict(unknown=True)]:
            with self.assertRaises(v.EvidenceError):
                v.validate_budget(config|change,today)
    def test_main_history(self):
        sha="a"*40
        run=dict(repository={"full_name":repo},path=workflow,head_branch="main",event="schedule",
                 conclusion="success",status="completed",head_sha=sha,id=17,run_attempt=1,
                 updated_at="2026-12-15T10:00:00Z",created_at="2026-12-15T09:00:00Z")
        job=dict(name="ci-gate",run_id=17,run_attempt=1,head_sha=sha,conclusion="success",
                 started_at="01",completed_at="03")
        identity=dict(repository=repo,workflow=workflow,event_name="schedule",base_sha=sha,
                      head_sha=sha,tested_sha=sha,run_id="17",run_attempt="1",job="ci-gate",leg="ci-gate")
        buf=io.BytesIO()
        with zipfile.ZipFile(buf,"w") as z:
            z.writestr("cost.json",json.dumps(dict(provenance=identity,workload="full",files={file:4},
                                                 cached=False,toolchain=tool,gaps={})))
        raw=buf.getvalue()
        artifact=dict(id=7,size_in_bytes=len(raw),name="unit-cost-1-ci-gate",expired=False,
                      workflow_run=dict(id=17,head_sha=sha),created_at="02",
                      digest="sha256:"+hashlib.sha256(raw).hexdigest())
        def api(path,**kwargs):
            if "/workflows/" in path: return dict(workflow_runs=[run])
            if "/jobs?" in path: return dict(jobs=[job],total_count=1)
            if "/artifacts?" in path: return dict(artifacts=[artifact])
            self.assertEqual(path,f"repos/{repo}/actions/artifacts/7/zip")
            return raw
        with patch.object(v,"github",side_effect=api):
            def collect():
                return v.cost_history(repo,workflow,config,now.isoformat(),now)
            history,gaps=collect()
            self.assertEqual(history[0]["run_id"],17)
            self.assertEqual(self.decide(7,history)[0],{file:6})
            with patch.dict(artifact,digest="sha256:"+"0"*64), self.assertRaises(v.EvidenceError):
                collect()
            with patch.dict(run,head_branch="branch"), self.assertRaises(v.EvidenceError):
                collect()
            with patch.dict(run,created_at="2026-12-20T00:00:00Z",updated_at="2026-12-20T01:00:00Z"):
                self.assertEqual(collect(),([],{}))
            with patch.dict(run,created_at="2026-10-01T01:00:00Z"):
                self.assertEqual(collect(),([],{}))
    def test_confirmation_archives(self):
        context=dict(repository=repo,workflow=workflow,run_id="9",head_sha="h",
                     event_name="pull_request",base_sha="b",tested_sha="m")
        job=dict(id=12,name=v.CONFIRMATION,run_id=9,head_sha="h",run_attempt=1,
                 status="completed",conclusion="success",started_at="02",completed_at="04")
        evidence=dict(jobs=[job],needs={"candidate-gate":{"outputs":{"needs_confirmation":"true"}}})
        files=dict(suite="unit-files",selected=[file],discovered=[file],
                   results=[[file,"pass"]],filters=[],errors=[])
        unit=dict(files,suite="unit")
        producer=dict(id=11,run_attempt=1,completed_at="01")
        originals={"Unit 1/2":([files,unit],{file:10},producer)}
        reports,archives={},[]
        provenance=dict(context,job=v.CONFIRMATION,leg=v.CONFIRMATION,run_attempt="1")
        for key,prefix,member,data in [
            (1,"native","evidence.json",dict(suites=[files,unit])),
            (2,"native-walltime","walltime.json",dict(files={file:5},test_timeouts_ms={file:1000})),
        ]:
            buf=io.BytesIO()
            with zipfile.ZipFile(buf,"w") as z:
                z.writestr(member,json.dumps(dict(provenance=provenance,**data)))
            raw=buf.getvalue()
            reports[f"repos/{repo}/actions/artifacts/{key}/zip"]=raw
            archives.append(dict(id=key,size_in_bytes=len(raw),name=f"{prefix}-1-{v.CONFIRMATION}",
                                 expired=False,workflow_run=dict(id=9,head_sha="h"),created_at="03",
                                 digest="sha256:"+hashlib.sha256(raw).hexdigest()))
        with patch.object(v,"github",side_effect=lambda path,**kw: reports[path]):
            def check(items):
                return v.verify_confirmation(config,context,evidence,items,originals,{file:6})
            self.assertIn(file,check(archives))
            for items in [[],archives[:1],archives*2,[archives[0],archives[1]|dict(expired=True)]]:
                with self.assertRaises(v.EvidenceError):
                    check(items)
            for change in [dict(run_attempt=2),dict(id=11),dict(started_at="00"),dict(conclusion="skipped")]:
                with patch.dict(job,change), self.assertRaises(v.EvidenceError):
                    check(archives)
            # Each observation uses its own runner factor: 10 s and 5 s against 4 s.
            def confirm(limit,initial,repeat):
                scale=lambda c,times,b,s:(initial if times=={file:10} else repeat,10,None)
                with patch.object(v,"runner_scale",side_effect=scale), io.StringIO() as out, \
                     patch("sys.stdout",out):
                    return v.verify_confirmation(attributed,context,evidence,archives,originals,{file:limit})
            with self.assertRaisesRegex(v.EvidenceError,"after confirmation"):
                confirm(4,1.0,1.0)
            self.assertIn(file,confirm(4,1.0,1.5))
            self.assertIn(file,confirm(7,1.0,1.0))
            self.assertEqual(confirm(7,1.5,1.0),{})
            # The 30-second ceiling is never scaled.
            with patch.dict(originals,{"Unit 1/2":([files,unit],{file:31},producer)}), \
                 patch.dict(reports), self.assertRaisesRegex(v.EvidenceError,"after confirmation"):
                scale=lambda c,times,b,s:(1.5,10,None)
                report=dict(files={file:30.5},test_timeouts_ms={file:1000})
                buf=io.BytesIO()
                with zipfile.ZipFile(buf,"w") as z:
                    z.writestr("walltime.json",json.dumps(dict(provenance=provenance,**report)))
                raw=buf.getvalue()
                reports[f"repos/{repo}/actions/artifacts/2/zip"]=raw
                swapped=[archives[0],dict(archives[1],size_in_bytes=len(raw),
                                          digest="sha256:"+hashlib.sha256(raw).hexdigest())]
                with patch.object(v,"runner_scale",side_effect=scale), io.StringIO() as out, \
                     patch("sys.stdout",out):
                    v.verify_confirmation(attributed,context,evidence,swapped,originals,{file:30})
    def test_confirmation(self):
        first=dict(job_id=11,attempt=1,seconds=7)
        second=dict(job_id=12,attempt=1,seconds=5)
        self.assertTrue(v.confirm_cost(config,6,[first,second]))
        self.assertTrue(v.confirm_cost(config,30,[dict(first,seconds=30.001),dict(second,seconds=30)]))
        self.assertTrue(v.confirm_cost(config,30,[dict(first,seconds=5),dict(second,seconds=31)]))
        self.assertFalse(v.confirm_cost(config,30,[first,second]))
        with self.assertRaises(v.EvidenceError):
            v.confirm_cost(config,30,[dict(first,seconds=30.001),dict(second,seconds=31)])
        for rows in ([first],[first,first],[first,dict(second,seconds=7)],
                     [first,dict(second,attempt=2)],[first,dict(second,seconds=31)]):
            with self.assertRaises(v.EvidenceError):
                v.confirm_cost(config,6,rows)
    def test_provenance(self):
        job=dict(name="unit-confirmation",status="completed",conclusion="skipped",
                 run_attempt=1,run_id=9,head_sha="a"*40)
        for attempt in (1,2):
            e=dict(run=dict(id=9,attempt=attempt),repository=repo,event="schedule",ref=v.MAIN_REF,
                   tested=dict(sha=job["head_sha"]),jobs=[job],
                   apiRun=dict(id=9,run_attempt=attempt,repository=repo,event="schedule",
                               path=workflow,head_sha=job["head_sha"]),
                   needs={"candidate-gate":{"outputs":{"needs_confirmation":"false"}}})
            policy=dict(workflow=workflow)
            self.assertEqual(v.check_provenance(policy,e),[])
            e["needs"]["candidate-gate"]["outputs"]["needs_confirmation"]="true"
            self.assertTrue(v.check_provenance(policy,e))
            e["jobs"]=[job|dict(conclusion="success")]
            self.assertFalse(v.check_provenance(policy,e))
            e["jobs"]=[job|dict(status="in_progress",conclusion="success")]
            self.assertTrue(v.check_provenance(policy,e))

class Attribution(unittest.TestCase):
    """A uniformly slower runner is normalized only by untouched controls."""
    target = "tests/target.test.mjs"
    changed = "tests/hosted-ci.test.mjs"
    controls = {f"tests/control-{i}.test.mjs": 1+i/10 for i in range(20)}

    def setUp(self):
        base = dict(self.controls, **{self.target:10, self.changed:4})
        self.history = [dict(row, files=base)]
        self.base = {path: "b"*40 for path in [*base, ".github/workflows/promote.yml",
                     "scripts/hosted-ci.mjs", "app/page.tsx", "tests/helpers/fixture.mjs",
                     ".github/ci-evidence/budgets.json", "docs/delivery.md"]}
        # A workflow-only PR that also edits one unit file (like #1613).
        self.head = dict(self.base, **{".github/workflows/promote.yml": "c"*40,
                                       ".github/PR-POLICY.md": "c"*40, self.changed: "c"*40})

    def times(self, factor, **extra):
        times = {k: b*factor for k, b in self.controls.items()}
        return times | {self.target: 10*factor, self.changed: 4*factor} | extra

    def scope(self, head=None, budget=attributed, read=disk, **evidence):
        e = dict(pr=dict(number=1), baseTree=self.base, tree=self.head if head is None else head)
        return v.attribution_scope(budget, e | evidence, self.times(1), read)

    def decide(self, legs, stable, budget=attributed):
        files = {f: t for times in legs.values() for f, t in times.items()}
        out = io.StringIO()
        with patch("sys.stdout", out):
            suspects, _, baselines = v.cost_decision(budget, files, self.history, repo, workflow,
                                                     tool, now, "full", legs=legs, stable=stable)
        return suspects, baselines, out.getvalue()

    def test_uniform_slowdown_is_normalized_with_a_visible_warning(self):
        stable, reason = self.scope()
        self.assertIsNotNone(stable, reason)
        legs = {"Unit 1/2": self.times(1.32)}
        # Unnormalized, as on the base verifier, the untouched file breaches.
        self.assertEqual(self.decide(legs, None)[0], {self.target: 12.5})
        suspects, _, out = self.decide(legs, stable)
        self.assertEqual(suspects, {})
        warning = json.loads(next(l for l in out.splitlines() if "ci.runner_slowdown" in l)[11:])
        self.assertEqual(warning["metrics"]["leg"], "Unit 1/2")
        # Untouched files, the target included, are controls. The edited file is not.
        self.assertEqual(warning["metrics"]["controls"], 21)
        self.assertAlmostEqual(warning["metrics"]["scale"], 1.32)
        # Below 1 + noise ratio the scale applies without a slowdown warning.
        self.assertNotIn("runner_slowdown", self.decide({"Unit 1/2": self.times(1.2)}, stable)[2])

    def test_changed_file_regression_still_blocks(self):
        stable, _ = self.scope()
        self.assertNotIn(self.changed, stable)
        legs = {"Unit 1/2": self.times(1.32, **{self.changed: 12})}
        self.assertEqual(self.decide(legs, stable)[0], {self.changed: 6})
        # The changed file is not a control, so its own rise cannot raise the factor.
        scale, count, _ = v.runner_scale(attributed, legs["Unit 1/2"], self.decide(legs, stable)[1], stable)
        self.assertEqual((round(scale, 6), count), (1.32, 21))

    def test_ceiling_is_never_normalized(self):
        stable, _ = self.scope()
        self.history = [dict(row, files=dict(self.controls, **{self.target:25, self.changed:4}))]
        legs = {"Unit 1/2": self.times(1.32, **{self.target: 30.5})}
        self.assertLess(30.5/1.32, 25)
        self.assertEqual(self.decide(legs, stable)[0], {self.target: 30})
        self.assertEqual(v.scaled_limit(attributed, 30, 1.5), 30)
        samples = [dict(job_id=11, attempt=1, seconds=30.5), dict(job_id=12, attempt=1, seconds=30.01)]
        with self.assertRaisesRegex(v.EvidenceError, "after confirmation"):
            v.confirm_cost(attributed, 30, samples, [1.32, 1.5])

    def test_global_harness_and_unknown_changes_fail_closed(self):
        legs = {"Unit 1/2": self.times(1.32)}
        for path in ["scripts/hosted-ci.mjs", "tests/helpers/fixture.mjs", "app/page.tsx",
                     ".github/ci-evidence/budgets.json", ".github/ci-evidence/README.md",
                     "tests/helpers/notes.md", "tests/fixtures/new.json", "package.json"]:
            with self.subTest(path=path):
                stable, reason = self.scope(dict(self.head, **{path: "d"*40}))
                self.assertIsNone(stable)
                self.assertIn(path, reason)
                self.assertEqual(self.decide(legs, stable)[0], {self.target: 12.5})
        deleted = {k: b for k, b in self.head.items() if k != self.changed}
        for stable, reason in [self.scope(deleted), self.scope(pr=None), self.scope(baseTree=None),
                               self.scope(budget=config)]:
            self.assertIsNone(stable, reason)
        self.assertIsNotNone(self.scope(dict(self.head, **{"docs/new.md": "d"*40}))[0])
        # Fewer than ten untouched controls on a leg also keep scale 1.0.
        few = {k: t for k, t in legs["Unit 1/2"].items() if k not in list(self.controls)[8:]}
        stable, _ = self.scope()
        self.assertEqual(v.runner_scale(attributed, few, self.decide(legs, stable)[1], stable)[:2], (1.0, 9))
        self.assertEqual(self.decide({"Unit 1/2": few}, stable)[0], {self.target: 12.5})
        # Without configured attribution nothing is normalized.
        self.assertEqual(self.decide(legs, stable, config)[0], {self.target: 12.5})

    def test_each_leg_uses_its_own_runner(self):
        stable, _ = self.scope()
        controls = list(self.controls)
        slow = {k: self.controls[k]*1.3 for k in controls[:10]}
        fast = {k: self.controls[k] for k in controls[10:]}
        # Ten controls on each leg. The target is judged by its own leg's runner.
        legs = {"Unit 1/2": dict(slow), "Unit 2/2": dict(fast, **{self.target: 13.2})}
        self.assertEqual(self.decide(legs, stable)[0], {self.target: 12.5})
        legs = {"Unit 1/2": dict(slow, **{self.target: 13.2}), "Unit 2/2": fast}
        self.assertEqual(self.decide(legs, stable)[0], {})
        with self.assertRaisesRegex(v.EvidenceError, "legs"):
            v.cost_decision(attributed, dict(slow, **{self.target: 10}), self.history, repo,
                            workflow, tool, now, "full", legs={"Unit 1/2": slow}, stable=stable)

    def test_faster_runner_never_tightens_and_scale_is_capped(self):
        stable, _ = self.scope()
        baselines = self.decide({"Unit 1/2": self.times(1)}, stable)[1]
        self.assertEqual(v.runner_scale(attributed, self.times(0.8), baselines, stable)[0], 1.0)
        self.assertEqual(self.decide({"Unit 1/2": self.times(0.8, **{self.target: 12.4})}, stable)[0], {})
        self.assertEqual(self.decide({"Unit 1/2": self.times(0.8, **{self.target: 12.6})}, stable)[0],
                         {self.target: 12.5})
        scale, _, observed = v.runner_scale(attributed, self.times(2.0), baselines, stable)
        self.assertEqual((scale, observed), (1.5, 2.0))

    def test_only_untouched_measured_controls_count(self):
        stable, _ = self.scope()
        short = dict(self.controls, **{"tests/short.test.mjs": 0.49})
        self.history = [dict(row, files=dict(short, **{self.target:10, self.changed:4}))]
        baselines = self.decide({"Unit 1/2": self.times(1, **{"tests/short.test.mjs": 0.49})}, stable)[1]
        stable = dict(stable, **{"tests/short.test.mjs": "b"*40})
        times = self.times(1.32, **{"tests/short.test.mjs": 5, "tests/new.test.mjs": 9})
        # The 0.49 s file and the file without a baseline are not controls.
        self.assertEqual(v.runner_scale(attributed, times, baselines, stable)[1], 21)
        mismatched = {k: b for k, b in stable.items() if k != "tests/control-0.test.mjs"}
        self.assertEqual(v.runner_scale(attributed, times, baselines, mismatched)[1], 20)

    def test_confirmation_scales_are_bounded(self):
        first = dict(job_id=11, attempt=1, seconds=13.2)
        second = dict(job_id=12, attempt=1, seconds=13.2)
        self.assertFalse(v.confirm_cost(attributed, 12.5, [first, second], [1.32, 1.32]))
        self.assertTrue(v.confirm_cost(attributed, 12.5, [first, second], [1.32, 1.0]))
        with self.assertRaisesRegex(v.EvidenceError, "after confirmation"):
            v.confirm_cost(attributed, 12.5, [first, second])
        for scales in ([0.9, 1.0], [1.0, 1.6], [1.0], [1.0, True], [1.0, float("nan")]):
            with self.subTest(scales=scales), self.assertRaisesRegex(v.EvidenceError, "isolated"):
                v.confirm_cost(attributed, 12.5, [first, second], scales)
        with self.assertRaisesRegex(v.EvidenceError, "isolated"):
            v.confirm_cost(config, 12.5, [first, second], [1.32, 1.32])

    def test_ci_workflows_override_inert_patterns(self):
        # The checked-out ci.yml reaches exactly ci.yml and its five local callees.
        self.assertEqual(v.ci_workflows(disk), set(v.CI_WORKFLOWS))
        self.assertEqual(sorted(p.split("/")[-1] for p in v.CI_WORKFLOWS),
                         ["branch-image.yml", "ci.yml", "clamav-runtime.yml", "codeql.yml",
                          "privacy.yml", "zammad-compatibility.yml"])
        legs = {"Unit 1/2": self.times(1.32)}
        # promote.yml is not called by CI, so the same PR shape stays attributable.
        self.assertIsNotNone(self.scope()[0])
        omitted = dict(attributed, toolchain_files=[])
        for path in sorted(v.CI_WORKFLOWS):
            head = dict(self.head, **{path: "d"*40})
            # The prospective inert patterns match each CI workflow, so only the
            # override, checked first, keeps it from normalizing.
            self.assertTrue(v.matches(path, rules["inert_patterns"]), path)
            # Listed, unlisted in the ledger, and missing from CI_WORKFLOWS too.
            for budget, listed in [(attributed, v.CI_WORKFLOWS), (omitted, v.CI_WORKFLOWS),
                                   (omitted, frozenset())]:
                with self.subTest(path=path, ledger=len(budget["toolchain_files"]), listed=len(listed)), \
                     patch.object(v, "CI_WORKFLOWS", listed):
                    stable, reason = self.scope(head, budget)
                    self.assertIsNone(stable)
                    self.assertEqual(reason, f"global change {path}")
                    self.assertEqual(self.decide(legs, stable)[0], {self.target: 12.5})

    def test_unlisted_callees_and_unreadable_graphs_fail_closed(self):
        graph = {".github/workflows/ci.yml": "jobs:\n  call:\n    uses: ./.github/workflows/new-callee.yml\n",
                 ".github/workflows/new-callee.yml": "jobs:\n  nest:\n    uses: './.github/workflows/nested.yaml'\n",
                 ".github/workflows/nested.yaml": "jobs: {}\n"}
        self.assertEqual(v.ci_workflows(graph.get), set(graph))
        for path in [".github/workflows/new-callee.yml", ".github/workflows/nested.yaml"]:
            with self.subTest(path=path):
                stable, reason = self.scope(dict(self.head, **{path: "d"*40}), read=graph.get)
                self.assertIsNone(stable)
                self.assertEqual(reason, f"global change {path}")
        self.assertIsNotNone(self.scope(read=graph.get)[0])
        # A graph that cannot be read never normalizes a workflow change.
        partial = lambda p: None if p.endswith("nested.yaml") else graph[p]
        for read in [None, {}.get, partial, lambda p: b"jobs: {}\n"]:
            with self.subTest(read=read):
                stable, reason = self.scope(read=read)
                self.assertIsNone(stable)
                self.assertIn(".github/workflows/promote.yml", reason)
        # Without a workflow change the graph is never read.
        unchanged = dict(self.head, **{".github/workflows/promote.yml": "b"*40})
        self.assertIsNotNone(self.scope(unchanged, read=None)[0])

    def test_gate_reads_the_graph_from_the_tested_tree(self):
        callee = {".github/workflows/privacy.yml": "b"*40}
        toolchain = {p: "b"*40 for p in config["toolchain_files"]} | callee
        context = dict(repository=repo, workflow=workflow, base_sha="base", head_sha="head",
                       tested_sha="merge")
        def gate(path, toolchain=toolchain):
            calls = []
            def api(url, raw):
                calls.append(url)
                if url.startswith(f"repos/{repo}/contents/.github/workflows/ci.yml?ref=merge"):
                    return "jobs:\n  privacy:\n    uses: ./.github/workflows/privacy.yml\n"
                if url.startswith(f"repos/{repo}/contents/.github/workflows/privacy.yml?ref=merge"):
                    return "jobs: {}\n"
                return json.dumps(attributed)
            evidence = dict(pr=True, event="pull_request", run=dict(attempt=1),
                            apiRun=dict(created_at="2026-12-16T00:00:00Z"),
                            tested=dict(sha="merge"), baseTree=dict(self.base, **toolchain),
                            tree=self.base | toolchain | {path: "d"*40},
                            needs={"changes": {"outputs": {"full": "true"}}})
            with tempfile.TemporaryDirectory() as tmp, patch.object(v, "github", side_effect=api), \
                 patch.object(v, "CI_WORKFLOWS", frozenset()), io.StringIO() as out, \
                 patch("sys.stdout", out), \
                 patch.dict(os.environ, GITHUB_STEP_SUMMARY=tmp+"/summary", GITHUB_OUTPUT=tmp+"/output"):
                v.cost_gate(evidence, context, [], {}, True)
                return out.getvalue(), calls
        out, calls = gate(".github/workflows/privacy.yml")
        self.assertIn("runner attribution: global change .github/workflows/privacy.yml", out)
        self.assertIn(f"repos/{repo}/contents/.github/workflows/ci.yml?ref=merge", calls)
        out, calls = gate(".github/workflows/promote.yml")
        self.assertIn("runner attribution: all 1 changed paths are attributable", out)
        self.assertIn(f"repos/{repo}/contents/.github/workflows/privacy.yml?ref=merge", calls)
        # A callee missing from the tested tree is an unreadable graph.
        out, _ = gate(".github/workflows/promote.yml",
                      {k: b for k, b in toolchain.items() if k not in callee})
        self.assertIn("runner attribution: unreadable CI workflow .github/workflows/privacy.yml", out)

    def shards(self, a, a_factor, b, b_factor, target):
        """Two shards of 2-second controls. The 10-second target runs in shard 1."""
        return {"Unit 1/2": {f"tests/a-{i}.test.mjs": 2.0*a_factor for i in range(a)} | {self.target: target},
                "Unit 2/2": {f"tests/b-{i}.test.mjs": 2.0*b_factor for i in range(b)}}

    def confirm(self, initial, repeats, budget=attributed, stable=True, limit=12.5):
        """verify_confirmation over real archives for one sequential replay of both shards."""
        context = dict(repository=repo, workflow=workflow, run_id="9", head_sha="h",
                       event_name="pull_request", base_sha="b", tested_sha="m")
        job = dict(id=12, name=v.CONFIRMATION, run_id=9, head_sha="h", run_attempt=1,
                   status="completed", conclusion="success", started_at="02", completed_at="04")
        evidence = dict(jobs=[job], needs={"candidate-gate": {"outputs": {"needs_confirmation": "true"}}})
        originals, suites = {}, []
        for n, leg in enumerate(sorted(initial)):
            names = sorted(initial[leg])
            row = dict(suite="unit-files", selected=names, discovered=names,
                       results=[[f, "pass"] for f in names], filters=[], errors=[])
            originals[leg] = ([row, dict(row, suite="unit")], initial[leg],
                              dict(id=20+n, run_attempt=1, completed_at="01"))
            suites += originals[leg][0]
        files = {f: t for times in repeats.values() for f, t in times.items()}
        provenance = dict(context, job=v.CONFIRMATION, leg=v.CONFIRMATION, run_attempt="1")
        reports, archives = {}, []
        for key, prefix, member, data in [
            (1, "native", "evidence.json", dict(suites=suites)),
            (2, "native-walltime", "walltime.json",
             dict(files=files, test_timeouts_ms=dict.fromkeys(files, 1000)))]:
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as z:
                z.writestr(member, json.dumps(dict(provenance=provenance, **data)))
            raw = buf.getvalue()
            reports[f"repos/{repo}/actions/artifacts/{key}/zip"] = raw
            archives.append(dict(id=key, size_in_bytes=len(raw), name=f"{prefix}-1-{v.CONFIRMATION}",
                                 expired=False, workflow_run=dict(id=9, head_sha="h"), created_at="03",
                                 digest="sha256:"+hashlib.sha256(raw).hexdigest()))
        baselines = {f: 10.0 if f == self.target else 2.0 for f in files}
        tree = dict.fromkeys(files, "b"*40) if stable else None
        with patch.object(v, "github", side_effect=lambda path, **kw: reports[path]), \
             io.StringIO() as out, patch("sys.stdout", out):
            try:
                return v.verify_confirmation(budget, context, evidence, archives, originals,
                                             {self.target: limit}, baselines, tree), out.getvalue()
            finally:
                self.printed = out.getvalue()

    def pooled(self, repeats):
        files = {f: t for times in repeats.values() for f, t in times.items()}
        baselines = {f: 10.0 if f == self.target else 2.0 for f in files}
        return v.runner_scale(attributed, files, baselines, dict.fromkeys(files, "b"*40))

    def test_confirmation_scales_each_replayed_shard_by_its_own_controls(self):
        initial = self.shards(11, 1.0, 14, 1.0, 13)
        # Shard 1 replays 1.3x slower and shard 2 0.8x: the pooled median is 1.0.
        repeats = self.shards(11, 1.3, 14, 0.8, 14)
        self.assertEqual(self.pooled(repeats)[:2], (1.0, 26))
        gaps, out = self.confirm(initial, repeats)
        self.assertEqual(list(gaps), [self.target])
        warning = json.loads(next(l for l in out.splitlines() if "ci.runner_slowdown" in l)[11:])
        self.assertEqual(warning["metrics"]["leg"], f"{v.CONFIRMATION} Unit 1/2")
        self.assertEqual((warning["metrics"]["controls"], warning["metrics"]["scale"]), (12, 1.3))
        self.assertIn(f"runner attribution {v.CONFIRMATION} Unit 2/2: scale 1.0 from 14 controls", out)
        # A slow shard 2 cannot loosen shard 1, although its pooled median would.
        repeats = self.shards(11, 1.0, 14, 1.5, 13)
        self.assertEqual(self.pooled(repeats)[0], 1.5)
        with self.assertRaisesRegex(v.EvidenceError, "Unit 1/2: tests/target.test.mjs: .*after confirmation"):
            self.confirm(initial, repeats)
        # Without the ledger entry or trusted trees nothing is normalized.
        for change in [dict(budget=config), dict(stable=False)]:
            with self.subTest(change=list(change)), self.assertRaisesRegex(v.EvidenceError, "after confirmation"):
                self.confirm(initial, self.shards(11, 1.3, 14, 0.8, 14), **change)

    def test_confirmation_shard_below_ten_controls_keeps_scale_one(self):
        # Shard 1 has nine controls, the target included. Pooled there are 23.
        initial = self.shards(8, 1.0, 14, 1.0, 13)
        repeats = self.shards(8, 1.3, 14, 1.3, 14)
        self.assertEqual(self.pooled(repeats)[:2], (1.3, 23))
        with self.assertRaisesRegex(v.EvidenceError, "Unit 1/2: tests/target.test.mjs: .*after confirmation"):
            self.confirm(initial, repeats)
        self.assertIn(f"runner attribution {v.CONFIRMATION} Unit 1/2: scale 1.0 from 9 controls", self.printed)
        # The raw 30-second ceiling is never scaled, even at the 1.5 cap on both shards.
        initial = self.shards(11, 1.5, 14, 1.5, 30.5)
        self.assertEqual(self.pooled(initial)[0], 1.5)
        with self.assertRaisesRegex(v.EvidenceError, "unit cost exceeds 30s after confirmation"):
            self.confirm(initial, initial, limit=30)
        self.assertIn(f"runner attribution {v.CONFIRMATION} Unit 1/2: scale 1.5 from 12 controls", self.printed)

    def test_slowdown_warning_starts_above_noise_ratio(self):
        self.assertEqual(attributed["noise_margin_ratio"], 0.25)
        for scale, warned in [(1.0, False), (1.25, False), (1.2500001, True), (1.5, True)]:
            with self.subTest(scale=scale), io.StringIO() as out, patch("sys.stdout", out), \
                 patch.object(v, "runner_scale", return_value=(scale, 10, scale)):
                self.assertEqual(v.leg_scale(attributed, "Unit 1/2", {}, {}, {}), scale)
                self.assertEqual("ci.runner_slowdown" in out.getvalue(), warned)

    def test_every_changed_path_is_excluded_from_controls(self):
        stable, _ = self.scope()
        changed = {p for p in self.base.keys() | self.head.keys() if self.base.get(p) != self.head.get(p)}
        self.assertEqual(changed & set(stable), set())
        self.assertEqual(set(stable), {p for p, b in self.head.items() if self.base.get(p) == b})

    def test_attribution_schema(self):
        v.validate_budget(attributed, today)
        v.validate_budget(config, today)
        required = rules["global_invalidation_patterns"]
        for change in [dict(method="mean_ratio"), dict(scope="run"), dict(statistic="mean"),
                       dict(clamp_min=0.8), dict(clamp_min=True), dict(clamp_max=1.0),
                       dict(clamp_max=1.6), dict(clamp_max=float("nan")), dict(clamp_max=float("inf")),
                       dict(min_control_files=9), dict(min_control_files=10.0),
                       dict(min_control_files=True), dict(min_control_seconds=0.4),
                       dict(min_control_seconds=float("nan")), dict(inert_patterns="docs/**"),
                       dict(inert_patterns=[""]), dict(inert_patterns=["docs/**", "docs/**"]),
                       *[dict(inert_patterns=[p]) for p in ["**", ".github/**", "tests/**",
                         "scripts/**", "**/*.mjs", "**/*.json", "app/**", "packages/**", "*.json"]],
                       *[dict(global_invalidation_patterns=[p for p in required if p != gone])
                         for gone in required],
                       dict(global_invalidation_patterns=[]),
                       dict(global_invalidation_patterns=required+required[:1]),
                       dict(extra=True)]:
            with self.subTest(change=change), self.assertRaisesRegex(v.EvidenceError, "attribution"):
                v.validate_budget(dict(attributed, runner_attribution=rules | change), today)
        for broken in [None, [], {k: x for k, x in rules.items() if k != "clamp_max"}]:
            with self.subTest(broken=broken), self.assertRaises(v.EvidenceError):
                v.validate_budget(dict(attributed, runner_attribution=broken), today)
        v.validate_budget(dict(attributed, runner_attribution=rules | dict(inert_patterns=[])), today)
unittest.main()
`,
  ]);
});

test("fixed cost, cache, shard and monitor evidence survives changes and faults", () => {
  execFileSync("python3", [
    "-I",
    "-B",
    "-c",
    String.raw`
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
import io, json, os, sys, tempfile, unittest
sys.path.insert(0, ".github/ci-evidence")
sys.path.insert(0, ".github/actions/ci-pnpm")
import verify as v
import cache

raw = Path(".github/ci-evidence/routes.json").read_bytes()
repo = json.loads(raw)["repo"]
routes = v.read_routes(raw, repo)
now = datetime(2026, 12, 16, tzinfo=timezone.utc)
stamp = "2026-12-16T00:00:00Z"
budget = json.loads(Path(v.BUDGET_PATH).read_text())

class Monitoring(unittest.TestCase):
    def setUp(self):
        self.state, self.sent = {}, []
        self.rows = [dict(id=k,status="PASS",complete=True,evidence="checked ✓",metrics={}) for k in routes["required"]]
        self.feedback = next(row for row in self.rows if row["id"]=="ci.pr_feedback")
        self.report = dict(schema_version=1,repo=repo,generated_at=stamp,complete=True,findings=self.rows)
        self.metrics(59.999,120)

    def metrics(self,p50,p95):
        self.feedback["metrics"]=dict(p50_seconds=p50,p95_seconds=p95,sample_count=30,expected_count=30,
            p50_breach=None if p50 is None else p50>=60,p95_breach=None if p95 is None else p95>120)

    def send(self,sink,item):
        self.sent.append((sink,item))
        return True

    def check(self,code=0,send=None):
        return v.monitor(json.dumps(self.report,ensure_ascii=False).encode(),code,routes,self.state,now,send or self.send)

    def test_silence_change_recovery(self):
        self.rows[-1]["status"]="DECLARED"
        self.assertEqual(self.check(),self.report)
        self.assertFalse(self.sent)
        self.metrics(60,120)
        self.feedback["status"]="WARN"
        self.check()
        self.state=json.loads(json.dumps(self.state))
        self.check()
        self.assertEqual(len(self.sent),1)
        self.assertEqual(self.sent[0],(routes["primary"],[repo,"ci.pr_feedback",["WARN",["p50"]]]))
        self.metrics(59.999,120.001)
        self.check()
        self.assertEqual(len(self.sent),2)
        self.metrics(59.999,120)
        self.feedback["status"]="PASS"
        self.check()
        self.assertFalse(self.state["active"])
        self.metrics(60,120)
        self.feedback["status"]="WARN"
        self.check()
        self.assertEqual(len(self.sent),3)
        self.rows.append(dict(self.rows[-1],id="other.rule",status="FAIL"))
        self.assertEqual(self.check(1),self.report)
        self.assertEqual(self.sent[-1][1][1],"other.rule")

    def test_faults(self):
        for patch in (dict(repo="other"),dict(complete=1),dict(schema_version=True),
                      dict(generated_at="2026-12-14T23:59:59Z"),dict(generated_at="2026-12-16"),
                      dict(findings=self.rows[:-1]),dict(findings=self.rows+[self.rows[-1]]),
                      dict(findings=[dict(self.rows[0],metrics=[]),*self.rows[1:]])):
            with self.subTest(patch=patch),self.assertRaises(v.EvidenceError):
                v.machine_report(json.dumps(self.report|patch).encode(),0,routes,now)
        for raw in (b"",b"\xff",b'{} {}',b'{"repo":1,"repo":2}'):
            self.assertIsNone(v.monitor(raw,2,routes,self.state,now,self.send))
        self.assertEqual(self.sent[-1][1][1],"monitor.report")
        for code in (1,2,False):
            self.assertIsNone(self.check(code))
        self.report["generated_at"]="2026-12-15T00:00:00Z"
        self.assertEqual(self.check(),self.report)
        self.feedback["metrics"]["sample_count"]=29
        self.assertIsNone(self.check())
        self.metrics(60,120)
        self.feedback["metrics"]["p50_breach"]=False
        self.assertIsNone(self.check())

    def test_partial_and_independent_delivery(self):
        self.metrics(60,None)
        self.feedback.update(complete=False,status="WARN")
        self.report["complete"]=False
        self.assertEqual(self.check(2),self.report)
        self.assertEqual({x[1][1] for x in self.sent},{"ci.pr_feedback","monitor.report"})
        self.feedback.update(status="UNREAD")
        self.metrics(None,None)
        self.check(2)
        self.assertIn("ci.pr_feedback",self.state["active"].values())
        self.sent.clear()
        v.watchdog(routes,self.state,now+timedelta(hours=25),self.send)
        self.assertEqual(self.sent[0][0],routes["alternate"])
        self.assertEqual(self.sent[0][1][1],"monitor.heartbeat")
        self.rows[-1]["status"]="FAIL"
        self.check(2,lambda sink,item: False)
        self.assertEqual(set(self.state["pending"].values()),{routes["primary"],routes["alternate"]})
        v.watchdog(routes,self.state,now,self.send)
        self.assertEqual(self.sent[-1][1][1],"monitor.delivery")
        self.assertEqual(set(self.state["pending"].values()),{routes["primary"]})
        self.check(2)
        self.assertFalse(self.state["pending"])

    def test_review(self):
        row=dict(repo=repo,id="ci.job_limits",at=now,confirmed_defects=["a"],escapes=["a"],
                 false_positives=[],runner_minutes=3,feedback_seconds=6)
        summary=v.rule_review(routes,[row,row,dict(row,at=now-timedelta(days=30))],now)
        self.assertEqual(summary[row["id"]],dict(confirmed_defects=1,escapes=1,false_positives=0,
                                               runner_minutes=6,feedback_seconds=12))

    def test_protected_audit(self):
        from contextlib import redirect_stdout
        jobs=[dict(name="Unit "+str(i)+"/2",started_at=stamp,completed_at="2026-12-16T00:00:"+s+"Z",
                   conclusion="success") for i,s in [(1,"16"),(2,"04")]]
        tree={"tests/control":"a"*40}
        ref=dict(toolchain="a"*64,run_id=1,files={"tests/control":2,"tests/old":10},
                 controls=tree,critical_seconds=10)
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ,GITHUB_STEP_SUMMARY=tmp+"/summary"), patch.object(
            v,"github",return_value=json.dumps(routes|dict(reference=ref))) as api, redirect_stdout(io.StringIO()) as out:
            v.audit_costs(dict(jobs=jobs,tree=tree,run=dict(attempt=1)),dict(repository=repo,base_sha="base"),
                          budget,{"tests/control":2,"tests/new":14},[],ref["toolchain"],"full")
            self.assertTrue(api.call_args.args[0].endswith("?ref=base"))
            alerts=[json.loads(line.removeprefix("::warning::")) for line in out.getvalue().splitlines()]
            self.assertEqual([row["id"] for row in alerts],["ci.shard_skew","ci.cost_drift"])
            self.rows[:]=[r for r in self.rows if r["id"]!="ci.shard_skew"]+alerts
            self.check()
            self.assertEqual(len(self.sent),2)

    def test_drift(self):
        tree={"tests/control":"a"*40}
        base={"tests/control":2,"tests/original":10}
        ref=dict(files=base,controls=tree,run_id=1,critical_seconds=10)
        previous=base
        for i in range(1,5):
            files={"tests/control":2,"tests/rename"+str(i):6,"tests/split":4+i}
            result=v.drift(budget,ref,files,previous,tree,10+i)
            self.assertFalse(result["previous"]["breach"])
            self.assertEqual(result["layout"]["breach"],i>=3)
            self.assertEqual(result["cohort"]["seconds"],i)
            self.assertEqual(result["critical"]["breach"],i>=3)
            previous=files
        common=v.drift(budget,ref,{"tests/control":4,"tests/rename":20},base,tree,20)
        self.assertTrue(common["runner_slowdown"])
        self.assertFalse(common["breach"])
        with self.assertRaises(v.EvidenceError):
            v.drift(budget,ref,files,previous,{},10)
        self.assertEqual(ref["files"],base)

    def test_shards(self):
        self.assertFalse(v.shard_skew([15,5])["breach"])
        self.assertTrue(v.shard_skew([15.01,4.99])["breach"])
        jobs=[dict(name="Unit "+str(i)+"/2",started_at=stamp,completed_at="2026-12-16T00:00:"+s+"Z",
                   conclusion="success") for i,s in [(1,"16"),(2,"04")]]
        self.assertTrue(v.shard_costs(jobs)["Unit"]["breach"])
        with self.assertRaises(v.EvidenceError):
            v.shard_costs(jobs[:1])

    def test_cache(self):
        from contextlib import chdir, redirect_stdout
        for kind,path in [("modules","node_modules/tool"),("services","services/api/dist/a.js")]:
            with tempfile.TemporaryDirectory() as tmp,chdir(tmp),patch.dict(os.environ,
                    RUNNER_TEMP=tmp,CACHE_KEY="first",EXPECTED_KEY="first",GITHUB_OUTPUT="output"):
                target=Path(path)
                target.parent.mkdir(parents=True)
                target.write_text("clean")
                cache.main("seal",kind)
                cache.main("restore",kind)
                self.assertEqual(Path("output").read_text(),"verified=true\n")
                self.assertEqual(target.read_text(),"clean")
                if kind=="modules":
                    os.environ["CACHE_KEY"]="other"
                else:
                    target.write_text("corrupt")
                with redirect_stdout(io.StringIO()) as stream:
                    cache.main("restore",kind)
                self.assertFalse(target.exists())
                self.assertTrue(Path("output").read_text().endswith("verified=false\n"))
                event=json.loads(stream.getvalue().removeprefix("::warning::"))
                self.assertEqual(event["metrics"]["fallback"],"uncached")
                self.rows.append(event)
                self.check()
                self.assertEqual(self.sent[-1][1][1],"ci.cache_mismatch")
                self.rows.pop()

unittest.main()
`,
  ]);
});
