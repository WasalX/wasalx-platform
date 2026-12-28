#!/bin/sh
set -eu

attempt_timeout=120
retry_delay=2
# Fetch failures as apk-tools 2.14 words them (apk_error_str in src/print.c).
# "IO ERROR" covers HTTP 429 and dropped connections. "not found" means the index
# and the package disagree, and each attempt fetches the index again.
fetch_errors="operation timed out\
|temporary error \(try again later\)\
|network connection aborted\
|could not connect to server \(check repositories file\)\
|network error \(check Internet connection and firewall\)\
|DNS lookup error\
|remote server returned error \(try 'apk update'\)\
|package mentioned in index not found \(try 'apk update'\)\
|IO ERROR"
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

  # An unreachable index also leaves packages unselectable, so check fetches first.
  retryable=false
  if grep -Eq 'UNTRUSTED signature|BAD signature|certificate not trusted|integrity error' "$log"; then
    reason='package or repository verification failed'
  elif [ "$status" -eq 137 ]; then
    reason="attempt exceeded ${attempt_timeout}s or was killed"
    retryable=true
  elif grep -Eq "^(ERROR|WARNING): .*: ($fetch_errors)\$" "$log"; then
    reason='temporary fetch error or network timeout'
    retryable=true
  elif grep -q '^ERROR: unable to select packages:' "$log"; then
    reason='a requested package version is not available; update its pin'
  else
    reason='install failed'
  fi

  printf 'Wolfi APK install: %s (attempt %s/2, exit %s).\n' "$reason" "$attempt" "$status" >&2
  # Show APK's own errors without repository URLs, which can carry credentials.
  sed -n -e 's#[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]]*[^[:space:]:]#<repository>#g' \
    -e '/^ERROR: /p' -e '/^WARNING: /p' -e '/^  /p' "$log" | head -n 20 >&2
  if [ "$retryable" = false ] || [ "$attempt" -eq 2 ]; then
    if [ "$retryable" = false ]; then
      printf 'Not retrying because this is not a temporary fetch error.\n' >&2
    fi
    exit "$status"
  fi
  printf 'Retrying Wolfi APK install in %s seconds.\n' "$retry_delay" >&2
  sleep "$retry_delay"
done
