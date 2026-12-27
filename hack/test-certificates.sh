#!/usr/bin/env bash
# The certificate of the development server's wildcards (deploy/dev-server/certificates/renew.sh), against stand-ins:
# docker for lego, which writes the certificate a case asks for and says how it was run, and for the proxy's reload,
# which a case has refused; curl for the server's mail. No key; the first certificate; one that isn't due; one renewed,
# which the proxy reloads; lego failing; a certificate for other names, or another key's, or about to end, never
# installed; a reload refused, the certificate before put back; the trial; and the key's file. Needs openssl, no
# network and no Docker; in a few seconds.
#   hack/test-certificates.sh
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
renew="$repo/deploy/dev-server/certificates/renew.sh"
work="$(mktemp -d)"
source "$repo/hack/lib/checks.sh"
on_exit 'rm -rf "$work"'
home="$work/home" proxy="$work/proxy" record="$work/record" next="$work/next"
installed="$proxy/sites/ff-certificates/wildcards.pem"
mkdir -p "$work/bin" "$home/certificates" "$home/updater" "$proxy/sites" "$next"
printf 'mail=smtp://192.0.2.1:1025\noperator=operator@dev.example\n' >"$home/updater/settings"

# lego: what is in next/ is what Let's Encrypt gives, nothing when it is empty; fails when a case says so.
cat >"$work/bin/docker" <<'SH'
#!/usr/bin/env bash
if [ "$1" = compose ]; then
  echo "reload ${*: -4}" >>"$FF_TEST_RECORD"
  [ ! -e "$FF_TEST_WORK/reload-refused" ]
  exit
fi
folder=''
for argument in "$@"; do case "$argument" in *:/data) folder="${argument%:/data}" ;; esac; done
echo "lego $(printf '%s\n' "$@" | sed -n 's/^--domains=//p' | tr '\n' ' ')$(printf '%s\n' "$@" | grep -x letsencrypt-staging || true)" >>"$FF_TEST_RECORD"
if [ -e "$FF_TEST_WORK/lego-fails" ]; then echo "lego: the DNS key was refused"; exit 1; fi
mkdir -p "$folder/certificates"
cp "$FF_TEST_WORK"/next/wildcards.* "$folder/certificates/" 2>/dev/null || true
SH
cat >"$work/bin/curl" <<'SH'
#!/usr/bin/env bash
{ echo "to ${*}"; tr -d '\r'; } >>"$FF_TEST_WORK/mail"
SH
chmod +x "$work/bin/docker" "$work/bin/curl"

# <days> [<names>]: Let's Encrypt's next certificate, for the three wildcards unless other names are given.
certificate() {
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=test -days "$1" \
    -addext "subjectAltName=${2:-DNS:*.site.dev.ffunc.cloud,DNS:*.fn.dev.ffunc.cloud,DNS:*.s3.dev.ffunc.cloud}" \
    -keyout "$next/wildcards.key" -out "$next/wildcards.crt" 2>/dev/null
}
run() { # [option...]: the script run; its status printed, its output in out, what the stand-ins were told in record
  local status=0
  rm -f "$record" "$work/mail"
  PATH="$work/bin:$PATH" FF_TEST_WORK="$work" FF_TEST_RECORD="$record" FF_CERTIFICATES_HOME="$home" FF_CERTIFICATES_PROXY="$proxy" \
    bash "$renew" "$@" >"$work/out" 2>&1 || status=$?
  echo "$status"
}
recorded() { if [ -f "$record" ]; then tr '\n' ';' <"$record"; else echo nothing; fi; }
subject() { sed -n 's/^Subject: //p' "$work/mail" 2>/dev/null || true; }
is_installed() { if cat "$next/wildcards.crt" "$next/wildcards.key" | cmp -s - "$installed"; then echo installed; else echo "not installed"; fi; }
said() { grep -cF -- "$1" "$work/out" || true; }
# <file>: how many lines give the days left of a certificate made for 90: 90 within its first second, 89 after.
days_said() { grep -cE 'installed has (89|90) days left' "$1" || true; }
asked="lego *.fn.dev.ffunc.cloud *.s3.dev.ffunc.cloud *.site.dev.ffunc.cloud ;"

check "no key: nothing done, and it says who signs the wildcards" "0 nothing 1" \
  "$(run) $(recorded) $(said "the proxy's own authority signs dev.ffunc.cloud's wildcards")"

