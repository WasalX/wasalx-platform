#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

version=v0.1.18
asset="freemarker-intellisense-${version#v}.vsix"
digest=a75ab59c8a67ba151d7d23f4f34634e79d9018afcdaf92ea0ffb8bc72f1d21f3
mode=${1:-}
if [[ "$mode" != --prefetch && "$mode" != --check && "$mode" != --write ]]; then
  printf 'usage: %s --prefetch | --check <files> | --write <files>\n' "$0" >&2
  exit 2
fi
shift

cache=${PRE_COMMIT_HOME:-${XDG_CACHE_HOME:-"$HOME/.cache"}/pre-commit}/freemarker
archive="$cache/$digest/$asset"
mkdir -p "$cache/$digest"
bash scripts/release/fetch-verified-asset.sh --cache \
  "https://github.com/eci99/vscode-freemarker/releases/download/$version/$asset" "$archive" "$digest"

[[ "$mode" != --prefetch ]] || exit 0
[[ $# -gt 0 ]]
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
