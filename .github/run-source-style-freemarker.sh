#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

mode=${1:-}
if [[ "$mode" != --prefetch && "$mode" != --check && "$mode" != --write ]]; then
  printf 'usage: %s --prefetch | --check <files> | --write <files>\n' "$0" >&2
  exit 2
fi
shift

pins=$(node -p 'const { url, sha256 } = require("./.github/freemarker-tool.json"); [url, sha256].join("\t")')
IFS=$'\t' read -r url digest <<< "$pins"
if [[ "$url" != https://* || -z "${url##*/}" || ! "$digest" =~ ^[0-9a-f]{64}$ ]]; then
  printf 'Invalid FreeMarker release pin in .github/freemarker-tool.json\n' >&2
  exit 2
fi
cache=${PRE_COMMIT_HOME:-${XDG_CACHE_HOME:-"$HOME/.cache"}/pre-commit}/freemarker
archive="$cache/$digest/${url##*/}"
# shellcheck source=scripts/release/fetch-verified-asset.sh
source scripts/release/fetch-verified-asset.sh
if [[ "$mode" == --prefetch ]]; then
  mkdir -p "$cache/$digest"
  fetch_cached_verified_asset "$url" "$archive" "$digest"
  exit 0
fi

[[ $# -gt 0 ]]
if [[ ! -f "$archive" || -L "$archive" ]]; then
  printf 'FreeMarker archive is missing or invalid. Run the FreeMarker tool with --prefetch.\n' >&2
  exit 1
fi
if [[ "$(verified_asset_sha256 "$archive")" != "$digest" ]]; then
  printf 'FreeMarker archive failed pinned checksum verification.\n' >&2
  exit 1
fi
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
unzip -jq "$archive" 'extension/formatter.js' 'extension/validator.js' \
  'extension/syntax.js' 'extension/builtins.js' 'extension/directives.js' -d "$scratch"
node --input-type=commonjs - "$scratch" "$mode" "$@" <<'JS'
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [directory, mode, ...files] = process.argv.slice(2);
const { formatTemplate } = require(join(directory, "formatter.js"));
const { validateTemplate } = require(join(directory, "validator.js"));

for (const file of files) {
  const source = readFileSync(file, "utf8");
  const diagnostics = validateTemplate(source, { validateHtml: false });
  if (diagnostics.length) {
    console.error(file, JSON.stringify(diagnostics));
    process.exitCode = 1;
    continue;
  }
  const formatted = formatTemplate(source, { tabSize: 2, separateEndTags: false });
  if (formatted === source) continue;
  if (mode === "--write") {
    writeFileSync(file, formatted);
  } else {
    console.error(`${file}: requires FreeMarker formatting`);
    process.exitCode = 1;
  }
}
JS