printf 'OVH_ENDPOINT=ovh-eu\nOVH_APPLICATION_KEY=a1\nOVH_APPLICATION_SECRET=the-dns-secret\nOVH_CONSUMER_KEY=c3\n' >"$home/certificates/dns-key"
certificate 90
check "the first certificate: asked for the three names, installed, root's alone; no reload, as no route names it yet" \
  "0 $asked installed 600 700" \
  "$(run) $(recorded) $(is_installed) $(stat -c %a "$installed") $(stat -c %a "$(dirname "$installed")")"

echo 'tls /etc/caddy/sites/ff-certificates/wildcards.pem /etc/caddy/sites/ff-certificates/wildcards.pem' >"$proxy/sites/ff.caddy"
check "the next day, not due: asked, the proxy left alone" "0 $asked 1" "$(run) $(recorded) $(days_said "$work/out")"

certificate 90
check "renewed: installed, and the proxy reads it again though its configuration is the same" \
  "0 ${asked}reload reload --force --config /etc/caddy/Caddyfile; installed" "$(run) $(recorded) $(is_installed)"

cp "$installed" "$work/good.pem"
kept() { cmp -s "$installed" "$work/good.pem" && echo "the one before kept" || echo changed; }
touch "$work/lego-fails"
check "lego failing: the certificate there stays, and the operator is e-mailed what it said, with the days left" \
  "1 $asked the one before kept FF's development server: the certificate of FF's wildcards wasn't got or renewed 1 1" \
  "$(run) $(recorded) $(kept) $(subject) $(grep -c 'the DNS key was refused' "$work/mail") $(days_said "$work/mail")"
rm "$work/lego-fails"

certificate 90 'DNS:*.fn.dev.ffunc.cloud'
check "a certificate for one of the three names: not installed, the operator e-mailed" \
  "1 the one before kept FF's development server: the certificate got isn't for dev.ffunc.cloud's three wildcards" \
  "$(run) $(kept) $(subject)"
certificate 6
check "one that ends within a week: not installed" "1 the one before kept 1" "$(run) $(kept) $(said 'ends within a week')"
certificate 90
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$next/wildcards.key" 2>/dev/null
check "one with another certificate's key: not installed" "1 the one before kept 1" "$(run) $(kept) $(said "isn't its key's")"

certificate 90
touch "$work/reload-refused"
check "a reload the proxy refuses: the certificate before put back, the operator e-mailed" \
  "1 the one before kept FF's development server: the proxy refused its reload with the new certificate, and keeps the one it had" \
  "$(run) $(kept) $(subject)"
rm "$work/reload-refused"
check "  ... and installed the next day, once it takes it" "0 installed" "$(run) $(is_installed)"

cp "$installed" "$work/good.pem"
certificate 90
check "the trial: staging asked, nothing installed, no reload, nothing of it left" \
  "0 ${asked%;}letsencrypt-staging; the one before kept 0" \
  "$(run --trial) $(recorded) $(kept) $(find "$home/certificates" -name '.run-*' | wc -l)"

# The secret has dashes, which mktemp never puts in a folder's name: the refusals print the file's path.
key_file() { printf "$1" >"$work/key" && echo "$(run --check-key "$work/key") $(said the-dns-secret)"; } # <lines>: its status, and how often its secret is printed
check "the key's file: the four settings, comments let through; one missing, empty or added refused, its secret never printed" \
  "0 0|1 0|1 0|1 0" \
  "$(key_file '# FF\nOVH_ENDPOINT=ovh-eu\nOVH_APPLICATION_KEY=a1\nOVH_APPLICATION_SECRET=the-dns-secret\n\nOVH_CONSUMER_KEY=c3\n')|$(
    key_file 'OVH_ENDPOINT=ovh-eu\nOVH_APPLICATION_KEY=a1\nOVH_APPLICATION_SECRET=the-dns-secret\n')|$(
    key_file 'OVH_ENDPOINT=ovh-eu\nOVH_APPLICATION_KEY=\nOVH_APPLICATION_SECRET=the-dns-secret\nOVH_CONSUMER_KEY=c3\n')|$(
    key_file 'OVH_ENDPOINT=ovh-eu\nOVH_APPLICATION_KEY=a1\nOVH_APPLICATION_SECRET=the-dns-secret\nOVH_CONSUMER_KEY=c3\nPATH=x\n')"

checks_done certificates
