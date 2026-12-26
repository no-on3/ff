#!/usr/bin/env bash
# FF on its development server, from this checkout (README.md): the checkout's files copied to the server's
# /data/ff/src, those git tracks and those it doesn't ignore, so never a .env, a key or node_modules; then
# server.sh run there as root, which installs or updates everything; then smoke.sh, a customer's path through the
# server's own proxy. The same command installs and updates; the server then updates itself at night, to master's
# newest commit that passed (updater/update.sh). The server's address and login stay in your SSH config: this script
# knows only the name it gives the server.
#   deploy/dev-server/install.sh <ssh host> [--no-smoke]
#   FF_ADMIN_ALLOW='<address>/32 …' deploy/dev-server/install.sh <ssh host>   # other addresses for the admin app
#   FF_UPDATER_KEY=<file> FF_UPDATER_TOKEN=<file> deploy/dev-server/install.sh <ssh host>
#       the updater's: the repository's read-only deploy key, its private half; a file holding a GitHub token that
#       reads the workflow's results. Each is carried once; the server keeps it until another is given.
#   FF_MAIL_RELAY=<file> deploy/dev-server/install.sh <ssh host>
#       the mailbox FF's own mail is sent on through, its server and login (mail-relay.sh says what the file holds):
#       checked here, then carried once, as the updater's are.
#   FF_DNS_KEY=<file> deploy/dev-server/install.sh <ssh host>
#       the key that writes the DNS records by which Let's Encrypt gives the certificate of function URLs, buckets and
#       sites (certificates/renew.sh says what the file holds): checked here, then carried once.
set -euo pipefail
host="${1:?usage: $0 <ssh host, as your SSH config names it> [--no-smoke]}"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo"
# The images' tag: the commit; with changes not committed, the moment too, so that each run's images are new ones.
version="$(git rev-parse --short=12 HEAD)"
if ! git diff --quiet HEAD || [ -n "$(git ls-files --others --exclude-standard)" ]; then version="$version-dirty-$(date +%s)"; fi
# The address the server sees this machine connect from, the operator's: the admin app and Keycloak's
# administration answer it alone.
admin_allow="${FF_ADMIN_ALLOW:-$(ssh "$host" 'echo "${SSH_CLIENT%% *}"')/32}"

for file in "${FF_UPDATER_KEY:-}" "${FF_UPDATER_TOKEN:-}" "${FF_MAIL_RELAY:-}" "${FF_DNS_KEY:-}"; do
  [ -z "$file" ] || [ -r "$file" ] || {
    echo "install.sh: can't read $file, which FF_UPDATER_KEY, FF_UPDATER_TOKEN, FF_MAIL_RELAY or FF_DNS_KEY names" >&2
    exit 2
  }
done
if [ -n "${FF_MAIL_RELAY:-}" ]; then
  source "$repo/deploy/dev-server/mail-relay.sh"
  domain="$(sed -n 's/^FF_API_HOST=api\.//p' "$repo/deploy/dev-server/k8s/edge.env")"
  mail_relay_env "$FF_MAIL_RELAY" "$domain" >/dev/null || exit 2
fi
[ -z "${FF_DNS_KEY:-}" ] || "$repo/deploy/dev-server/certificates/renew.sh" --check-key "$FF_DNS_KEY" || exit 2

echo "== the checkout, to $host:/data/ff/src ($version)"
ssh "$host" 'sudo install -d -o deploy -g deploy -m 0751 /data/ff && sudo install -d -o deploy -g deploy -m 0750 /data/ff/src &&
  sudo install -d -o deploy -g deploy -m 0700 /data/ff/secrets && sudo install -d -m 0700 /data/ff/updater /data/ff/certificates'
rsync -a --delete --filter=':- .gitignore' --exclude=.git --rsync-path='sudo -u deploy rsync' ./ "$host:/data/ff/src/"
# <folder> <name> <file>: the file, given on stdin, as /data/ff/<folder>/<name>, readable by the folder's owner alone
# (root, or for secrets/ deploy, as server.sh makes them); never on a command line.
carry() {
  [ -n "$3" ] || return 0
  local to="/data/ff/$1/$2"
  echo "== $2, to $host:$to"
  ssh "$host" "sudo sh -c 'umask 077 && cat >$to.new && chown --reference=/data/ff/$1 $to.new && mv $to.new $to'" <"$3"
}
carry updater deploy-key "${FF_UPDATER_KEY:-}"
carry updater github-token "${FF_UPDATER_TOKEN:-}"
carry secrets mail-relay "${FF_MAIL_RELAY:-}"
carry certificates dns-key "${FF_DNS_KEY:-}"

# The updater's lock, which an update holds: server.sh never runs twice at once.
ssh "$host" "sudo flock -n -E 75 /data/ff/updater/lock env FF_VERSION='$version' FF_ADMIN_ALLOW='$admin_allow' bash /data/ff/src/deploy/dev-server/server.sh" || {
  status=$?
  [ "$status" != 75 ] || echo "install.sh: the server is updating itself (journalctl -u ff-updater there): run this again once it ends" >&2
  exit "$status"
}
[ "${2:-}" = --no-smoke ] || ssh "$host" 'sudo bash /data/ff/src/deploy/dev-server/smoke.sh'
