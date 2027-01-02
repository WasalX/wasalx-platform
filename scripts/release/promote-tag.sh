#!/usr/bin/env bash
set -euo pipefail

test "$GITHUB_REPOSITORY" = WasalX/wasalx-platform
test "$GITHUB_EVENT_NAME" = push
test "$GITHUB_REF" = "refs/tags/$GITHUB_REF_NAME"
[[ "$GITHUB_REF_NAME" =~ ^v[A-Za-z0-9_.-]{0,127}$ ]]

# shellcheck disable=SC1091
source scripts/release/image-manifest.sh
commit=$(git rev-parse HEAD)
require_tag_commit "$GITHUB_REF" "$commit"
if [[ "$GITHUB_REF_NAME" == v*-rc.* ]]; then
  require_tier3_lkgr "$commit"
fi
directory=$(mktemp -d "$RUNNER_TEMP/wasalx-release.XXXXXX")
download_main_image_manifest "$commit" "$directory"
manifest="$directory/images-manifest.json"

sha=$(jq -er '.linuxAmd64Sha256' scripts/release/cosign-pin.json)
binary=$(command -v cosign)
printf '%s  %s\n' "$sha" "$binary" | sha256sum --check --strict
python3 scripts/release/images-by-digest.py verify-publication --manifest "$manifest"
attest_release_manifest "$manifest" "$commit" >"$directory/verified.json"
mv -- "$directory/verified.json" "$manifest"

jq -er '.images[].pullReference' "$manifest" | while IFS= read -r ref; do
  alias="${ref%@*}:$GITHUB_REF_NAME"
  # Wrapping a single manifest in an index changes the digest.
  docker buildx imagetools create --prefer-index=false --tag "$alias" "$ref"
  # Buildx can print a summary for .Manifest templates. Hash the original bytes.
  actual=$(docker buildx imagetools inspect --raw "$alias" | sha256sum)
  actual="sha256:${actual%% *}"
  [[ "$actual" == "${ref#*@}" ]] || {
    printf '::error::Digest mismatch for %s (expected %s, got %s)\n' "$alias" "${ref#*@}" "$actual"
    exit 1
  }
done
# The environment's deployment links to this job, so its summary records what was admitted.
jq -er --arg tag "$GITHUB_REF_NAME" --arg commit "$commit" '
  "### Admitted image digests for `\($tag)`\n\nSource commit `\($commit)`\n", (.images[] | "- `\(.pullReference)`")
' "$manifest" >>"$GITHUB_STEP_SUMMARY"

asset_name=$(basename -- "$manifest")
expected_manifest_sha=$(sha256sum -- "$manifest")
expected_manifest_sha="sha256:${expected_manifest_sha%%[[:space:]]*}"
[[ "$expected_manifest_sha" =~ ^sha256:[0-9a-f]{64}$ ]] || {
  printf '::error::Could not hash verified manifest %s\n' "$manifest" >&2
  exit 1
}

if release=$(gh release view "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --json tagName,isDraft,isImmutable,assets 2>&1); then
  asset_count=$(jq -er --arg name "$asset_name" '[(.assets // [])[] | select(.name == $name)] | length' <<<"$release")
  if ((asset_count > 1)); then
    printf '::error::Release %s contains multiple %s assets\n' "$GITHUB_REF_NAME" "$asset_name" >&2
    exit 1
  fi
  if ((asset_count == 1)); then
    asset_state=$(jq -er --arg name "$asset_name" '[(.assets // [])[] | select(.name == $name)][0].state // "uploaded"' <<<"$release")
    if [[ "$asset_state" != uploaded ]]; then
      printf '::error::Release %s asset %s is in unexpected state %s\n' "$GITHUB_REF_NAME" "$asset_name" "$asset_state" >&2
      exit 1
    fi
    actual_manifest_sha=$(jq -r --arg name "$asset_name" '[(.assets // [])[] | select(.name == $name)][0].digest // empty' <<<"$release")
    if [[ -n "$actual_manifest_sha" ]]; then
      actual_manifest_sha=${actual_manifest_sha,,}
    else
      existing_manifest="$directory/existing-$asset_name"
      gh release download "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --pattern "$asset_name" --output "$existing_manifest"
      actual_manifest_sha=$(sha256sum -- "$existing_manifest")
      actual_manifest_sha="sha256:${actual_manifest_sha%%[[:space:]]*}"
    fi
    if [[ "$actual_manifest_sha" != "$expected_manifest_sha" ]]; then
      printf '::error::Release %s asset %s digest mismatch (expected %s, got %s)\n' \
        "$GITHUB_REF_NAME" "$asset_name" "$expected_manifest_sha" "$actual_manifest_sha" >&2
      exit 1
    fi
    printf 'Release %s already contains verified %s (%s)\n' "$GITHUB_REF_NAME" "$asset_name" "$expected_manifest_sha"
  else
    is_immutable=$(jq -er 'if .isImmutable == true then "true" else "false" end' <<<"$release")
    if [[ "$is_immutable" == true ]]; then
      printf '::error::Immutable release %s is missing required asset %s\n' "$GITHUB_REF_NAME" "$asset_name" >&2
      exit 1
    fi
    gh release upload "$GITHUB_REF_NAME" "$manifest" --repo "$GITHUB_REPOSITORY"
  fi
elif [[ "$release" == 'release not found' ]]; then
  notes="$directory/release-notes.md"
  generate_release_notes "$manifest" "$GITHUB_REF_NAME" "$commit" "$GITHUB_REPOSITORY" >"$notes"
  flags=()
  if [[ "$GITHUB_REF_NAME" == v*-rc.* ]]; then flags+=(--prerelease); fi
  gh release create --repo "$GITHUB_REPOSITORY" --verify-tag --notes-file "$notes" "${flags[@]}" "$GITHUB_REF_NAME" "$manifest"
else
  printf '%s\n' "$release" >&2
  exit 1
fi
