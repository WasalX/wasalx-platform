#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=scripts/release/image-manifest.sh
source "$(dirname "$0")/image-manifest.sh"

tag=$1 commit=$2 directory=$3
[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || {
  echo 'Production requires a stable release tag' >&2
  exit 1
}
require_main_ancestor "$commit"
require_tag_commit "refs/tags/$tag" "$commit"

endpoint="repos/$GITHUB_REPOSITORY"
asset_digest=$(gh api "$endpoint/releases/tags/$tag" |
  jq -er --arg tag "$tag" '
    select(.tag_name == $tag and .draft == false and .prerelease == false and .immutable == true)
    | [.assets[] | select(.name == "images-manifest.json")]
    | select(length == 1) | .[0].digest | select(test("\\Asha256:[0-9a-f]{64}\\z"))
  ') || {
  echo 'An immutable published stable release with one checksummed manifest is required' >&2
  exit 1
}
gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern images-manifest.json --dir "$directory"
manifest="$directory/images-manifest.json"
printf '%s  %s\n' "${asset_digest#sha256:}" "$manifest" | sha256sum --check --strict --status || {
  echo 'Published release manifest checksum differs' >&2
  exit 1
}

if ! git cat-file -e "$commit^{commit}"; then
  git fetch --no-tags --depth=1 origin "refs/tags/$tag"
fi
tree=$(git rev-parse "$commit^{tree}")
catalog=$(git show "$commit:scripts/release/product-images.json")
images=$(jq -ces --arg repo "$GITHUB_REPOSITORY" --arg commit "$commit" --arg tree "$tree" --argjson catalog "$catalog" '
  select(length == 1) | .[0]
  | select(.schemaVersion == 1 and .repository == $repo and .platform == "linux/amd64"
      and .commit == $commit and .tree == $tree and .publicationComplete == true and .pending == {}
      and (.images | keys) == ($catalog | map(.image) | sort) and (.images | length > 0))
  | [.images | to_entries[] |
      select(.value.verified == true and (.value.digest | test("\\Asha256:[0-9a-f]{64}\\z"))
        and .value.pullReference == ("ghcr.io/wasalx/" + .key + "@" + .value.digest)) | .value.pullReference]
  | select(length == ($catalog | length)) | sort
' "$manifest") || {
  echo 'Published release manifest identity or digest inventory is invalid' >&2
  exit 1
}

record=$(gh api --paginate --slurp --method GET "$endpoint/deployments" -f sha="$commit" \
  -f environment=dev -f task=deploy:unattended -F per_page=100 |
  jq -ce --arg commit "$commit" '
    add | map(select(.sha == $commit and .environment == "dev" and .task == "deploy:unattended"
      and .creator.login == "github-actions[bot]"))
    | map(if (.payload | type) == "string" then .payload |= fromjson else . end)
    | sort_by(.payload.run, .payload.attempt) | last
    | select(.payload.result == "DEPLOYED" and (.id | type == "number" and . > 0 and . == floor))
  ') || {
  echo 'No healthy unattended dev deployment for the release commit' >&2
  exit 1
}
receipt_id=$(jq -er .payload.receipt_id <<< "$record")
payload=$(jq -c '.payload | del(.receipt_id)' <<< "$record")
receipt=$(validate_dev_receipt "$commit" "$receipt_id" "$payload")
jq -e --argjson images "$images" '(.images | sort) == $images' <<< "$receipt" >/dev/null || {
  echo 'Verified dev image digests differ from the published release' >&2
  exit 1
}
deployment=$(jq -er .id <<< "$record")
gh api --paginate --slurp "$endpoint/deployments/$deployment/statuses" |
  jq -e '
    add | map(select(.state != "inactive")) | first
    | .state == "success" and .description == "DEPLOYED" and .creator.login == "github-actions[bot]"
  ' >/dev/null || {
  echo 'The dev deployment lacks a successful health status' >&2
  exit 1
}
printf 'Release %s matches healthy dev deployment %s\n' "$tag" "$deployment"
