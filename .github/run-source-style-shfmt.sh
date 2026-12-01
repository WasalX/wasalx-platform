#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

version=v3.12.0
case "$(uname -s):$(uname -m)" in
Darwin:x86_64)
  target=darwin_amd64
  digest=c31548693de6584e6164b7ed5fbb7b4a083f2d937ca94b4e0ddf59aa461a85e4
  ;;
Darwin:arm64)
  target=darwin_arm64
  digest=d903802e0ce3ecbc82b98512f55ba370b0d37a93f3f78de394f5b657052b33dd
  ;;
Linux:x86_64)
  target=linux_amd64
  digest=d9fbb2a9c33d13f47e7618cf362a914d029d02a6df124064fff04fd688a745ea
  ;;
Linux:aarch64 | Linux:arm64)
  target=linux_arm64
  digest=5f3fe3fa6a9f766e6a182ba79a94bef8afedafc57db0b1ad32b0f67fae971ba4
  ;;
Linux:i386 | Linux:i686)
  target=linux_386
  digest=6b67da16834a215cc8c565bfbcfaa0303809456d8cafad28cb2eeea35a88904d
  ;;
Linux:armv6* | Linux:armv7*)
  target=linux_arm
  digest=a93c1ed5be25ce9dd0fd62c4cf0af7453740d234725877b973e6c6a8c7598500
  ;;
MINGW*:x86_64 | MSYS*:x86_64 | CYGWIN*:x86_64)
  target=windows_amd64.exe
  digest=c8bda517ba1c640ce4a715c0fa665439ddbe4357ba5e9b77b0e51e70e2b9c94b
  ;;
MINGW*:i686 | MSYS*:i686 | CYGWIN*:i686)
  target=windows_386.exe
  digest=92c1ef0af344a10f2cefe3ce4bc6793ae8b3719ac08fc01802bbd8eae105e534
  ;;
*)
  printf 'unsupported shfmt platform: %s/%s\n' "$(uname -s)" "$(uname -m)" >&2
  exit 1
  ;;
esac

cache=${PRE_COMMIT_HOME:-${XDG_CACHE_HOME:-"$HOME/.cache"}/pre-commit}/shfmt
asset="shfmt_${version}_${target}"
binary="$cache/$digest/$asset"
mkdir -p "$cache/$digest"
bash scripts/release/fetch-verified-asset.sh --cache \
  "https://github.com/mvdan/sh/releases/download/$version/$asset" "$binary" "$digest"
chmod +x "$binary"
[[ "${1:-}" != --prefetch ]] || exit 0
exec "$binary" "$@"
