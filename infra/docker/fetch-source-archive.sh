#!/bin/sh
set -eu

if [ "$#" -lt 4 ] || [ "$#" -gt 5 ]; then
  printf 'usage: %s <owner/repo> <revision> <tar-sha256> <destination> [subtree]\n' "$0" >&2
  exit 2
fi
repository="$1"
revision="$2"
expected="$3"
destination="$4"
subtree="${5:-}"
url="https://codeload.github.com/$repository/tar.gz/$revision"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

downloaded=false
for attempt in 1 2; do
  if curl --disable --fail --silent --show-error --proto '=https' --retry 0 --max-time 120 \
    --write-out "Source archive download attempt $attempt: %{time_total}s (HTTP %{http_code})\n" \
    --output "$scratch/source.tar.gz" "$url"; then
    downloaded=true
    break
  fi
  if [ "$attempt" -lt 2 ]; then
    printf 'Source archive download attempt %s/2 failed; retrying once\n' "$attempt" >&2
    sleep 2
  fi
done
if [ "$downloaded" != true ]; then
  printf 'Source archive download failed for %s (revision %s, 2x120s deadline)\n' "$url" "$revision" >&2
  exit 1
fi

if ! gzip -dc "$scratch/source.tar.gz" >"$scratch/source.tar"; then
  printf 'Invalid source archive from %s (revision %s)\n' "$url" "$revision" >&2
  exit 1
fi
# Verify the tar before extraction. GitHub can recompress the same source.
if command -v sha256sum >/dev/null; then
  digest=$(sha256sum "$scratch/source.tar")
else
  digest=$(shasum -a 256 "$scratch/source.tar")
fi
if [ "${digest%% *}" != "$expected" ]; then
  printf 'Source archive SHA-256 mismatch from %s (revision %s)\n' "$url" "$revision" >&2
  exit 1
fi

member="${repository##*/}-$revision${subtree:+/$subtree}"
slashes=$(printf '%s' "$member" | tr -cd / | wc -c)
mkdir -p "$destination"
tar --extract --file "$scratch/source.tar" --no-same-owner \
  --directory "$destination" --strip-components="$((slashes + 1))" "$member"
