#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

step=$(ruby -ryaml -e '
  action = YAML.safe_load_file(ARGV.fetch(0))
  puts action.fetch("runs").fetch("steps").find { |step| step["id"] == "pnpm" }.fetch("run")
' .github/actions/ci-pnpm/action.yml)
comparison=$(ruby -ryaml -e '
  workflow = YAML.safe_load_file(ARGV.fetch(0), aliases: true)
  steps = workflow.fetch("jobs").fetch("typescript-comparison").fetch("steps")
  puts steps.find { |step| step["name"] == "Enable pinned pnpm" }.fetch("run")
' .github/workflows/ci.yml)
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
if [[ "${STORE_HAS_NUL:-}" == 1 ]]; then
  printf '%s\000\n' "$STORE_OUTPUT"
  exit 0
fi
printf '%s' "$STORE_OUTPUT"
BASH
chmod +x "$scratch/corepack" "$scratch/pnpm"

export PATH="$scratch:$PATH" MODULES_HASH=fixture RUNNER_PLATFORM=fixture
export GITHUB_OUTPUT="$scratch/usable-output" MANAGER_FAILURE=""
store='/fixture store/manager (1)/v11'
export STORE_OUTPUT="$store"$'\n'
bash -e -o pipefail -c "$step"
grep -Fxq "store=$store" "$GITHUB_OUTPUT"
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

failed=0
export MANAGER_FAILURE=""
for caller in cache comparison; do
  if [[ "$caller" == cache ]]; then
    script=$step
    key=store
  else
    script=$comparison
    key=PNPM_STORE_PATH
  fi
  export GITHUB_OUTPUT="$scratch/$caller-output" GITHUB_ENV="$scratch/$caller-env"
  for input in valid empty multiline trailing-blank relative nul; do
    rm -f -- "$GITHUB_OUTPUT" "$GITHUB_ENV"
    export STORE_HAS_NUL=""
    case "$input" in
    valid)
      export STORE_OUTPUT="$store"$'\n'
      ;;
    empty)
      export STORE_OUTPUT=""
      ;;
    multiline)
      export STORE_OUTPUT="$store"$'\n/another\n'
      ;;
    trailing-blank)
      export STORE_OUTPUT="$store"$'\n\n'
      ;;
    relative)
      export STORE_OUTPUT='relative/store'
      ;;
    nul)
      export STORE_OUTPUT="$store" STORE_HAS_NUL=1
      ;;
    esac
    status=0
    bash -e -o pipefail -c "$script" >"$scratch/store-log" 2>&1 || status=$?
    if [[ "$input" == valid ]]; then
      target=$GITHUB_OUTPUT
      if [[ "$caller" == comparison ]]; then target=$GITHUB_ENV; fi
      if [[ "$status" == 0 ]] && grep -Fxq "$key=$store" "$target"; then
        printf '%s accepted a valid absolute store path.\n' "$caller"
        continue
      fi
    elif [[ "$status" == 1 && ! -e "$GITHUB_OUTPUT" && ! -e "$GITHUB_ENV" ]] &&
      grep -Fxq '::error::pnpm store lookup must return one absolute path.' "$scratch/store-log"; then
      printf '%s rejected %s store output before publishing it.\n' "$caller" "$input"
      continue
    fi
    printf '::error::%s failed the %s store output contract (exit %s).\n' "$caller" "$input" "$status"
    failed=1
  done
done

selector=$(ruby -ryaml -e '
  workflow = YAML.safe_load_file(ARGV.fetch(0), aliases: true)
  steps = workflow.fetch("jobs").fetch("changes").fetch("steps")
  puts steps.find { |step| step["id"] == "typescript-comparison" }.fetch("run")
' .github/workflows/ci.yml)
fixture="$scratch/selection-fixture"
git init -q --template= "$fixture"
git -C "$fixture" config user.name Fixture
git -C "$fixture" config user.email fixture@example.invalid
git -C "$fixture" commit -q --allow-empty -m Base
helper=.github/actions/ci-pnpm/bootstrap.sh
mkdir -p "$fixture/${helper%/*}"
printf 'fixture\n' >"$fixture/$helper"
git -C "$fixture" add -- "$helper"
git -C "$fixture" commit -q -m 'Change only the bootstrap helper'
if (cd "$fixture" && BASE=$(git rev-parse HEAD^1) GITHUB_OUTPUT="$scratch/selection-output" bash -e -o pipefail -c "$selector") &&
  grep -Fxq 'needed=true' "$scratch/selection-output"; then
  printf 'A helper-only diff selected TypeScript comparison.\n'
else
  printf '::error::A helper-only diff did not select TypeScript comparison.\n'
  failed=1
fi
exit "$failed"
