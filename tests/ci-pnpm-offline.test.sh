#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

install=$(ruby -ryaml -e '
  steps = YAML.safe_load_file(ARGV.fetch(0)).fetch("runs").fetch("steps")
  puts steps.find { |step| step["name"] == "Install workspace dependencies" }.fetch("run")
' .github/actions/ci-pnpm/action.yml)

store=$(pnpm store path --silent)
[[ "$store" == "$HOME/"* && "$store" != *$'\n'* ]]
mkdir -p -- "${store%/*}"
scratch=$(mktemp -d "${store%/*}/offline-cache-test.XXXXXX")
cleanup() {
  if [[ -e "$scratch/store" ]]; then
    if [[ -e "$store" ]]; then mv -- "$store" "$scratch/generated-store"; fi
    mv -- "$scratch/store" "$store"
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
if [[ -e "$store" ]]; then mv -- "$store" "$scratch/store"; fi

mkdir -- "$scratch/empty" "$scratch/restored"
cp -- "$PNPM_CACHE_DIR/lockfile-verified.jsonl" "$scratch/restored/"
# A restored checkout has a different lockfile inode even when the content matches.
cp -p -- pnpm-lock.yaml "$scratch/pnpm-lock.yaml"
mv -- "$scratch/pnpm-lock.yaml" pnpm-lock.yaml

pnpm() {
  timeout --kill-after=2s 15s pnpm "$@" --registry=http://127.0.0.1:1 --fetch-retries=0
}
export -f pnpm
export MODULES_HIT=true

status=0
missing=$(PNPM_CACHE_DIR="$scratch/empty" bash -e -o pipefail -c "$install" 2>&1) || status=$?
if [[ "$status" != 1 || "$missing" != '::error::Missing pnpm lockfile verification record for the workspace dependency cache.' ]]; then
  printf '::error::Expected the cache-hit action to reject the missing record before pnpm (exit %s).\n%s\n' "$status" "$missing"
  exit 1
fi

# Check policy verification explicitly because pnpm can fast-path an up-to-date install.
status=0
pnpm install --frozen-lockfile --offline --lockfile-only --optimistic-repeat-install=false --cache-dir "$scratch/empty" >"$scratch/missing.log" 2>&1 || status=$?
if [[ "$status" != 1 ]] || ! grep -Fq 'ERR_PNPM_NO_OFFLINE_META' "$scratch/missing.log"; then
  printf '::error::Expected pnpm policy verification to reject an empty cache (exit %s).\n' "$status"
  cat "$scratch/missing.log"
  exit 1
fi
printf 'An empty cache failed with ERR_PNPM_NO_OFFLINE_META.\n'
if [[ -e "$store" ]]; then mv -- "$store" "$scratch/negative-store"; fi

pnpm install --frozen-lockfile --offline --lockfile-only --optimistic-repeat-install=false --cache-dir "$scratch/restored"
PNPM_CACHE_DIR="$scratch/restored" bash -e -o pipefail -c "$install"
printf 'The cached workspace verified its lockfile and installed offline with only its lockfile verification record.\n'
