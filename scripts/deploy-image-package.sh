#!/bin/sh
set -eu

project=$1
destination=$2
shift 2

pnpm --prefer-offline --filter "$project" deploy --prod --legacy "$destination"

# pnpm can preserve workspace links from the lockfile during legacy deploy.
# Deploy those packages with their own runtime dependencies inside the image.
for package in "$@"; do
  target="$destination/node_modules/$package"
  resolved=$(realpath -e "$target")
  case "$resolved" in
    "$destination"/*) continue ;;
  esac
  unlink "$target"
  pnpm --prefer-offline --filter "$package" deploy --prod --legacy "$target"
done
