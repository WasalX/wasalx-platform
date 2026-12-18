#!/usr/bin/env bash
set -euo pipefail

verified_asset_mirror() {
  local mirror="${BIN_MIRROR_BASE:-}" host port part
  [[ -n "$mirror" ]] || return 0
  [[ "$mirror" =~ ^https?://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?/?$ ]] || return 1
  host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[3]}"
  [[ -z "$port" ]] || ((10#$port >= 1 && 10#$port <= 65535)) || return 1
  [[ ${#host} -le 253 ]] || return 1
  if [[ "$host" =~ ^[0-9.]+$ ]]; then
    [[ "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
    for part in ${host//./ }; do
      [[ "$part" =~ ^(0|[1-9][0-9]{0,2})$ ]] && ((10#$part <= 255)) || return 1
    done
  else
    [[ "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ ]] || return 1
    for part in ${host//./ }; do
      [[ ${#part} -le 63 ]] || return 1
    done
  fi
  printf '%s\n' "${mirror%/}"
}
verified_asset_sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print $1}'
}

download_asset_upstream() {
  local url="$1" output="$2" http_status
  local -a args=(--proto '=https' --proto-redir '=https' --tlsv1.2 --http1.1
    --fail --location --silent --show-error --retry-max-time 120 --connect-timeout 20 --max-time 120
    --output "$output")
  if ! http_status=$(curl "${args[@]}" --retry 3 --write-out '%{http_code}' "$url"); then
    # GitHub asset redirects can return 618, outside curl's transient status list.
    [[ "$http_status" == 618 ]] || return 1
    sleep 2
    curl "${args[@]}" --header 'Cache-Control: no-cache' "$url" || return 1
  fi
}

fetch_verified_asset() (
[[ $# == 3 && "$1" == https://* && -n "$2" && "$3" =~ ^[0-9a-f]{64}$ ]] || {
  printf 'usage: fetch-verified-asset.sh <https-url> <output> <sha256>\n' >&2
  exit 2
}
url="$1"
output="$2"
expected="$3"
mirror="$(verified_asset_mirror)" || {
  printf 'invalid BIN_MIRROR_BASE: expected an HTTP(S) DNS/IPv4 origin\n' >&2
  exit 2
}
pending=$(mktemp "${output}.pending.XXXXXX")
trap 'rm -f "$pending"' EXIT

# A mirror miss is cheap; checksum failure is a trust failure, never a retry.
if [[ -z "$mirror" ]] || ! mirror_status=$(curl --proto '=http,https' --max-redirs 0 --fail --silent --show-error --retry 0 \
  --connect-timeout 3 --max-time 8 --write-out '%{http_code}' --output "$pending" "$mirror/${url#https://}") ||
  [[ ! "$mirror_status" =~ ^2[0-9]{2}$ ]]; then
  rm -f "$pending"
  download_asset_upstream "$url" "$pending" || exit 1
fi
actual=$(verified_asset_sha256 "$pending")
[[ "$actual" == "$expected" ]] || {
  printf 'release asset failed pinned checksum verification: %s\n' "${url##*/}" >&2
  exit 2
}
mv -f "$pending" "$output"
)

verify_cached_asset() {
  local output="$1" expected="$2"
  if [[ ! -f "$output" || -L "$output" || "$(verified_asset_sha256 "$output")" != "$expected" ]]; then
    printf 'cached release asset failed pinned checksum verification: %s\n' "${output##*/}" >&2
    return 2
  fi
}

fetch_cached_verified_asset() {
  local url="$1" output="$2" expected="$3"
  if [[ ! -e "$output" && ! -L "$output" ]]; then
    fetch_verified_asset "$url" "$output" "$expected"
  elif verify_cached_asset "$output" "$expected"; then
    return 0
  elif [[ "${CLEAN_CORRUPT_RESTORE:-}" == 1 ]]; then
    rm -f -- "$output"
    echo '::warning::{"id":"ci.cache_mismatch","status":"WARN","complete":true,"evidence":"discarded restore","metrics":{"cache":"workflow-tools","fallback":"uncached"}}'
    fetch_verified_asset "$url" "$output" "$expected"
  else
    return 2
  fi
}

# Node also sources the validator and fetcher; isolate the download's EXIT trap.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  if [[ "${1:-}" == --cache ]]; then
    shift
    fetch_cached_verified_asset "$@"
  elif [[ "${1:-}" == --verify-cache ]]; then
    shift
    if [[ $# != 2 || ! "$2" =~ ^[0-9a-f]{64}$ ]]; then
      printf 'usage: fetch-verified-asset.sh --verify-cache <asset> <sha256>\n' >&2
      exit 2
    fi
    verify_cached_asset "$1" "$2"
  else
    fetch_verified_asset "$@"
  fi
fi
