#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 4 ]]; then
  echo 'Usage: ci-dispatch.sh APP_HELPER refs/heads/BRANCH EXPECTED_SHA true|false' >&2
  exit 2
fi

app_helper=$1
requested_ref=$2
expected_sha=$3
maintenance=$4
repository=WasalX/wasalx-platform

if [[ "$requested_ref" != refs/heads/* || ! "$expected_sha" =~ ^[0-9a-f]{40}$ ]] ||
  [[ "$maintenance" != true && "$maintenance" != false ]] ||
  ! git check-ref-format "$requested_ref"; then
  echo 'Dispatch requires an exact branch ref, full commit SHA and boolean maintenance mode.' >&2
  exit 2
fi

app() {
  (cd /tmp && python3 -I "$app_helper" --org "${repository%/*}" --repo "${repository#*/}" "$@")
}

read_ref() {
  local ref=$1 path
  # Escape URL syntax permitted by git check-ref-format.
  path=$(python3 -I -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe="/"))' "${ref#refs/}")
  app gh api "repos/$repository/git/ref/$path" --jq '[.ref, .object.sha] | join(" ")'
}

workflow_entries() {
  app gh api "repos/$repository/contents/.github/workflows?ref=$1" --jq 'map({name, type, sha}) | sort_by(.name)'
}

main_ref=refs/heads/main
selected=$(read_ref "$requested_ref")
if [[ "$selected" != "$requested_ref $expected_sha" ]]; then
  echo 'The selected branch no longer matches the queued commit.' >&2
  exit 1
fi

workflow=ci.yml
inputs=(-f "maintenance_only=$maintenance" -f "expected_sha=$expected_sha")
if [[ "$requested_ref" != "$main_ref" ]]; then
  read -r trusted_ref trusted_sha <<< "$(read_ref "$main_ref")"
  if [[ "$trusted_ref" != "$main_ref" || ! "$trusted_sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Could not verify the trusted main workflow revision.' >&2
    exit 1
  fi
  trusted_workflows=$(workflow_entries "$trusted_sha")
  selected_workflows=$(workflow_entries "$expected_sha")
  if [[ "$trusted_workflows" != "$selected_workflows" ]] ||
    ! jq -e 'any(.[]; .name == "ci-branch-dispatch.yml" and .type == "file")' <<< "$trusted_workflows" >/dev/null; then
    echo 'Branch carries a different workflow revision. Merge main and qualify the new PR head.' >&2
    exit 1
  fi
  workflow=ci-branch-dispatch.yml
  inputs+=(-f "expected_ref=$requested_ref")
fi

app --permissions actions=write gh workflow run "$workflow" -R "$repository" --ref "${requested_ref#refs/heads/}" "${inputs[@]}"
