#!/bin/sh
set -eu

attempt_timeout=120
retry_delay=2
log=$(mktemp)
trap 'rm -f "$log"' EXIT

for attempt in 1 2; do
  # Bound the whole install because APK's network timeout applies to each fetch.
  if { LC_ALL=C timeout -s KILL "$attempt_timeout" apk add --no-cache "$@"; } >"$log" 2>&1; then
    printf 'Wolfi APK install completed (attempt %s/2).\n' "$attempt"
    exit 0
  else
    status=$?
  fi

  # Report fixed messages because APK may include repository URLs in its output.
  retryable=false
  if grep -Eq 'UNTRUSTED signature|BAD signature|certificate not trusted|integrity error' "$log"; then
    reason='package or repository verification failed'
  elif [ "$status" -eq 137 ]; then
    reason="attempt exceeded ${attempt_timeout}s or was killed"
    retryable=true
  elif grep -Eq '^(ERROR|WARNING): .*: (operation timed out|temporary error \(try again later\))$' "$log"; then
    reason='temporary fetch error or network timeout'
    retryable=true
  else
    reason='install failed'
  fi

  printf 'Wolfi APK install: %s (attempt %s/2, exit %s).\n' "$reason" "$attempt" "$status" >&2
  if [ "$retryable" = false ] || [ "$attempt" -eq 2 ]; then
    exit "$status"
  fi
  printf 'Retrying Wolfi APK install in %s seconds.\n' "$retry_delay" >&2
  sleep "$retry_delay"
done
