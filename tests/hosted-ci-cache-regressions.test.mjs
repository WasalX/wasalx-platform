import assert from "node:assert/strict";
import test from "node:test";
import {
  assertWorkflowCacheContracts,
  cacheRestore,
  nodeSetup,
  readCacheContractInputs,
} from "./hosted-ci-support.mjs";

const cacheContractRegressions = [
  [
    "a clean checkout after dependency seeding but before lint",
    /seed-caches.*workspace dependencies/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
      steps.splice(
        steps.findIndex((step) => step.id === "pnpm") + 1,
        0,
        structuredClone(steps[0]),
      );
    },
  ],
  [
    "a PR cleanup before the last workspace consumer",
    /checks.*workspace dependencies/u,
    (workflows) => {
      const { steps } = workflows["ci.yml"].jobs.checks;
      const index = steps.findIndex(
        (step) => step.run === "pnpm exec tsc --noEmit",
      );
      assert(index > 0);
      steps.splice(index, 0, {
        if: "github.event_name == 'pull_request' && matrix.mode == 'typecheck'",
        run: "git clean -ffdx",
      });
    },
  ],
  [
    "a clean after fetching the pinned add-on",
    /seed-zammad-cache.*pinned add-on/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
      steps.splice(-1, 0, structuredClone(steps[0]), {
        uses: "./.github/actions/ci-pnpm",
      });
    },
  ],
  [
    "unary negation of the cache output before equality",
    /seed-caches.*eslint.*restore/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
      steps.find((step) => step.id === "eslint-cache").if =
        "${{ !steps.workflow-tool-cache.outputs.cache-hit == true }}";
    },
  ],
  ...[
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "patches/**",
  ].map((input) => [
    "an unqualified comparison hash input " + input,
    /typescript-comparison.*hashFiles.*checkout/u,
    (workflows) => {
      const restore =
        workflows["typescript-comparison.yml"].jobs[
          "typescript-comparison"
        ].steps.find(cacheRestore);
      restore.with.key = restore.with.key.replace(
        "'candidate/" + input + "'",
        "'" + input + "'",
      );
    },
  ]),
  [
    "an intervening assignment to the exported store path",
    /typescript-comparison.*PNPM_STORE_PATH/u,
    (workflows) => {
      const { steps } =
        workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
      steps.splice(steps.findIndex(cacheRestore), 0, {
        run: 'echo "PNPM_STORE_PATH=$RUNNER_TEMP/other-store" >> "$GITHUB_ENV"',
      });
    },
  ],
  [
    "a PR checkout cleaning restored infrastructure tools",
    /infra-validate.*pull_request.*restore.*infra-tools/u,
    (workflows) => {
      const { steps } = workflows["ci.yml"].jobs["infra-validate"];
      const checkout = {
        ...steps[0],
        if: "github.event_name == 'pull_request'",
      };
      steps.splice(steps.findIndex(cacheRestore) + 1, 0, checkout);
    },
  ],
  ...["step", "job", "workflow"].map((scope) => [
    `a selector running below the checkout via ${scope} settings`,
    /seed-selection.*checkout root/u,
    (workflows) => {
      const workflow = workflows["cache-seed.yml"];
      const job = workflow.jobs["seed-selection"];
      if (scope === "step")
        job.steps.find((step) => step.id === "select")["working-directory"] =
          "scripts";
      else if (scope === "job")
        job.defaults = { run: { "working-directory": "scripts" } };
      else {
        workflow.defaults.run["working-directory"] = "scripts";
        for (const seed of ["seed-caches", "seed-zammad-cache"]) {
          workflow.jobs[seed].defaults = { run: { "working-directory": "." } };
        }
      }
    },
  ]),
  [
    "a miss compared to boolean false in the ESLint restore guard",
    /seed-caches.*eslint.*restore/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
      steps.find((step) => step.id === "eslint-cache").if =
        "steps.workflow-tool-cache.outputs.cache-hit != false";
    },
  ],
  [
    "a quoted store override during dependency population",
    /seed-caches.*store path/u,
    (_workflows, actions) => {
      const { steps } = actions["./.github/actions/ci-pnpm"].runs;
      const install = steps.find((step) => step.run?.includes("pnpm install"));
      install.run = install.run.replace(
        "--fetch-retries=2",
        "'--store-dir' .elsewhere --fetch-retries=2",
      );
    },
  ],
  [
    "a quoted store option on the candidate reader",
    /typescript-comparison.*store path/u,
    (workflows) => {
      const { steps } =
        workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
      const candidate = steps.find((step) => step.id === "compare");
      candidate.run = candidate.run.replace(
        "pnpm install",
        'pnpm install "--store-dir=.elsewhere"',
      );
    },
  ],
  [
    "a missing store fallback after a lockfile change",
    /pnpm-.*main writer/u,
    (_workflows, actions) => {
      const { steps } = actions["./.github/actions/ci-pnpm"].runs;
      delete steps.find((step) => step.id === "store").with["restore-keys"];
    },
  ],
  [
    "a missing comparison store fallback after a lockfile change",
    /typescript-comparison.*pnpm-.*main writer/u,
    (workflows) => {
      const { steps } =
        workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
      delete steps.find(cacheRestore).with["restore-keys"];
    },
  ],
  [
    "a clean checkout between infrastructure preparation and save",
    /infra-tools.*consecutive/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
      const index = steps.findIndex((step) => step.id === "infra-tool-cache");
      steps.splice(index + 2, 0, structuredClone(steps[0]));
    },
  ],
  [
    "a skipped seed selector on main pushes",
    /seed-selection.*select.*push/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-selection"];
      steps.find((step) => step.id === "select").if =
        "github.event_name == 'schedule'";
    },
  ],
  [
    "an ESLint miss after a workflow tool hit",
    /seed-caches.*eslint.*restore/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
      steps.find((step) => step.id === "eslint-cache").if =
        "steps.workflow-tool-cache.outputs.cache-hit != 'true'";
    },
  ],
  [
    "a service dependency exported from the wrong output of pnpm",
    /service.*dependency/iu,
    (_workflows, actions) => {
      actions["./.github/actions/ci-pnpm"].outputs["dependency-key"].value =
        "${{ steps.pnpm.outputs.store }}";
    },
  ],
  [
    "a service build environment bound to the wrong input",
    /service.*dependency/iu,
    (_workflows, actions) => {
      const key = actions["./.github/actions/ci-pnpm"].runs.steps.find(
        (step) => step.id === "build-key",
      );
      key.env.DEPENDENCY_KEY = "${{ inputs.seed-dependencies }}";
    },
  ],
  [
    "identical SHA templates without an ESLint fallback",
    /checks.*eslint.*main writer/u,
    (workflows) => {
      for (const job of [
        workflows["ci.yml"].jobs.checks,
        workflows["cache-seed.yml"].jobs["seed-caches"],
      ]) {
        delete job.steps.find((step) => step.id === "eslint-cache").with[
          "restore-keys"
        ];
      }
    },
  ],
  [
    "a candidate install using a different store option",
    /typescript-comparison.*store path/u,
    (workflows) => {
      const { steps } =
        workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
      const candidate = steps.find((step) => step.id === "compare");
      candidate.run = candidate.run.replace(
        "pnpm install",
        "pnpm install --store-dir .other-store",
      );
    },
  ],
  [
    "a candidate install in the baseline checkout",
    /typescript-comparison.*store path/u,
    (workflows) => {
      const { steps } =
        workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
      steps.find((step) => step.id === "compare")["working-directory"] =
        "baseline";
    },
  ],
  [
    "an install-only store environment override",
    /store path/u,
    (_workflows, actions) => {
      const install = actions["./.github/actions/ci-pnpm"].runs.steps.find(
        (step) => step.run?.includes("pnpm install"),
      );
      install.env.npm_config_store_dir = ".other-store";
    },
  ],
  [
    "an infrastructure population path override",
    /seed-zammad-cache.*infrastructure.*path/u,
    (workflows) => {
      const { steps } = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
      steps.find((step) => step.run?.includes("validate-infra.sh")).env = {
        WASALX_INFRA_TOOL_CACHE: "elsewhere",
      };
    },
  ],
  [
    "a nested nightly Buildx reader without a download",
    /zammad-compatibility.*preceding.*restore.*buildx/u,
    (_workflows, actions) => {
      const restore =
        actions["./.github/actions/ci-buildx"].runs.steps.find(cacheRestore);
      restore.if = "github.workflow != 'nightly-install'";
    },
  ],
  [
    "an orphaned store prefix in another workflow",
    /typescript-comparison.*main writer/u,
    (workflows) => {
      const job =
        workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
      const restore = job.steps.find(cacheRestore);
      restore.with.key = restore.with.key.replace(/^pnpm-/u, "pnpm-v2-");
      restore.with["restore-keys"] = restore.with["restore-keys"].replace(
        /^pnpm-/u,
        "pnpm-v2-",
      );
    },
  ],
  [
    "a mismatched runtime in the module seed",
    /(?:compatibility|rehearse).*pnpm-modules.*main writer/u,
    (workflows) => {
      const seed = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
      seed.steps.find(nodeSetup).with["node-version"] = "24.99.0";
    },
  ],
  [
    "a later infrastructure reader missing its PR restore",
    /infra-validate.*Validate infrastructure.*restore/u,
    (workflows) => {
      const job = workflows["ci.yml"].jobs["infra-validate"];
      const scheduleOnly = "github.event_name == 'schedule'";
      job.steps.find(cacheRestore).if = scheduleOnly;
      job.steps.find(
        (step) => step.name === "Prepare pinned infrastructure tools",
      ).if = scheduleOnly;
    },
  ],
  [
    "a Buildx writer without archive preparation on pushes",
    /seed-zammad-cache.*buildx.*population/u,
    (_workflows, actions) => {
      const prepare = actions["./.github/actions/ci-buildx"].runs.steps.find(
        (step) => step.run?.includes("prepare-buildx-cache.sh"),
      );
      prepare.if = "github.event_name == 'schedule'";
    },
  ],
  [
    "a service cache writer without its build on pushes",
    /(?:seed-caches|typecheck).*services-build.*population/u,
    (_workflows, actions) => {
      const build = actions["./.github/actions/ci-pnpm"].runs.steps.find(
        (step) => step.name === "Build services",
      );
      build.if += " && github.event_name == 'schedule'";
    },
  ],
  [
    "a service fallback output that differs from the key prefix",
    /service.*fallback.*prefix/iu,
    (_workflows, actions) => {
      const key = actions["./.github/actions/ci-pnpm"].runs.steps.find(
        (step) => step.id === "build-key",
      );
      key.run = key.run.replace("prefix=%s", "prefix=legacy-%s");
    },
  ],
  [
    "a different configured store path in the comparison job",
    /typescript-comparison.*main writer.*cache path/u,
    (workflows) => {
      const job =
        workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
      job.env.npm_config_store_dir = "/tmp/isolated-pnpm-store";
    },
  ],
  [
    "a Zammad restore restricted to the seed",
    /zammad-compatibility.*preceding.*restore/u,
    (_workflows, actions) => {
      actions["./.github/actions/zammad-compat-image"].runs.steps.find(
        (step) => step.id === "layers",
      ).if = "inputs.seed == 'true'";
    },
  ],
  [
    "a lookup-only service restore on PRs",
    /checks.*preceding.*restore.*services-build/u,
    (_workflows, actions) => {
      actions["./.github/actions/ci-pnpm"].runs.steps.find(
        (step) => step.id === "services",
      ).with["lookup-only"] = true;
    },
  ],
  [
    "a seed checkout skipped on main pushes",
    /seed-zammad-cache.*checkout/u,
    (workflows) => {
      const seed = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
      seed.steps.find((step) => step.uses?.startsWith("actions/checkout@")).if =
        "github.event_name == 'schedule'";
    },
  ],
];

for (const [name, diagnostic, mutate] of cacheContractRegressions) {
  test("cache contracts reject " + name, async () => {
    const [workflows, actions, scripts, configs] =
      await readCacheContractInputs();
    mutate(workflows, actions);
    assert.throws(
      () => assertWorkflowCacheContracts(workflows, actions, scripts, configs),
      diagnostic,
    );
  });
}
