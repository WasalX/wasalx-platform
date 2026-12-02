#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

step=$(ruby -ryaml -e '
  action = YAML.safe_load_file(ARGV.fetch(0))
  puts action.fetch("runs").fetch("steps").find { |step| step["id"] == "pnpm" }.fetch("run")
' .github/actions/ci-pnpm/action.yml)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

cat >"$scratch/corepack" <<'BASH'
#!/usr/bin/env bash
if [[ "$1" == install && -n "$MANAGER_FAILURE" ]]; then
  echo 'raw registry fixture diagnostic' >&2
  exit "$MANAGER_FAILURE"
fi
BASH
cat >"$scratch/pnpm" <<'BASH'
#!/usr/bin/env bash
[[ "$*" == 'store path --silent' ]] || exit 1
printf 'fixture-store\n'
BASH
chmod +x "$scratch/corepack" "$scratch/pnpm"

export PATH="$scratch:$PATH" MODULES_HASH=fixture RUNNER_PLATFORM=fixture
export GITHUB_OUTPUT="$scratch/usable-output" MANAGER_FAILURE=""
bash -e -o pipefail -c "$step"
grep -Fxq 'store=fixture-store' "$GITHUB_OUTPUT"
printf 'Usable manager published the store output.\n'

export GITHUB_OUTPUT="$scratch/unavailable-output" MANAGER_FAILURE=42
status=0
bash -e -o pipefail -c "$step" >"$scratch/unavailable-log" 2>&1 || status=$?
if [[ "$status" != 42 || -e "$GITHUB_OUTPUT" ]] ||
  ! grep -Fxq '::error::Could not install the pinned manager (exit 42)' "$scratch/unavailable-log" ||
  grep -Fq 'raw registry fixture diagnostic' "$scratch/unavailable-log"; then
  printf '::error::Unavailable manager failed the bootstrap contract (exit %s).\n' "$status"
  exit 1
fi
printf 'Unavailable manager reported the install failure without publishing cache outputs.\n'
