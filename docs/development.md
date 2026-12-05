# Development commands

How to set up, run and test WasalX locally. Release checks run in [CI](../DELIVERY.md#checks). See the [guide to driving the running app](verification.md).

- Set up with a supported Node.js version and the pnpm version pinned in [package.json](../package.json). Run `corepack enable` and `pnpm install --frozen-lockfile`.
- Use `pnpm run docker:up` for the fixture-backed local stack. Supply the required development values from [.env.example](../.env.example) in a local environment. The stack includes PostgreSQL, Redis, the secret sidecar, the control API, and workers. Use `pnpm run docker:down` to stop it.
- Use `pnpm run dev` to run the portal from source with the dependencies needed by the journey. The full Compose profile adds Keycloak, object storage, provider adapters, and Zammad. Start it with `docker compose -f compose.yaml -f compose.full.yaml --profile full up --build`. Use disposable data and supply the values required by that profile.
- WasalX images use the repository pnpm pin. Partial workspace installs and deployments set [allowUnusedPatches](https://github.com/pnpm/pnpm/blob/v11.21.0/pnpm11/patching/config/src/verifyPatches.ts) in their container copy of the workspace manifest. The root lockfile still binds patches for installed packages. The portal image build checks both installed security patches. The full Zammad image reads the toolchain pin from its upstream Zammad image. Image builds package linked workspace dependencies with their production dependencies and check imports in the final image.
- Build the portal with `pnpm run build` and the services with `pnpm run build:services`.
- For affected checks, use `pnpm run lint`, `pnpm run typecheck`, and the relevant test runner. For one Node test file, use `node --test tests/<file>.test.mjs` after building its prerequisites.
- On Windows, put `jq` on your PATH. In Git Bash, run `jq --version` before running `node --test tests/hosted-ci.test.mjs` from the same shell.
- Run `pnpm run format <paths>` to format JavaScript, TypeScript, or CSS and `pnpm run format:check <paths>` to check formatting. See [source checks](../DELIVERY.md#source-checks) for the other languages.
- Run `bash scripts/test-docker-stack.sh --smoke-model` to check the DEV and smoke Compose models without building images.
  After installing workspace dependencies, build the mailer with `pnpm --filter @wasalx/invitation-mailer... -r build`
  and run `bash scripts/test-docker-stack.sh --preflight` to also check startup against an isolated SMTP sink and webhook
  stand-in. The SMTP check generates a test CA with OpenSSL. The `dev-install-dryrun` PR job uses the same pinned
  Compose binary for these startup checks and the container installer checks.
- Run the root suite with `pnpm test`. Unit tests require a Ruby toolchain for the add-on. Database integration uses `pnpm run test:postgres` with disposable PostgreSQL and both admin and application database URLs. `pnpm run test:e2e` runs the application harness tests followed by Playwright Chromium with its fixture services.
- Run `node --test tests/group-designation-cleanup.test.mjs` after installing dependencies to check PostgreSQL fixture cleanup without starting the database. The group designation and workspace receipt fixtures fail on cleanup errors after a successful run and preserve the original test error when both steps fail.
- The Playwright runner import-closure test requires `node` on your PATH. The corresponding-source pin test requires `/bin/bash` on POSIX systems and Git Bash installed under `ProgramFiles` on Windows.
- The isolated application E2E fixture server sends `Connection: close` on each HTTP response so Playwright pass-through requests cannot reuse sockets as the server expires them. Team pass-through failures still log the client socket and matching server events.
- Run the mounted Zammad sidebar harness separately from the root suite. Use the Node.js version pinned in the [compatibility workflow](../.github/workflows/zammad-compatibility.yml). Run `pnpm run zammad:fetch` from the repository root. In `.zammad-addon/tests/zammad-sidebar-component`, run `pnpm install --frozen-lockfile` so Corepack reads the add-on's pin. Return to the repository root and run `node --test tests/zammad-sidebar-component-harness.test.mjs`.
