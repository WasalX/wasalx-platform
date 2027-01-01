#!/bin/sh
set -eu
umask 077

invalid_webhook() {
  echo 'platform-webhook requires a valid HTTP(S) ALERTMANAGER_WEBHOOK_URL' >&2
  exit 1
}

config=/etc/alertmanager/alertmanager.yaml
case "$ALERTMANAGER_DEFAULT_RECEIVER" in
local-operations) ;;
platform-webhook)
  # Alertmanager reads url_file as a Go template only at notification time.
  # Admit a single literal URL before startup, never interpolate it into YAML.
  url=${ALERTMANAGER_WEBHOOK_URL:-}
  case "$url" in *[[:space:]]*) invalid_webhook ;; esac
  host='[[:alnum:]]([[:alnum:]-]*[[:alnum:]])?'
  suffix='([/?]([a-zA-Z0-9._~!$&()*+,=:@/?;-]|%[a-fA-F0-9]{2})*)?'
  printf '%s\n' "$url" | grep -Eq "^https?://$host(\\.$host)*(:[0-9]{1,5})?$suffix$" || invalid_webhook
  authority=${url#*://}
  authority=${authority%%[/?]*}
  case "$authority" in
  *:*) [ "${authority##*:}" -ge 1 ] && [ "${authority##*:}" -le 65535 ] || invalid_webhook ;;
  esac
  printf '%s' "$url" >/tmp/webhook-url
  sed 's/^  receiver: local-operations$/  receiver: platform-webhook/' "$config" >/tmp/alertmanager.yaml
  config=/tmp/alertmanager.yaml
  amtool config routes test --config.file="$config" --verify.receivers=platform-webhook alertname=Startup >/dev/null
  ;;
*)
  echo 'Unsupported ALERTMANAGER_DEFAULT_RECEIVER' >&2
  exit 1
  ;;
esac
unset ALERTMANAGER_WEBHOOK_URL
exec /bin/alertmanager --config.file="$config" "$@"
