#!/usr/bin/env bash
# FF's own mail on the development server (deploy/dev-server): the mailbox's settings as mail-relay.sh reads them, from
# a file of each kind it takes and of each it refuses; docker-compose.yml as Compose reads it with them; then FF's own
# Mailpit as Compose runs it, before a stand-in for the mailbox's server: a Mailpit of its own that takes TLS alone,
# with a certificate from an authority of the test's own, and one login, whose password holds what a shell, Compose
# or a login's line could misread. E-mails to people sent on from the mailbox's address, and kept; those to the
# server's own names and to names kept for examples and tests, kept alone; with a wrong password, an e-mail to a person
# refused and not kept, one to the operator kept; and with no mailbox, every e-mail kept and none sent on. Needs
# Docker, curl, jq and openssl; in about 30 s.
#   hack/test-mail-relay.sh
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
source "$repo/hack/lib/checks.sh"
source "$repo/deploy/dev-server/mail-relay.sh"
name="ff-test-mail-relay-$$"
domain="$(sed -n 's/^FF_API_HOST=api\.//p' "$repo/deploy/dev-server/k8s/edge.env")"
image="$(sed -n 's/^ *image: \(axllent\/mailpit:.*\)$/\1/p' "$repo/deploy/dev-server/docker-compose.yml" | head -1)"
compose() { docker compose -p "$name" --project-directory "$work/project" "$@"; }
on_exit 'docker rm -f -v "$name-mail" "$name-mailbox" >/dev/null 2>&1 || true; compose down -v >/dev/null 2>&1 || true; rm -rf "$work"'
mkdir -p "$work/project" "$work/tls"
cp "$repo/deploy/dev-server/docker-compose.yml" "$work/project/"

section "the mailbox's settings, as mail-relay.sh reads them"
# A space, quotes, a dollar, a backslash, a hash, a colon and a backquote: what a shell, Compose's .env file or a
# login's line could each misread.
marker="$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
password="$marker \$HOME \\n \"#:\`"
settings() { # <file> <line...>
  local file=$1
  shift
  printf '%s\n' "$@" >"$file"
}
settings "$work/relay" '# the stand-in for the mailbox' host=smtp.mailbox.test port=1025 security=tls \
  user=no-reply@ffunc.cloud "password=$password" '' from=no-reply@ffunc.cloud
check "no file: sent on through none" FF_MAIL_RELAY_ALL=false "$(mail_relay_env "" "$domain")"
check "a file that isn't there: sent on through none" FF_MAIL_RELAY_ALL=false "$(mail_relay_env "$work/none" "$domain")"
check "a mailbox's: its settings, the free text between single quotes, as Compose takes it as it is" \
  "FF_MAIL_RELAY_ALL=true|FF_MAIL_RELAY_HOST=smtp.mailbox.test|FF_MAIL_RELAY_PORT=1025|FF_MAIL_RELAY_TLS=true|FF_MAIL_RELAY_STARTTLS=false|FF_MAIL_RELAY_USER='no-reply@ffunc.cloud'|FF_MAIL_RELAY_PASSWORD='$password'|FF_MAIL_RELAY_FROM='no-reply@ffunc.cloud'" \
  "$(mail_relay_env "$work/relay" "$domain" | grep -v '^FF_MAIL_RELAY_BLOCKED=' | paste -sd'|')"
settings "$work/starttls" host=smtp.mailbox.test port=587 security=starttls user=u password=p from=no-reply@ffunc.cloud
check "STARTTLS, as port 587 takes it" "FF_MAIL_RELAY_TLS=false FF_MAIL_RELAY_STARTTLS=true" \
  "$(mail_relay_env "$work/starttls" "$domain" | grep -E '^FF_MAIL_RELAY_(STARTTLS|TLS)=' | paste -sd' ')"
