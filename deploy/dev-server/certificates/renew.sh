#!/usr/bin/env bash
# The certificate that browsers trust for the addresses FF makes for its customers, on its development server
# (../README.md): one from Let's Encrypt for *.fn, *.s3 and *.site under the server's domain, got, then renewed with a
# third of its life left, by lego in a container of FF's own, run each day by ff-certificates.timer and by server.sh at
# each install. Let's Encrypt gives a wildcard to who writes a record its DNS question asks for: lego writes it with a
# key of OVH's, which can change one small zone and nothing else, the one that the three names' _acme-challenge
# records, CNAMEs, lead to. The certificate goes into a folder of FF's beside the server's proxy's route files, which
# the proxy reloads; one that isn't right is not installed. A failure is e-mailed to the operator, each day until it
# ends; the certificate there stays. With no key it does nothing: the proxy's own authority signs those addresses.
#   deploy/dev-server/certificates/renew.sh               (as root: ff-certificates.service runs it)
#   deploy/dev-server/certificates/renew.sh --trial       the same from Let's Encrypt's staging, which no browser
#                                                         trusts, installing nothing: that the key and the DNS are right
#   deploy/dev-server/certificates/renew.sh --check-key <file>    whether the key's file is one, as install.sh asks
# Its files, in /data/ff/certificates, root's alone: dns-key, which install.sh carries (FF_DNS_KEY=<file>), one setting
# a line, OVH_ENDPOINT=ovh-eu, OVH_APPLICATION_KEY=, OVH_APPLICATION_SECRET= and OVH_CONSUMER_KEY=; and lego/, its
# account at Let's Encrypt and what it got. Its tests (hack/test-certificates.sh) give FF_CERTIFICATES_HOME and
# FF_CERTIFICATES_PROXY in place of the server's /data/ff and /data/proxy.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$here/../operator-mail.sh"
home="${FF_CERTIFICATES_HOME:-/data/ff}"
proxy="${FF_CERTIFICATES_PROXY:-/data/proxy}"
state="$home/certificates"
key="$state/dns-key"
installed="$proxy/sites/ff-certificates/wildcards.pem" # the certificate, its issuer's and its key, in one file
lego=goacme/lego:v5.9.0@sha256:25e4405a2a400f7d6a2b2802659b72972555805eb9b91a634def160cf69a47ef
domain="$(sed -n 's/^FF_API_HOST=api\.//p' "$here/../k8s/edge.env")"
wildcards=("*.fn.$domain" "*.s3.$domain" "*.site.$domain")

say() { echo "renew.sh: $*"; } # to the journal: journalctl -u ff-certificates
# <file>: fails, saying which setting is wrong and never its value, unless it holds the four and nothing else.
check_key() {
  local name
  for name in OVH_ENDPOINT OVH_APPLICATION_KEY OVH_APPLICATION_SECRET OVH_CONSUMER_KEY; do
    [ "$(grep -cE "^$name=[A-Za-z0-9-]+\$" "$1")" = 1 ] || { say "$1 lacks a line $name=<value>, or has two" >&2; return 1; }
  done
  [ "$(grep -cvE '^(#.*)?$' "$1")" = 4 ] || { say "$1 holds more than OVH_ENDPOINT, OVH_APPLICATION_KEY, OVH_APPLICATION_SECRET and OVH_CONSUMER_KEY" >&2; return 1; }
}
days_left() { # <certificate>: whole days, rounded down
  echo $((($(date -d "$(openssl x509 -noout -enddate -in "$1" | cut -d= -f2)" +%s) - $(date +%s)) / 86400))
}
# <folder> <lego's options...>: the certificate got or renewed in the folder, or left as it is while it has long to go.
ask() {
  local folder="$1"
  shift
  install -d -m 0700 "$folder"
  docker run --rm -v "$folder:/data" -v "$key:/dns-key:ro" "$lego" run --accept-tos --path /data --env-file /dns-key \
    --account-id ff --cert.name wildcards --no-random-sleep --dns ovh "${wildcards[@]/#/--domains=}" "$@" 2>&1
}
# <what failed>: said, and e-mailed with the end of what lego said; what was installed stays.
failed() {
  local left="there is none installed"
  if [ -s "$installed" ]; then left="the one installed has $(days_left "$installed") days left"; fi
  say "$1; $left"
  {
    printf '%s; %s.\n\nIt is tried again each day. "journalctl -u ff-certificates" on the server has all of it.\n' "$1" "$left"
    if [ -s "$work/lego.log" ]; then printf '\n' && tail -n 20 "$work/lego.log"; fi
  } | operator_mail "$home/updater/settings" certificates "$1"
  exit 1
}

