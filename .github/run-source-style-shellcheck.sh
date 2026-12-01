#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

version=v0.11.0
case "$(uname -s):$(uname -m)" in
Darwin:x86_64)
  target=.darwin.x86_64.tar.xz
  digest=3c89db4edcab7cf1c27bff178882e0f6f27f7afdf54e859fa041fca10febe4c6
  ;;
Darwin:arm64)
  target=.darwin.aarch64.tar.xz
  digest=56affdd8de5527894dca6dc3d7e0a99a873b0f004d7aabc30ae407d3f48b0a79
  ;;
Linux:x86_64)
  target=.linux.x86_64.tar.xz
  digest=8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198
  ;;
Linux:aarch64 | Linux:arm64)
  target=.linux.aarch64.tar.xz
  digest=12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588
  ;;
Linux:armv6* | Linux:armv7*)
  target=.linux.armv6hf.tar.xz
  digest=8afc50b302d5feeac9381ea114d563f0150d061520042b254d6eb715797c8223
  ;;
Linux:riscv64)
  target=.linux.riscv64.tar.xz
  digest=693c987777e7b524dd311d9b8c704885a39c889c9804bb1ef1fd29b48567b0b3
  ;;
MINGW*:x86_64 | MINGW*:aarch64 | MSYS*:x86_64 | MSYS*:aarch64 | CYGWIN*:x86_64)
  target=.zip
  digest=8a4e35ab0b331c85d73567b12f2a444df187f483e5079ceffa6bda1faa2e740e
  ;;
*)
  printf 'unsupported ShellCheck platform: %s/%s\n' "$(uname -s)" "$(uname -m)" >&2
  exit 1
  ;;
esac

cache=${PRE_COMMIT_HOME:-${XDG_CACHE_HOME:-"$HOME/.cache"}/pre-commit}/shellcheck
asset="shellcheck-$version$target"
archive="$cache/$digest/$asset"
mkdir -p "$cache/$digest"
bash scripts/release/fetch-verified-asset.sh --cache \
  "https://github.com/koalaman/shellcheck/releases/download/$version/$asset" "$archive" "$digest"
[[ "${1:-}" != --prefetch ]] || exit 0

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
binary="$scratch/shellcheck"
if [[ "$target" == .zip ]]; then
  binary="$binary.exe"
  unzip -p "$archive" shellcheck.exe >"$binary"
else
  tar -xOf "$archive" "shellcheck-$version/shellcheck" >"$binary"
fi
chmod +x "$binary"
"$binary" "$@"
