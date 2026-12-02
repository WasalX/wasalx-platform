import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const observed = new URL(
  "../tests/fixtures/merge-group-slot-timings.json",
  import.meta.url,
);
const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const needs = (job) => [job.needs ?? []].flat();

export function jobSlots(job, event = "merge_group") {
  const group = job.concurrency?.group;
  if (typeof group !== "string") return [];
  if (/^(?:wasalx-slot-\d{2}|release-main)$/u.test(group)) return [group];
  let expression = /^wasalx-slot-\$\{\{ (.+) \}\}$/u.exec(group)?.[1];
  if (!expression) return [];
  const eventSlots =
    /^github\.event_name == 'pull_request' && ('\d{2}'|\(.+\)) \|\| ('\d{2}'|\(.+\))$/u.exec(
      expression,
    );
  if (eventSlots) {
    const selected = eventSlots[event === "pull_request" ? 1 : 2];
    expression = selected.slice(1, -1);
    if (selected.startsWith("'")) return ["wasalx-slot-" + expression];
  }
  const matrix =
    /^fromJSON\('(\["\d{2}"(?:,"\d{2}")*\])'\)\[strategy\.job-index\] \|\| '(\d{2})'$/u.exec(
      expression,
    );
  if (!matrix || !job.strategy?.matrix) return [];
  return [...JSON.parse(matrix[1]), matrix[2]].map(
    (slot) => "wasalx-slot-" + slot,
  );
}

export function mergeGroupReplay(depths = [1, 2]) {
  assert(
    depths.every((depth) => Number.isInteger(depth) && depth > 0),
    "Build depths must be positive integers",
  );
  const sample = JSON.parse(readFileSync(observed, "utf8"));
  const ci = parse(read("../.github/workflows/ci.yml")).jobs;
  const used = new Map(
    Object.entries(ci)
      .filter(([, job]) => job.uses)
      .map(([id, { uses }]) => [
        id,
        parse(read("../" + uses.replace(/^\.\//u, ""))).jobs,
      ]),
  );
  // Sample rows end with the GitHub job ID for timing readback.
  const jobs = sample.jobs.map(([key, index, started, duration]) => {
    const [parent, child] = key.split("/");
    const job = child ? used.get(parent)?.[child] : ci[parent];
    assert(job?.["runs-on"], "Unknown runner job " + key);
    const slots = jobSlots(job);
    const slot = slots[index] ?? slots.at(-1);
    assert(
      slot || job.concurrency?.group === "privacy-scan-${{ github.run_id }}",
      "No fixed slot or run-specific privacy group for " + key,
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
  const gate = jobs.findIndex((job) => job.key === "ci-gate");
  assert(gate >= 0, "Timing sample must contain ci-gate");
  return {
    run: sample.run,
    runnerSeconds: jobs.reduce((sum, job) => sum + job.duration, 0),
    gates: depths.map((depth) => replay(jobs, gate, depth)),
  };
}

function replay(jobs, gate, depth) {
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
  return finished.map((times) => times[gate]);
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const depths = process.argv.slice(2);
  console.log(
    JSON.stringify(
      mergeGroupReplay(depths.length ? depths.map(Number) : undefined),
    ),
  );
}