if [ "${1:-}" = --check-key ]; then
  check_key "${2:?the file that holds the key}"
  exit
fi
[ -s "$key" ] || { say "no $key, which install.sh carries: the proxy's own authority signs $domain's wildcards"; exit 0; }
exec 9>>"$state/lock"
flock -w 600 9 || { say "another run holds $state/lock"; exit 1; }
work="$(mktemp -d "$state/.run-XXXXXX")"
trap 'rm -rf "$work"' EXIT

if [ "${1:-}" = --trial ]; then
  check_key "$key"
  ask "$work/trial" --server letsencrypt-staging
  say "the trial's certificate, which no browser trusts: $(openssl x509 -noout -issuer -in "$work/trial/certificates/wildcards.crt"); nothing installed"
  exit
fi

check_key "$key" >"$work/lego.log" 2>&1 || failed "the DNS key's file isn't right"
ask "$state/lego" >"$work/lego.log" || failed "the certificate of FF's wildcards wasn't got or renewed"
cat "$work/lego.log"

# What lego holds, looked at before the proxy has it: its three names, its end, and that the key is its own.
got="$state/lego/certificates/wildcards"
names="$(openssl x509 -noout -ext subjectAltName -in "$got.crt" | tr -d ' ' | tr ',' '\n' | sed -n 's/^DNS://p' | sort | tr '\n' ' ')"
[ "$names" = "$(printf '%s\n' "${wildcards[@]}" | sort | tr '\n' ' ')" ] || failed "the certificate got isn't for $domain's three wildcards"
openssl x509 -noout -checkend 604800 -in "$got.crt" >/dev/null || failed "the certificate got ends within a week"
[ "$(openssl x509 -noout -pubkey -in "$got.crt")" = "$(openssl pkey -pubout -in "$got.key")" ] || failed "the certificate got isn't its key's"
(umask 077 && cat "$got.crt" "$got.key" >"$work/wildcards.pem")
if cmp -s "$work/wildcards.pem" "$installed"; then
  say "the certificate installed has $(days_left "$installed") days left"
  exit 0
fi

# In one file, moved into place at once, so that the proxy never reads one certificate with another's key.
install -d -m 0700 "$(dirname "$installed")"
[ ! -e "$installed" ] || cp -p "$installed" "$work/before.pem"
place() { cp "$1" "$installed.new" && chmod 0600 "$installed.new" && mv "$installed.new" "$installed"; }
place "$work/wildcards.pem"
# The route names the file once server.sh has written it so; until then the proxy has nothing to read again. --force:
# the configuration's text is the same, which the proxy would take for no change, and keep the certificate it had.
if grep -F ff-certificates/wildcards.pem "$proxy/sites/ff.caddy" >/dev/null 2>&1; then
  if ! docker compose --project-directory "$proxy" exec -T caddy caddy reload --force --config /etc/caddy/Caddyfile >"$work/lego.log" 2>&1; then
    if [ -e "$work/before.pem" ]; then place "$work/before.pem"; fi
    failed "the proxy refused its reload with the new certificate, and keeps the one it had"
  fi
fi
say "the certificate of ${wildcards[*]} is installed, $(days_left "$installed") days left"
