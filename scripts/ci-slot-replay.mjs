import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";

const observed = new URL(
  "../tests/fixtures/merge-group-slot-timings.json",
  import.meta.url,
);
const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const needs = (job) => [job.needs ?? []].flat();

export function jobSlots(job) {
  const group = job.concurrency?.group;
  if (typeof group !== "string") return [];
  if (/^(?:wasalx-slot-\d{2}|release-main)$/u.test(group)) return [group];
  const matrix =
    /^wasalx-slot-\$\{\{ fromJSON\('(\["\d{2}"(?:,"\d{2}")*\])'\)\[strategy\.job-index\] \|\| '(\d{2})' \}\}$/u.exec(
      group,
    );
  if (!matrix || !job.strategy?.matrix) return [];
  return [...JSON.parse(matrix[1]), matrix[2]].map(
    (slot) => "wasalx-slot-" + slot,
  );
}

export function mergeGroupReplay(depths = [1, 2], currentSample) {
  assert(
    depths.every((depth) => Number.isInteger(depth) && depth > 0),
    "Build depths must be positive integers",
  );
  const historical = currentSample === undefined;
  const sample = historical
    ? JSON.parse(readFileSync(observed, "utf8"))
    : currentSample;
  const ci = parse(read("../.github/workflows/ci.yml")).jobs;
  const portal = "portal-integration";
  if (!historical) {
    assert.equal(
      sample.event,
      "merge_group",
      "Current replay requires an observed merge-group run",
    );
    assert(Number.isSafeInteger(sample.run) && sample.run > 0, "Missing GitHub run ID");
    assert(
      needs(ci["ci-gate"]).includes(portal),
      "ci-gate must depend on portal integration",
    );
    const required = new Set(needs(ci[portal]));
    for (const id of required) {
      assert(
        sample.jobs.some(([key]) => key === id),
        "Missing portal prerequisite: " + id,
      );
      for (const parent of needs(ci[id])) required.add(parent);
    }
    const legs = sample.jobs
      .filter(([key]) => key === portal)
      .map(([, index]) => index);
    assert.deepEqual(
      legs.sort((a, b) => a - b),
      ci[portal].strategy.matrix.suite.map((_, index) => index),
      "Current replay requires observed tenant and platform portal legs",
    );
  }
  const used = new Map(
    Object.entries(ci)
      .filter(([, job]) => job.uses)
      .map(([id, { uses }]) => [
        id,
        parse(read("../" + uses.replace(/^\.\//u, ""))).jobs,
      ]),
  );
  const jobIds = new Set();
  const jobs = sample.jobs.map(([key, index, started, duration, jobId]) => {
    assert(
      Number.isSafeInteger(jobId) && jobId > 0 && !jobIds.has(jobId),
      "Expected a distinct GitHub job ID: " + key,
    );
    assert(
      Number.isSafeInteger(started) && started >= 0 && Number.isSafeInteger(duration) && duration > 0,
      "Expected observed timing in seconds: " + key,
    );
    jobIds.add(jobId);
    const [parent, child] = key.split("/");
    const job = child ? used.get(parent)?.[child] : ci[parent];
    assert(job?.["runs-on"], "Unknown runner job " + key);
    const slots = jobSlots(job);
    const slot = historical && key === portal
      ? "wasalx-slot-09"
      : (slots[index] ?? slots.at(-1));
    assert(
      slot || (!historical && key === portal && !job.concurrency),
      "No fixed slot for " + key,
    );
    const parents = child
      ? [...needs(ci[parent]), ...needs(job).map((id) => parent + "/" + id)]
      : needs(job);
    return { key, slot, started, duration, parents };
  });
  for (const job of jobs) {
    job.dependencies = jobs.flatMap(({ key }, index) =>
      job.parents.some(
        (parent) => key === parent || key.startsWith(parent + "/"),
      )
        ? [index]
        : [],
    );
    const lastDependency = Math.max(
      0,
      ...job.dependencies.map(
        (index) => jobs[index].started + jobs[index].duration,
      ),
    );
    job.delay = Math.max(0, job.started - lastDependency);
  }
  if (historical) {
    const gate = jobs.findIndex((job) => job.key === "ci-gate");
    assert(gate >= 0, "Historical timing sample must contain ci-gate");
    return {
      run: sample.run,
      portalLayout: "historical-unsplit",
      runnerSeconds: jobs.reduce((sum, job) => sum + job.duration, 0),
      gates: depths.map((depth) => replay(jobs, [gate], depth)),
    };
  }
  const portalJobs = jobs.flatMap(({ key }, index) => key === portal ? [index] : []);
  return {
    run: sample.run,
    portalLayout: "current-split",
    portalCompletionSeconds: depths.map((depth) => replay(jobs, portalJobs, depth)),
  };
}

function replay(jobs, completionJobs, depth) {
  // All copies arrive together. Preserve each job's measured delay after its needs finish.
  const finished = Array.from({ length: depth }, () => Array(jobs.length));
  const pending = finished.flatMap((_, run) =>
    jobs.map((job, index) => ({ job, run, index })),
  );
  const available = new Map();
  while (pending.length) {
    let next = -1;
    let earliest = Infinity;
    for (const [index, { job, run }] of pending.entries()) {
      const endTimes = job.dependencies.map(
        (dependency) => finished[run][dependency],
      );
      if (endTimes.includes(undefined)) continue;
      const ready = Math.max(0, ...endTimes) + job.delay;
      if (ready < earliest) {
        next = index;
        earliest = ready;
      }
    }
    assert(next >= 0, "No runnable job in the measured dependency graph");
    const [{ job, run, index }] = pending.splice(next, 1);
    const end = Math.max(earliest, available.get(job.slot) ?? 0) + job.duration;
    finished[run][index] = end;
    if (job.slot) available.set(job.slot, end);
  }
  return finished.map((times) => Math.max(...completionJobs.map((index) => times[index])));
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const { values, positionals: depths } = parseArgs({
    options: { sample: { type: "string" } },
    allowPositionals: true,
  });
  const sample = values.sample === undefined
    ? undefined
    : JSON.parse(readFileSync(values.sample, "utf8"));
  console.log(
    JSON.stringify(
      mergeGroupReplay(depths.length ? depths.map(Number) : undefined, sample),
    ),
  );
}