# <what the refusal names> <line...>: its status, what it printed, and whether its message names that and the password.
refused() {
  local reason=$1 out status=0
  shift
  settings "$work/bad" "$@"
  out="$(mail_relay_env "$work/bad" "$domain" 2>"$work/bad.err")" || status=$?
  echo "$status ${out:-nothing} $(grep -F -- "$reason" "$work/bad.err" >/dev/null && echo named) \
$(grep -F -- "$marker" "$work/bad.err" >/dev/null && echo password-shown || echo password-hidden)"
}
good=(host=smtp.mailbox.test port=465 security=tls user=no-reply@ffunc.cloud "password=$password" from=no-reply@ffunc.cloud)
check "a line of none of its settings: refused, naming the line" "1 nothing named password-hidden" \
  "$(refused "line 7 of $work/bad is none of" "${good[@]}" "passwd=$password")"
check "no host: refused" "1 nothing named password-hidden" "$(refused "host= is not" "${good[@]:1}")"
check "port 0: refused" "1 nothing named password-hidden" "$(refused "port= is not a port" "${good[@]}" port=0)"
check "port 70000: refused" "1 nothing named password-hidden" "$(refused "port= is not a port" "${good[@]}" port=70000)"
check "security=ssl: refused" "1 nothing named password-hidden" \
  "$(refused "security= is neither tls nor starttls" "${good[@]}" security=ssl)"
check "an empty login: refused" "1 nothing named password-hidden" "$(refused "user= is empty" "${good[@]}" user=)"
check "a password with a single quote, which Compose's .env can't hold: refused, the password never shown" \
  "1 nothing named password-hidden" "$(refused "password= is empty or holds a single quote" "${good[@]}" "password=$password'")"
check "a sender with a name, not an address: refused" "1 nothing named password-hidden" \
  "$(refused "from= is not an e-mail address" "${good[@]}" "from=FF <no-reply@ffunc.cloud>")"

section "docker-compose.yml, as Compose reads it with the server's .env"
# What server.sh writes besides the mailbox's lines, a network of the test's own for customers' servers.
printf '%s\n' FF_HOST_ADDRESS=127.0.0.1 "FF_DOMAIN=$domain" POSTGRES_PASSWORD=unused FF_DATA_DB_SUPERUSER_PASSWORD=unused \
  FF_DATA_DB_ADMIN_PASSWORD=unused FF_CUSTOMERS_SUBNET=10.231.0.0/24 FF_CUSTOMERS_GATEWAY=10.231.0.1 \
  FF_DATA_DB_ADDRESS=10.231.0.10 FF_CACHE_ADDRESS=10.231.0.11 FF_MAIL_ADDRESS=10.231.0.12 \
  FF_CUSTOMER_MAILPIT_ADDRESS=10.231.0.14 FF_CACHE_PORTS=6400-6419 FF_CACHE_AGENT_TOKEN_SHA256=unused \
  FF_MAIL_AGENT_TOKEN_SHA256=unused >"$work/env"
{ cat "$work/env"; mail_relay_env "$work/relay" "$domain"; } >"$work/project/.env"
compose config --format json >"$work/config.json" 2>"$work/config.err" || fail "Compose can't read the file: $(cat "$work/config.err")"
check "FF's own Mailpit on the default network alone, never customers'" '["default"]' \
  "$(jq -c '.services.mail.networks | keys' "$work/config.json")"
