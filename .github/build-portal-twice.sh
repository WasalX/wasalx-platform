#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

# The /app bundle budget is only meaningful if one source builds one set of
# client bytes (#1429). Build the portal twice and fail on any dist/client
# difference; the second build stays in dist for the steps that follow.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

client_files() {
  (cd dist/client && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum)
}

client_bytes() {
  find dist/client -type f -printf '%s\n' | awk '{ total += $1 } END { print total }'
}

for build in 1 2; do
  rm -rf dist
  pnpm run build
  client_files >"$work/client-build-$build.sha256"
  echo "Build $build: $(wc -l <"$work/client-build-$build.sha256") client files, $(client_bytes) bytes"
done
diff -u "$work/client-build-1.sha256" "$work/client-build-2.sha256"
