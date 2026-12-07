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
- Browser journeys wait for the state under test. Use the [shared readiness helper](../tests/helpers/browser-readiness.mjs) for keyboard activation, bounding boxes and axe audits. Call axeOnReady without selectors for a full-page audit. It waits for fonts and finite animations before the audit. Pair file-chooser keyboard activation with the listener and verify focus on the intended input. For a reload or captured request, wait for the operation's settled UI state or its matching request before navigating or reading recorded data. The [hosted Unit guard](../tests/browser-readiness.test.mjs) covers Playwright specs, their fixtures and the synthetic browser drivers.
- In signed portal integration tests, scope primary-view controls to the [hydrated workspace](../tests/e2e/tenant-view-ready.ts) and sidebar controls to the mounted shell. On the platform console, scope content to the visible main and sidebar landmarks, and locate tenant names by their cell role. Find overlays by their visible dialog role so dialogs outside the primary workspace remain reachable.
- Hosted Chromium uses synthetic fixtures to check forced-colors rendering, 390 px Arabic Meta forms, and Team loading at 390 px and 820 px. Keep the capture manifest's producer files, titles and projects aligned with the hosted shards when moving or renaming a screenshot journey.
- Slice 7 viewport checks use disposable fixtures. The administrator Playwright journeys verify group calendar saves at 390 and 820 px and Managed Groups grants at 820 px. The owner Playwright suite covers public theme and invitation fallback navigation at 820 px. The signed tenant integration suite covers tablet Group Inbox access and settings and mailbox writes against simulated providers in English and Arabic.
- In browser tests that send consecutive native scroll keys, register the scroll region's `scrollend` listener before the first key and await the event before pressing the next key. The delivery timeline exercises this sequence in English and Arabic at large text sizes.
- The Zammad mobile compatibility journey waits for the Ticket actions sheet to finish opening before clicking Ticket info. It checks that the sheet closes and the ticket information route commits before opening the WasalX operations tab.
- Run the mounted Zammad sidebar harness separately from the root suite. Use the Node.js version pinned in the [compatibility workflow](../.github/workflows/zammad-compatibility.yml). Run `pnpm run zammad:fetch` from the repository root. In `.zammad-addon/tests/zammad-sidebar-component`, run `pnpm install --frozen-lockfile` so Corepack reads the add-on's pin. Return to the repository root and run `node --test tests/zammad-sidebar-component-harness.test.mjs`.

## Synthetic DEV qualification fixtures

Use the command on the host of an approved synthetic DEV or disposable full Compose stack. Run it after the stack's `zammad-activation` job succeeds. In **WasalX Qualification Workspace**, sign in as the synthetic owner, enable account linking, and finish **WasalX automation access** setup. Choose an active Zammad support team the owner can read and the automation identity can create tickets in. Use that team's numeric ID from the routing catalog.

```sh
node scripts/dev-install/seed-qualification-fixtures.mjs --synthetic-dev <compose-project> <zammad-group-id>
```

The command adds two synced group snapshots, routing rules and team bindings, three historical delivery records, and English and Arabic Inbox tickets with native articles. It reuses the same records on subsequent runs. The fixture connection is revoked and the delivery records have terminal or sent states. **WasalX Isolation Workspace** stays available for empty-state checks.

After seeding, verify Inbox and the routing catalog as the linked owner, then check Groups and Deliveries in English and Arabic. Switch to **WasalX Isolation Workspace** to verify the empty groups and deliveries lists. The PostgreSQL CI scenario checks both seed runs and tenant visibility using a simulated native ticket receipt.