check "customers' Mailpit on theirs alone, at its address, and sending on through no mailbox" '["customers"] 10.231.0.14 0' \
  "$(jq -r '.services["customer-mailpit"] | (.networks | keys | tojson), .networks.customers.ipv4_address,
    ([.environment // {} | keys[] | select(startswith("MP_SMTP_RELAY"))] | length)' "$work/config.json" | paste -sd' ')"
check "customers' mail server handing every message to customers' Mailpit" customer-mailpit:1025 \
  "$(jq -r '.services["customer-mail"].environment.FF_MAIL_RELAYHOST' "$work/config.json")"
published() { # <service>: the ports it publishes, <address>:<port>-><its own>
  jq -r --arg service "$1" '.services[$service].ports[] | "\(.host_ip):\(.published)->\(.target)"' "$work/config.json" | paste -sd' '
}
check "FF's own Mailpit: SMTP on docker0's address, for the cluster, and its page on the loopback, on 8026" \
  "127.0.0.1:1025->1025 127.0.0.1:8026->8025" "$(published mail)"
check "customers' Mailpit: its page alone, on the loopback, on 8126" "127.0.0.1:8126->8025" "$(published customer-mailpit)"

section "FF's own Mailpit, as Compose runs it, before a stand-in for the mailbox's server"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=the test's authority" -days 2 \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=smtp.mailbox.test -keyout "$work/tls/key.pem" 2>/dev/null |
  openssl x509 -req -CA "$work/ca.pem" -CAkey "$work/ca.key" -days 2 -out "$work/tls/cert.pem" 2>/dev/null \
    -extfile <(printf 'subjectAltName=DNS:smtp.mailbox.test\nextendedKeyUsage=serverAuth\n')
chmod 0644 "$work/tls/key.pem"
docker pull -q "$image" >/dev/null
ready() { # <Mailpit's API port>
  local _
  for _ in $(seq 1 60); do
    curl -fs --max-time 2 "http://127.0.0.1:$1/readyz" >/dev/null && return 0
    sleep 0.5
  done
  return 1
}
# <settings file, or nothing>: FF's own Mailpit as Compose runs it from the .env server.sh writes with them, its ports
# published here at random; Go trusts the test's authority alone, from SSL_CERT_FILE.
run_mail() {
  docker rm -f -v "$name-mail" >/dev/null 2>&1 || true
  { cat "$work/env"; mail_relay_env "$1" "$domain"; } >"$work/project/.env"
  compose run -d --quiet-pull --no-deps --name "$name-mail" -p 127.0.0.1::1025 -p 127.0.0.1::8025 \
    -e SSL_CERT_FILE=/test-ca.pem -v "$work/ca.pem:/test-ca.pem:ro" mail >/dev/null 2>"$work/run.err" ||
    fail "Compose doesn't run FF's own Mailpit: $(cat "$work/run.err")"
  smtp="$(docker port "$name-mail" 1025/tcp | head -1 | sed 's/.*://')"
  api="$(docker port "$name-mail" 8025/tcp | head -1 | sed 's/.*://')"
  ready "$api" || fail "FF's own Mailpit doesn't answer: $(docker logs --tail 5 "$name-mail" 2>&1)"
}
run_mail "$work/relay"
check "the password, as the container has it from Compose" same \
  "$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$name-mail" |
    grep -Fx -- "MP_SMTP_RELAY_PASSWORD=$password" >/dev/null && echo same || echo different)"
# The mailbox's server: TLS from the first byte, as port 465 takes it, and the login, its password hashed.
hash="$(printf '%s\n' "$password" | openssl passwd -apr1 -stdin)"
docker run -d --name "$name-mailbox" --network "${name}_default" --network-alias smtp.mailbox.test -p 127.0.0.1::8025 \
  -v "$work/tls:/tls:ro" -e MP_SMTP_TLS_CERT=/tls/cert.pem -e MP_SMTP_TLS_KEY=/tls/key.pem -e MP_SMTP_REQUIRE_TLS=true \
  -e "MP_SMTP_AUTH=no-reply@ffunc.cloud:$hash" "$image" >/dev/null
mailbox="$(docker port "$name-mailbox" 8025/tcp | head -1 | sed 's/.*://')"
ready "$mailbox" || fail "the stand-in mailbox doesn't answer: $(docker logs --tail 5 "$name-mailbox" 2>&1)"
check "Mailpit's own report: sent on through the mailbox, from its address, as server.sh checks it" \
  "true smtp.mailbox.test:1025 no-reply@ffunc.cloud" \
  "$(curl -fsS "http://127.0.0.1:$api/api/v1/webui" | jq -r '.MessageRelay | "\(.Enabled) \(.SMTPServer) \(.OverrideFrom)"')"

number=0
next() { # the next e-mail's number and subject, before the check that sends it, as send runs in a subshell
  number=$((number + 1))
  subject="The relay test, e-mail $number"
}
# <recipient...>: an e-mail of $subject from FF's own sender, as the backend sends one; prints curl's status.
send() {
  local to rcpt=()
  for to in "$@"; do rcpt+=(--mail-rcpt "$to"); done
  printf 'From: FF <no-reply@%s>\r\nTo: %s\r\nSubject: %s\r\nMessage-ID: <relay-test-%s-%s@%s>\r\n\r\nThe relay test.\r\n' \
    "$domain" "$(IFS=,; echo "$*")" "$subject" "$$" "$number" "$domain" >"$work/message"
  curl -sS --max-time 30 "smtp://127.0.0.1:$smtp" --mail-from "no-reply@$domain" "${rcpt[@]}" -T "$work/message" \
    2>"$work/curl.err" && echo 0 || echo refused
}
kept() { # <Mailpit's API port>: how many e-mails of $subject it keeps
  curl -fsS "http://127.0.0.1:$1/api/v1/messages?limit=500" | jq --arg subject "$subject" '[.messages[] | select(.Subject == $subject)] | length'
}
for to in amira@client.tn hello@ffunc.cloud Sami.Ben@Gmail.com; do
  next
  check "to $to: sent on, and kept" "0 1 1" "$(send "$to") $(kept "$api") $(kept "$mailbox")"
done
id="$(curl -fsS "http://127.0.0.1:$mailbox/api/v1/messages?limit=500" | jq -r --arg subject "$subject" '[.messages[] | select(.Subject == $subject)][0].ID')"
check "sent on from the mailbox's address, in From and the envelope, its name kept, the first sender in X-Original-From" \
  "FF no-reply@ffunc.cloud no-reply@ffunc.cloud true" \
  "$(curl -fsS "http://127.0.0.1:$mailbox/api/v1/message/$id" | jq -r '"\(.From.Name) \(.From.Address) \(.ReturnPath)"') $(
    curl -fsS "http://127.0.0.1:$mailbox/api/v1/message/$id/headers" | jq --arg sender "no-reply@$domain" '.["X-Original-From"][0] | contains($sender)')"
