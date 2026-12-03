# Development commands

How to set up, run and test WasalX locally. Release checks run in [CI](../DELIVERY.md#checks). See the [guide to driving the running app](verification.md).

- Set up with a supported Node.js version and the pnpm version pinned in [package.json](../package.json). Run `corepack enable` and `pnpm install --frozen-lockfile`.
- Use `pnpm run docker:up` for the fixture-backed local stack. Supply the required development values from [.env.example](../.env.example) in a local environment. The stack includes PostgreSQL, Redis, the secret sidecar, the control API, and workers. Use `pnpm run docker:down` to stop it.
- Use `pnpm run dev` to run the portal from source with the dependencies needed by the journey. The full Compose profile adds Keycloak, object storage, provider adapters, and Zammad. Start it with `docker compose -f compose.yaml -f compose.full.yaml --profile full up --build`. Use disposable data and supply the values required by that profile.
- Build the portal with `pnpm run build` and the services with `pnpm run build:services`.
- For affected checks, use `pnpm run lint`, `pnpm run typecheck`, and the relevant test runner. For one Node test file, use `node --test tests/<file>.test.mjs` after building its prerequisites.
- On Windows, put `jq` on your PATH. In Git Bash, run `jq --version` before running `node --test tests/hosted-ci.test.mjs` from the same shell.
- Run `pnpm run format <paths>` to format JavaScript, TypeScript, or CSS and `pnpm run format:check <paths>` to check formatting. See [source checks](../DELIVERY.md#source-checks) for the other languages.
- Run `bash scripts/test-docker-stack.sh --preflight` for the installer DEV recreatability test. The preflight supplies
  `WASALX_SMOKE_IMAGES` from the smoke image list and runs the test without building images.
- Run the root suite with `pnpm test`. Unit tests require a Ruby toolchain for the add-on. Database integration uses `pnpm run test:postgres` with disposable PostgreSQL and both admin and application database URLs. `pnpm run test:e2e` runs the application harness tests followed by Playwright Chromium with its fixture services.
- The isolated application E2E fixture server sends `Connection: close` on each HTTP response so Playwright pass-through requests cannot reuse sockets as the server expires them. Team pass-through failures still log the client socket and matching server events.
- Browser journeys wait for the state under test. Use the [shared readiness helper](../tests/helpers/browser-readiness.mjs) for keyboard activation, bounding boxes and scoped axe audits. Pair file-chooser keyboard activation with the listener and verify focus on the intended input. For a reload or captured request, wait for the operation's settled UI state or its matching request before navigating or reading recorded data. The [hosted Unit guard](../tests/browser-readiness.test.mjs) covers Playwright specs, their fixtures and the synthetic browser drivers.
- Run the mounted Zammad sidebar harness separately from the root suite. Use the Node.js version pinned in the [compatibility workflow](../.github/workflows/zammad-compatibility.yml). From the repository root, run `pnpm run zammad:fetch`, `pnpm --dir .zammad-addon/tests/zammad-sidebar-component install --frozen-lockfile`, then `node --test tests/zammad-sidebar-component-harness.test.mjs`.