upper="$(tr a-z A-Z <<<"operator@$domain")"
for to in "operator@$domain" "smoke-1-mail@$domain" "status-probe@mail.$domain" "$upper" amira@ff.test someone@example.com \
  x@sub.example.net Y@EXAMPLE.ORG who@ff.example user@site.invalid root@localhost; do
  next
  check "to $to: kept, and sent on to no one" "0 1 0" "$(send "$to") $(kept "$api") $(kept "$mailbox")"
done
next
check "to a person and the operator at once: sent on, and kept" "0 1 1" \
  "$(send amira@client.tn "operator@$domain") $(kept "$api") $(kept "$mailbox")"

section "a password the mailbox refuses"
settings "$work/wrong" host=smtp.mailbox.test port=1025 security=tls user=no-reply@ffunc.cloud password=wrong \
  from=no-reply@ffunc.cloud
run_mail "$work/wrong"
next
check "to a person: refused, as the mailbox refuses it, and not kept, so that the sender knows and tries again" \
  "refused 0 0" "$(send amira@client.tn) $(kept "$api") $(kept "$mailbox")"
next
check "to the operator: kept, as it is sent on to no one" "0 1 0" "$(send "operator@$domain") $(kept "$api") $(kept "$mailbox")"

section "no mailbox"
run_mail ""
check "Mailpit's own report: sent on through none" false \
  "$(curl -fsS "http://127.0.0.1:$api/api/v1/webui" | jq -r .MessageRelay.Enabled)"
next
check "to a person: kept, and sent on to no one" "0 1 0" "$(send amira@client.tn) $(kept "$api") $(kept "$mailbox")"

checks_done mail-relay
