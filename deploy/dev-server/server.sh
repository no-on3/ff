#!/usr/bin/env bash
# FF on its development server (README.md), as root, from the checkout it is in: /data/ff/src, where install.sh
# copies one, or the directory the updater fetched a commit into (updater/update.sh). k3s and gVisor; PostgreSQL, S3,
# mail, and customers' database, cache and mail servers beside the cluster, in Docker Compose; FF's passwords and
# keys, made once, in /data/ff/secrets; the images built here and given to k3s, and ff for the smoke test; deploy/k8s
# applied and the platform deployed by its deploy.sh; the first operator; FF's route in the server's own proxy
# (/data/proxy); every hostname checked through that proxy; then the status page, its probe on a timer and its web
# server beside the cluster; and the updater, on a timer. A step already done does nothing, so that an update is the
# same run. No password is ever printed, or put on a command line.
#   FF_VERSION=<the images' tag> FF_ADMIN_ALLOW=<address>/32 /data/ff/src/deploy/dev-server/server.sh
set -euo pipefail
home=/data/ff
src="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
secrets=$home/secrets
proxy=/data/proxy
source "$src/deploy/dev-server/mail-relay.sh"
source "$src/deploy/dev-server/data-folder.sh"
# FF's names on this server, as the edge's settings give them (k8s/edge.env): api.<domain> and the others.
domain="$(sed -n 's/^FF_API_HOST=api\.//p' "$src/deploy/dev-server/k8s/edge.env")"
# FF's website is at the domain above: its www, its bare name, which the proxy sends on to www, and docs, its
# documentation (www/README.md).
parent_domain="${domain#*.}"
version="${FF_VERSION:?the tag of the images, such as the commit}"
admin_allow="${FF_ADMIN_ALLOW:?the addresses, space apart, that reach the admin app and the administration of Keycloak}"
# What the development cluster runs (hack/k8s/env.sh, hack/k8s/gvisor-up.sh): this server runs what was tested.
k3s_version="$(sed -n 's/^export FF_K3S_IMAGE="${FF_K3S_IMAGE:-rancher\/k3s:\(.*\)}"$/\1/p' "$src/hack/k8s/env.sh" | sed 's/-k3s/+k3s/')"
gvisor_release="$(sed -n 's/^GVISOR_RELEASE="${GVISOR_RELEASE:-\(.*\)}"$/\1/p' "$src/hack/k8s/gvisor-up.sh")"
k3s_data=/data/kubernetes/k3s
edge_address=10.43.0.252 # the edge's Service, as the overlay fixes it (k8s/kustomization.yaml)
# What the proxy asks before it gets a certificate for a hostname that no route names, a customer's own domain: the
# edge passes it on to the backend, from the proxy alone (deploy/k8s/platform/edge/Caddyfile).
tls_ask="http://$edge_address/tls/allowed"
# The services beside the cluster (docker-compose.yml), <Service>:<port name>:<port docker0's address publishes>.
beside=(ff-dev-postgres:postgres:5433 ff-dev-s3:s3:8333 ff-dev-smtp:smtp:1025)
# Customers' database, cache and mail servers' network beside the cluster, and their addresses there: functions reach
# a server at docker0's address, and Docker sends the connection on to the server's own, which is what the cluster's
# firewall checks against functions' NetworkPolicy. The caches' ports are the backend's (k8s/backend.env).
customers_subnet=10.199.0.0/24 customers_gateway=10.199.0.1
data_db_address=10.199.0.10 cache_address=10.199.0.11 mail_address=10.199.0.12
# Their mail's Mailpit. Not 10.199.0.13, which FF's own held while it kept customers' mail too: Compose may start this
# one before it takes the other off this network.
customer_mailpit_address=10.199.0.14
cache_ports="$(sed -n 's/^FF_CACHE_PORTS=//p' "$src/deploy/dev-server/k8s/backend.env")"
# FF's inbox, which the operator reads: the backend's notices go there, and Alertmanager's alerts and the updater's
# reports, which this script gives it.
operator_inbox="$(sed -n 's/^FF_OPERATOR_EMAIL=//p' "$src/deploy/dev-server/k8s/backend.env")"
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml PATH="/usr/local/bin:$PATH"
compose=(docker compose --project-directory "$home")
work="$(mktemp -d "$home/.run-XXXXXX")" # on the data disk, readable by root alone: some files here hold secrets
trap 'rm -rf "$work"' EXIT

step() { echo "== $*"; }
fail() { echo "server.sh: $*" >&2; exit 1; }
# <file> <content> <mode>: writes it when it differs; true when it did.
write_if_changed() {
  if [ -f "$1" ] && [ "$(cat "$1")" = "$2" ]; then return 1; fi
  (umask 077 && printf '%s\n' "$2" >"$1.new") && chmod "$3" "$1.new" && mv "$1.new" "$1"
}
# <unit> <its data folder> <why, as comment lines>: the unit starts only once the disk that holds the folder is
# mounted. systemd takes it at the unit's next start: nothing restarts here.
wait_for_data() {
  install -d -m 0755 "/etc/systemd/system/$1.service.d"
  if write_if_changed "/etc/systemd/system/$1.service.d/wait-for-data.conf" "$3
[Unit]
RequiresMountsFor=$2" 0644; then
    systemctl daemon-reload
    echo "  $1 now waits for the disk of $2"
  fi
}
# <unit> <its folder> <when>: its service and its timer installed, systemd told when either changed, and the timer
# started unless it runs.
timer() {
  local changed=false file
  for file in "$1.service" "$1.timer"; do
    write_if_changed "/etc/systemd/system/$file" "$(cat "$2/$file")" 0644 && changed=true
  done
  if $changed; then systemctl daemon-reload; fi
  if systemctl is-enabled --quiet "$1.timer" && systemctl is-active --quiet "$1.timer"; then
    echo "  its timer runs, $3"
  else
    systemctl enable --now --quiet "$1.timer"
    echo "  its timer started, $3"
  fi
}

[ "$(id -u)" = 0 ] || fail "run it as root: install.sh runs it with sudo"
[ -n "$k3s_version" ] && [ -n "$gvisor_release" ] || fail "no k3s or gVisor version in $src/hack: is the checkout whole?"
[ -n "$domain" ] || fail "no FF_API_HOST=api.<domain> in $src/deploy/dev-server/k8s/edge.env"
[ -n "$cache_ports" ] || fail "no FF_CACHE_PORTS=<first>-<last> in $src/deploy/dev-server/k8s/backend.env"
[ -n "$operator_inbox" ] || fail "no FF_OPERATOR_EMAIL=<address> in $src/deploy/dev-server/k8s/backend.env"
[ -d "$proxy/sites" ] || fail "no proxy at $proxy: on this server, the projects' sites reach ports 80 and 443 through it"
# Customers' own domains take one thing of the server's own: that question, which Caddy takes for the whole proxy, in
# its main file alone. That file is the server's, which no project writes: looked for here, before anything changes.
grep -E "^[[:space:]]*ask $tls_ask[[:space:]]*\$" "$proxy/Caddyfile" >/dev/null ||
  fail "$proxy/Caddyfile lacks the question the proxy asks before a certificate for a customer's own domain: add, before its import line, { on_demand_tls { ask $tls_ask } }, each brace on a line of its own, and reload the proxy (README.md, \"Customers' own domains\")"
id deploy >/dev/null 2>&1 || fail "no user deploy, which owns /data/<project>"
host_address="$(ip -4 -o addr show docker0 | awk '{print $4}' | cut -d/ -f1)"
[ -n "$host_address" ] || fail "no address on docker0, where the services beside the cluster listen"
# The server's public address, where FF's names point: a customer's bare domain, which can't be a CNAME to a site's or
# a URL's host, must point there too, and the backend says so and checks it (FF_EDGE_ADDRESSES).
public_address="$(getent ahostsv4 "api.$domain" | awk 'NR == 1 {print $1}' || true)"
[ -n "$public_address" ] || fail "api.$domain has no address in the DNS: FF's names need their records (README.md, \"Reaching it\")"
# The mailbox FF's own mail is sent on through, which install.sh carries (mail-relay.sh): none, its relay off.
relay_env="$(mail_relay_env "$secrets/mail-relay" "$domain")" ||
  fail "$secrets/mail-relay can't be used: the line above says why"
relay_to="$(sed -n 's/^FF_MAIL_RELAY_HOST=//p' <<<"$relay_env")"
relay_to="${relay_to:+$relay_to:$(sed -n 's/^FF_MAIL_RELAY_PORT=//p' <<<"$relay_env")}"

step "FF's passwords and keys, made once ($secrets)"
# Others may pass through FF's folder, and list nothing, so that the status page's probe reaches its own, status/:
# everything else in it is deploy's or root's alone, by its own mode.
install -d -o deploy -g deploy -m 0751 "$home"
install -d -o deploy -g deploy -m 0700 "$secrets"
# <name> <command...>: secrets/<name>, made by the command when there is none, readable by root and deploy alone.
secret() {
  local file="$secrets/$1"
  shift
  [ -s "$file" ] && return 0
  (umask 077 && "$@" >"$file.new") && chown deploy:deploy "$file.new" && mv "$file.new" "$file"
}
password() { head -c 24 /dev/urandom | base64 | tr -d '/+=\n'; }
hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
for name in postgres-password ff-db-password keycloak-db-password keycloak-admin-password operator-password \
  s3-secret-key registry-backend-password registry-node-password data-db-superuser-password data-db-admin-password \
  grafana-password status-probe-password; do
  secret "$name" password
done
secret s3-access-key sh -c "printf 'ffdev%s' '$(hex 8)'"
secret log-store-delete-key hex 32
# The backend's tokens at the agents of customers' caches and mail, which keep their SHA-256 alone.
secret cache-agent-token hex 32
secret mail-agent-token hex 32
secret encryption-keys sh -c 'echo "$(date +%Y-%m):$(head -c 32 /dev/urandom | base64)"'
# The code registry's two users, bcrypt, by Apache's htpasswd in its image, each password on its stdin.
registry_users() {
  { docker run --rm -i httpd:2.4.69-alpine htpasswd -niBC 12 ff-backend <"$secrets/registry-backend-password"
    docker run --rm -i httpd:2.4.69-alpine htpasswd -niBC 12 ff-node <"$secrets/registry-node-password"; } | grep .
}
secret registry-htpasswd registry_users
secret s3.json python3 -c '
import json, sys
key, secret = (open(f"{sys.argv[1]}/{name}").read() for name in ("s3-access-key", "s3-secret-key"))
print(json.dumps({"identities": [{"name": "ff", "credentials": [{"accessKey": key, "secretKey": secret}],
  "actions": ["Admin", "Read", "List", "Tagging", "Write"]}]}))' "$secrets"
# SeaweedFS reads it as the user its image's entrypoint runs it as, uid 1000, which can't read deploy's own files:
# the file is that uid's, its group deploy's, and nobody else's. On the host, uid 1000 may be a login user (on this
# server, ubuntu, who has sudo anyway).
chown 1000:deploy "$secrets/s3.json"
chmod 0440 "$secrets/s3.json"

step "PostgreSQL, S3, mail, and customers' database, cache and mail servers beside the cluster, on $host_address ($home)"
wait_for_data docker /data/docker "# Docker keeps its data on the /data volume (data-root in /etc/docker/daemon.json). fstab mounts /data with
# nofail, so without this Docker can start first and come up on an empty folder: on the 2026-12-14 boot it saw
# no containers, volumes or networks."
install -o deploy -g deploy -m 0644 "$src/deploy/dev-server/docker-compose.yml" "$home/docker-compose.yml"
env_file="FF_HOST_ADDRESS=$host_address
FF_DOMAIN=$domain
POSTGRES_PASSWORD=$(cat "$secrets/postgres-password")
FF_DATA_DB_SUPERUSER_PASSWORD=$(cat "$secrets/data-db-superuser-password")
FF_DATA_DB_ADMIN_PASSWORD=$(cat "$secrets/data-db-admin-password")
FF_CUSTOMERS_SUBNET=$customers_subnet
FF_CUSTOMERS_GATEWAY=$customers_gateway
FF_DATA_DB_ADDRESS=$data_db_address
FF_CACHE_ADDRESS=$cache_address
FF_MAIL_ADDRESS=$mail_address
FF_CUSTOMER_MAILPIT_ADDRESS=$customer_mailpit_address
FF_CACHE_PORTS=$cache_ports
FF_CACHE_AGENT_TOKEN_SHA256=$(sha256sum <"$secrets/cache-agent-token" | cut -d' ' -f1)
FF_MAIL_AGENT_TOKEN_SHA256=$(sha256sum <"$secrets/mail-agent-token" | cut -d' ' -f1)
$relay_env"
write_if_changed "$home/.env" "$env_file" 0600 || true
chown deploy:deploy "$home/.env"
# Customers' servers' images, without BuildKit's provenance attestation, which names each build: with it, the same
# files make a new image each time, and Compose would start each server again, every customer's cache emptied and
# every session on their databases ended. This server's Compose (2.40) doesn't pass on its own `provenance: false`.
for name in data-db cache mail; do
  docker build -q --provenance=false -t "ff-$name:dev-server" "$src/deploy/$name" >/dev/null
done
# Last before the start, as FF is down from the moment PostgreSQL stops until Compose starts it in the folder.
postgres_in_folder postgres ff_postgres /var/lib/ff/postgres || fail "FF's PostgreSQL has no data folder: the line above says why"
"${compose[@]}" up -d --no-build --wait --quiet-pull >"$work/compose.log" 2>&1 ||
  { tail -20 "$work/compose.log" >&2; fail "the services beside the cluster didn't start"; }
# The backend's and Keycloak's databases, each with its user: made once, their passwords set each run. The SQL,
# passwords and all, goes on psql's stdin, never its command line.
for pair in ff:ff-db-password keycloak:keycloak-db-password; do
  name="${pair%%:*}"
  "${compose[@]}" exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -q >/dev/null <<SQL
SELECT 'CREATE ROLE $name LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$name') \gexec
ALTER ROLE $name PASSWORD '$(cat "$secrets/${pair#*:}")';
SELECT 'CREATE DATABASE $name OWNER $name' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '$name') \gexec
SQL
done
# S3 refuses an unsigned request once it runs with FF's identities: without them it would answer it, and a
# SeaweedFS that can't read them stops within seconds, which Compose's "running" doesn't tell.
for i in $(seq 1 60); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://$host_address:8333/")" = 403 ] && break
  [ "$i" -lt 60 ] || { "${compose[@]}" logs --tail 5 s3 >&2; fail "S3 doesn't refuse an unsigned request on $host_address:8333"; }
  sleep 2
done
# FF's own mail sent on through the server's mailbox, or through none, as Mailpit itself says.
relay="$(curl -fsS --max-time 5 http://127.0.0.1:8026/api/v1/webui | python3 -c 'import json, sys
relay = json.load(sys.stdin)["MessageRelay"]
print(relay["SMTPServer"] if relay["Enabled"] else "")')" || fail "FF's own Mailpit doesn't answer on 127.0.0.1:8026"
[ "$relay" = "$relay_to" ] ||
  fail "FF's own Mailpit sends on through '$relay', where $secrets/mail-relay says '$relay_to'"
echo "  FF's own mail kept on 127.0.0.1:8026${relay_to:+ and sent on through $relay_to}; customers' on 127.0.0.1:8126"
# The agents of customers' caches and mail answer the backend's token, at their names, with the certificates they
# made from their own CAs, which the backend gets too (the overlay); the mail server's Postfix runs.
"${compose[@]}" cp cache:/var/lib/ff-cache/tls/ca.crt "$work/cache-ca.crt"
"${compose[@]}" cp customer-mail:/var/lib/ff-mail/tls/ca.crt "$work/mail-ca.crt"
for agent in cache:6390 mail:6391; do
  name="${agent%%:*}" port="${agent#*:}"
  printf 'authorization: Bearer %s\n' "$(cat "$secrets/$name-agent-token")" >"$work/$name-agent-header"
  for i in $(seq 1 30); do
    status="$(curl -s -o "$work/$name-health" -w '%{http_code}' --max-time 3 --cacert "$work/$name-ca.crt" -H "@$work/$name-agent-header" \
      --resolve "$name.$domain:$port:$host_address" "https://$name.$domain:$port/health")"
    [ "$status" = 200 ] && break
    [ "$i" -lt 30 ] || fail "the $name server's agent doesn't answer its token at $name.$domain:$port (it said $status)"
    sleep 2
  done
done
python3 -c 'import json, sys; sys.exit(0 if json.load(open(sys.argv[1]))["postfix"] else 1)' "$work/mail-health" ||
  { "${compose[@]}" logs --tail 5 customer-mail >&2; fail "the mail server's Postfix doesn't run"; }
echo "  running: $("${compose[@]}" ps --format '{{.Service}}' | sort | paste -sd' '); S3 with FF's identities; both agents"

step "k3s $k3s_version, without its ingress and load balancer, and gVisor $gvisor_release"
wait_for_data k3s "$k3s_data" "# k3s keeps its data on the /data volume (data-dir in /etc/rancher/k3s/config.yaml). fstab mounts /data with
# nofail, so without this k3s can start first and make a new, empty cluster in an empty folder of the root disk."
changed=false
install -d -m 0755 /etc/rancher/k3s
write_if_changed /etc/rancher/k3s/config.yaml "# FF's development server (deploy/dev-server/server.sh). The server's proxy owns ports 80 and 443: no ingress,
# no load balancer, and node ports on the loopback alone, so that no Service is public by mistake. Secrets
# encrypted in its store, everything but the store on the data disk, and the node ready for gVisor.
data-dir: $k3s_data
disable: [traefik, servicelb]
secrets-encryption: true
write-kubeconfig-mode: \"0600\"
node-label: [\"ff.dev/gvisor=true\"]
kube-proxy-arg: [\"nodeport-addresses=127.0.0.1/32\"]" 0600 && changed=true
# The nodes pull code images from the registry's fixed address, as ff-node (deploy/k8s/README.md, "The code registry").
write_if_changed /etc/rancher/k3s/registries.yaml "mirrors:
  registry.ff.internal:
    endpoint:
      - \"http://10.43.0.250:5000\"
configs:
  \"10.43.0.250:5000\":
    auth:
      username: ff-node
      password: \"$(cat "$secrets/registry-node-password")\"" 0600 && changed=true
# gVisor's release, checked against the SHA-512 it is published with, as hack/k8s/gvisor-up.sh installs it.
if ! /usr/local/bin/runsc --version 2>/dev/null | grep "release-$gvisor_release" >/dev/null; then
  base="https://storage.googleapis.com/gvisor/releases/release/$gvisor_release/$(uname -m)"
  curl -fsSL --retry 3 -o "$work/gvisor.tar.zstd" "$base/gvisor.tar.zstd"
  curl -fsSL --retry 3 -o "$work/gvisor.tar.zstd.sha512" "$base/gvisor.tar.zstd.sha512"
  (cd "$work" && sha512sum -c --quiet gvisor.tar.zstd.sha512)
  files=(runsc containerd-shim-runsc-v1 gvisor-bin/gvisor_sentry gvisor-bin/gvisor-sentry-prewarmer gvisor-bin/runsc-fd-parking)
  mkdir -p "$work/gvisor" /usr/local/bin/gvisor-bin
  tar --zstd -xf "$work/gvisor.tar.zstd" -C "$work/gvisor" "${files[@]}"
  for f in "${files[@]}"; do install -m 0755 "$work/gvisor/$f" "/usr/local/bin/$f"; done
  echo "  gVisor $gvisor_release installed, its SHA-512 checked"
  changed=true
fi
install -d -m 0755 "$k3s_data/agent/etc/containerd/config-v3.toml.d"
write_if_changed "$k3s_data/agent/etc/containerd/config-v3.toml.d/10-gvisor.toml" "version = 3

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = \"io.containerd.runsc.v1\"" 0644 && changed=true
# Last before its restart, as the cluster changes nothing from the moment k3s stops: a move leaves it stopped.
k3s_store_in_folder "$k3s_data" /var/lib/ff/k3s-store || fail "k3s's store has no folder: the line above says why"
systemctl is-active --quiet k3s || changed=true
if [ "$(k3s --version 2>/dev/null | awk 'NR == 1 {print $3}')" != "$k3s_version" ]; then
  # The install script of that very release, which checks the binary against the release's SHA-256.
  curl -fsSL --retry 3 -o "$work/install-k3s.sh" "https://raw.githubusercontent.com/k3s-io/k3s/$k3s_version/install.sh"
  INSTALL_K3S_VERSION="$k3s_version" sh "$work/install-k3s.sh" >"$work/install-k3s.log" 2>&1 ||
    { tail -20 "$work/install-k3s.log" >&2; fail "k3s's installation failed"; }
  echo "  k3s $k3s_version installed"
elif [ "$changed" = true ]; then
  systemctl restart k3s
  echo "  k3s restarted, for new settings or its store's move"
fi
for _ in $(seq 1 90); do kubectl get nodes 2>/dev/null | grep ' Ready ' >/dev/null && break; sleep 2; done
kubectl wait --for=condition=Ready node --all --timeout=180s >/dev/null
for _ in $(seq 1 60); do kubectl -n kube-system get deployment coredns >/dev/null 2>&1 && break; sleep 2; done
kubectl -n kube-system rollout status deployment/coredns --timeout=180s >/dev/null
# Pods reach the node's API server, for CoreDNS and the backend, and its kubelet; and, at docker0's address, the
# services beside the cluster, as their Services send them to the host itself, where the firewall checks them.
# Nothing else of the node. Functions' own NetworkPolicy opens none of those services.
for port in 6443 10250; do
  ufw allow proto tcp from 10.42.0.0/16 to any port "$port" comment "FF dev server: k3s pods to the node" >/dev/null
done
for entry in "${beside[@]}"; do
  ufw allow proto tcp from 10.42.0.0/16 to "$host_address" port "${entry##*:}" comment "FF dev server: k3s pods to ${entry%%:*}" >/dev/null
done
# Customers' database, cache and mail servers by their names, inside the cluster, where the internet's DNS doesn't
# answer them: docker0's address, where each listens.
dns="db.$domain:53 cache.$domain:53 mail.$domain:53 {
    hosts {
        $host_address db.$domain cache.$domain mail.$domain
    }
}"
if [ "$(kubectl -n kube-system get configmap coredns-custom -o jsonpath='{.data.ff-dev-server\.server}' 2>/dev/null)" != "$dns" ]; then
  kubectl -n kube-system create configmap coredns-custom --from-literal=ff-dev-server.server="$dns" --dry-run=client -o yaml |
    kubectl apply --server-side --force-conflicts -f - >/dev/null
  kubectl -n kube-system rollout restart deployment/coredns >/dev/null
  kubectl -n kube-system rollout status deployment/coredns --timeout=180s >/dev/null
fi
echo "  $(kubectl get nodes --no-headers | awk '{print $1, $2, $5}'), RuntimeClass handler runsc"

step "the images, $version, built here and given to k3s"
docker build -q -t "ff-backend:$version" "$src/BE" >/dev/null
for app in console:FE admin:admin; do
  docker build -q -t "ff-${app%%:*}:$version" --build-arg VITE_API_URL="https://api.$domain" \
    --build-arg VITE_OIDC_AUTHORITY="https://login.$domain/realms/ff" "$src/${app#*:}" >/dev/null
done
docker build -q -t "ff-edge:$version" "$src/deploy/edge" >/dev/null
docker build -q -t ff-runtime-nodejs:24-v4 "$src/runtimes/nodejs" >/dev/null
docker build -q -t ff-runtime-python:3.13-v4 "$src/runtimes/python" >/dev/null
images=("ff-backend:$version" "ff-console:$version" "ff-admin:$version" "ff-edge:$version" ff-runtime-nodejs:24-v4 ff-runtime-python:3.13-v4)
docker save "${images[@]}" | k3s ctr -n k8s.io images import - >/dev/null
echo "  ${images[*]}"

step "deploy/k8s: base, the Secrets, logging, monitoring, gVisor's RuntimeClass"
kubectl apply -k "$src/deploy/k8s/base" >/dev/null
# <namespace> <name> <create secret generic's arguments...>: made or updated, server-side, so that no copy of its
# values lands in an annotation.
apply_secret() {
  local namespace=$1 name=$2
  shift 2
  kubectl -n "$namespace" create secret generic "$name" "$@" --dry-run=client -o yaml |
    kubectl apply --server-side --force-conflicts -f - >/dev/null
}
apply_secret ff-system victoria-logs-delete-key --from-file=key="$secrets/log-store-delete-key"
apply_secret ff-system ff-encryption-keys --from-file=keys="$secrets/encryption-keys"
apply_secret ff-system ff-backend --from-file=DB_PASSWORD="$secrets/ff-db-password" \
  --from-file=FF_OBJECT_STORE_ACCESS_KEY="$secrets/s3-access-key" --from-file=FF_OBJECT_STORE_SECRET_KEY="$secrets/s3-secret-key" \
  --from-literal=FF_SMTP_URL=smtp://ff-dev-smtp.ff-system.svc.cluster.local:1025 \
  --from-file=FF_CODE_REGISTRY_PASSWORD="$secrets/registry-backend-password" \
  --from-file=FF_DATA_DB_ADMIN_PASSWORD="$secrets/data-db-admin-password" \
  --from-file=FF_CACHE_AGENT_TOKEN="$secrets/cache-agent-token" --from-file=FF_EMAIL_AGENT_TOKEN="$secrets/mail-agent-token"
apply_secret ff-system ff-code-registry --from-file=htpasswd="$secrets/registry-htpasswd"
apply_secret ff-system keycloak --from-file=KC_DB_PASSWORD="$secrets/keycloak-db-password" \
  --from-literal=KC_BOOTSTRAP_ADMIN_USERNAME=admin --from-file=KC_BOOTSTRAP_ADMIN_PASSWORD="$secrets/keycloak-admin-password" \
  --from-literal=FF_SMTP_PASSWORD=unused
kubectl apply -k "$src/deploy/k8s/logging" >/dev/null
kubectl apply -f "$src/deploy/k8s/monitoring/base/00-namespace.yaml" >/dev/null
sed "s|@OPERATOR_INBOX@|$operator_inbox|" "$src/deploy/dev-server/alertmanager.yaml" >"$work/alertmanager.yaml"
alerts_before="$(kubectl -n ff-monitoring get secret alertmanager-config -o jsonpath='{.data.alertmanager\.yaml}' 2>/dev/null || true)"
apply_secret ff-monitoring alertmanager-config --from-file=alertmanager.yaml="$work/alertmanager.yaml"
# Alertmanager reads its configuration at start only, so a new one restarts it, as hack/k8s/monitoring-up.sh does.
if [ "$alerts_before" != "$(base64 -w0 <"$work/alertmanager.yaml")" ] && kubectl -n ff-monitoring get deployment alertmanager >/dev/null 2>&1; then
  kubectl -n ff-monitoring rollout restart deployment/alertmanager >/dev/null
fi
apply_secret ff-monitoring grafana-admin --from-file=password="$secrets/grafana-password"
kubectl apply -k "$src/deploy/k8s/monitoring/base" >/dev/null
kubectl apply -f "$src/deploy/k8s/optional/runtimeclass-gvisor.yaml" >/dev/null

step "the platform, with deploy/k8s/platform/deploy.sh"
overlay="$home/overlay"
rm -rf "$overlay"
install -d -m 0700 "$overlay"
# The CAs of customers' database and cache servers, which the backend reads and hands to functions' pods, and of
# their mail server, which the backend checks it against.
"${compose[@]}" cp data-db:/var/lib/postgresql/tls/ca.crt "$overlay/data-db-ca.crt"
cp "$work/cache-ca.crt" "$work/mail-ca.crt" "$overlay/"
# The production realm, its mail to the server's Mailpit, which takes neither TLS nor a login.
python3 - "$src/deploy/k8s/platform/keycloak/ff-realm.json" "$overlay/ff-realm.json" <<'PY'
import json, sys
realm = json.load(open(sys.argv[1]))
realm["smtpServer"].update({"starttls": "false", "auth": "false"})
realm["smtpServer"].pop("user", None)
json.dump(realm, open(sys.argv[2], "w"), indent=2)
PY
# The services beside the cluster, where Compose publishes them: applied with the migrations, as their Services are.
for entry in "${beside[@]}"; do
  IFS=: read -r name port_name port <<<"$entry"
  printf -- '---\napiVersion: discovery.k8s.io/v1\nkind: EndpointSlice\nmetadata:\n  name: %s\n  namespace: ff-system\n  labels: {kubernetes.io/service-name: %s, ff.dev/deploy-step: migrations}\naddressType: IPv4\nports: [{name: %s, port: %s, protocol: TCP}]\nendpoints: [{addresses: ["%s"]}]\n' \
    "$name" "$name" "$port_name" "$port" "$host_address"
done >"$overlay/endpoints.yaml"
# The server's own proxy reaches the edge from the host: kube-proxy gives its connections the node's address on the
# pod network, the first of the node's pod range.
trusted="$(kubectl get node -o jsonpath='{.items[0].spec.podCIDR}' | sed 's#0/24$#1/32#')"
# The version this script is of, by its own folder: the updater runs it beside the one installed, before it takes its place.
cat >"$overlay/kustomization.yaml" <<EOF
# Made by deploy/dev-server/server.sh on each run: deploy/dev-server/k8s and what is this server's own.
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - $(realpath --relative-to="$overlay" "$src")/deploy/dev-server/k8s
  - endpoints.yaml
configMapGenerator:
  - name: ff-backend
    namespace: ff-system
    behavior: merge
    literals:
      - FF_DATA_DB_ADMIN_HOST=$host_address
      - FF_DATA_DB_CIDRS=$data_db_address/32
      - FF_CACHE_CIDRS=$cache_address/32
      - FF_EDGE_ADDRESSES=$public_address
  - name: ff-edge
    namespace: ff-edge
    behavior: merge
    literals:
      - FF_ADMIN_ALLOW=$admin_allow
      - FF_EDGE_TRUSTED_PROXIES=$trusted
  - name: keycloak-realm
    namespace: ff-system
    behavior: replace
    files: [ff-realm.json]
  - name: ff-data-db-ca
    namespace: ff-system
    files: [ca.crt=data-db-ca.crt]
  - name: ff-cache-ca
    namespace: ff-system
    files: [ca.crt=cache-ca.crt]
  - name: ff-email-ca
    namespace: ff-system
    files: [ca.crt=mail-ca.crt]
images:
  - {name: ff-backend, newTag: "$version"}
  - {name: ff-console, newTag: "$version"}
  - {name: ff-admin, newTag: "$version"}
  - {name: ff-edge, newTag: "$version"}
EOF
"$src/deploy/k8s/platform/deploy.sh" "$overlay" >"$work/deploy.log" 2>&1 || { tail -30 "$work/deploy.log" >&2; fail "deploy.sh failed"; }
grep -E 'executed successfully|No migrations|^platform deployed$|^functions run' "$work/deploy.log" | sed 's/^/  /'

# FF's realm makes each user's e-mail address its username (registrationEmailAsUsername).
operator="operator@$domain"
step "the first operator, $operator"
kubectl -n ff-system port-forward service/keycloak 18080:8080 >/dev/null 2>&1 &
forward=$!
trap 'kill "$forward" 2>/dev/null || true; rm -rf "$work"' EXIT
for _ in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:18080/realms/ff && break; sleep 1; done
kc="http://127.0.0.1:18080"
curl -fsS "$kc/realms/master/protocol/openid-connect/token" -d grant_type=password -d client_id=admin-cli -d username=admin \
  --data-urlencode "password@$secrets/keycloak-admin-password" | python3 -c 'import json, sys; print("authorization: Bearer " + json.load(sys.stdin)["access_token"])' >"$work/admin-header"
users_named() { curl -fsS -H "@$work/admin-header" "$kc/admin/realms/ff/users?username=$1&exact=true"; }
if [ "$(users_named "$operator")" = "[]" ]; then
  python3 - "$secrets/operator-password" "$operator" >"$work/operator.json" <<'PY'
import json, sys
print(json.dumps({"username": sys.argv[2], "email": sys.argv[2], "emailVerified": True, "enabled": True,
  "firstName": "FF", "lastName": "Operator", "credentials": [{"type": "password", "value": open(sys.argv[1]).read(), "temporary": False}]}))
PY
  curl -fsS -H "@$work/admin-header" -H 'content-type: application/json' -d "@$work/operator.json" "$kc/admin/realms/ff/users"
  echo "  made, its password in $secrets/operator-password, its one-time password set at its first login"
fi
# Its role each run, which Keycloak grants once: a run stopped between the two steps leaves nothing half done.
id="$(users_named "$operator" | python3 -c 'import json, sys; print(json.load(sys.stdin)[0]["id"])')"
curl -fsS -H "@$work/admin-header" "$kc/admin/realms/ff/roles/ff-operator" | python3 -c 'import json, sys; print(json.dumps([json.load(sys.stdin)]))' >"$work/role.json"
curl -fsS -H "@$work/admin-header" -H 'content-type: application/json' -d "@$work/role.json" "$kc/admin/realms/ff/users/$id/role-mappings/realm"
echo "  $operator has the realm role ff-operator"

step "a certificate that browsers trust for function URLs, buckets and sites (certificates/renew.sh, $home/certificates)"
install -d -m 0700 "$home/certificates"
wildcards_pem=sites/ff-certificates/wildcards.pem # in the proxy's folder, which its container has as /etc/caddy/sites
wildcards_tls=internal                            # the proxy's own authority, without the key
if [ -s "$home/certificates/dns-key" ]; then
  # A renewal that fails has e-mailed the operator, and the certificate there is still good: the install goes on with
  # it. The first one that fails leaves none.
  bash "$src/deploy/dev-server/certificates/renew.sh" ||
    [ -s "$proxy/$wildcards_pem" ] || fail "no certificate for FF's wildcards: the lines above say why"
  wildcards_tls="/etc/caddy/$wildcards_pem /etc/caddy/$wildcards_pem"
  timer ff-certificates "$src/deploy/dev-server/certificates" "once a day"
else
  echo "  no DNS key, which install.sh carries (FF_DNS_KEY=<file>): the proxy's own authority signs them"
fi

step "FF's route in the server's own proxy ($proxy/sites/ff.caddy)"
root="$(kubectl -n ff-edge exec deploy/ff-edge -- cat /data/caddy/pki/authorities/local/root.crt | openssl x509 -outform der | base64 -w0)"
sed -e "s|@DOMAIN@|$domain|g" -e "s|@PARENT_DOMAIN@|$parent_domain|g" -e "s|@EDGE_ADDRESS@|$edge_address|" -e "s|@EDGE_ROOT@|$root|" \
  -e "s|@WILDCARDS_TLS@|$wildcards_tls|" \
  "$src/deploy/dev-server/ff.caddy" >"$work/ff.caddy"
if cmp -s "$work/ff.caddy" "$proxy/sites/ff.caddy"; then
  echo "  unchanged"
else
  [ -f "$proxy/sites/ff.caddy" ] && cp -p "$proxy/sites/ff.caddy" "$work/ff.caddy.before"
  install -o deploy -g deploy -m 0644 "$work/ff.caddy" "$proxy/sites/ff.caddy"
  # The proxy checks a configuration as it reloads it, and keeps the one it has when it is refused: the file goes
  # back as it was too, so that no other project's next reload meets it.
  if ! docker compose --project-directory "$proxy" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >"$work/reload.log" 2>&1; then
    if [ -f "$work/ff.caddy.before" ]; then cp -p "$work/ff.caddy.before" "$proxy/sites/ff.caddy"; else rm -f "$proxy/sites/ff.caddy"; fi
    tail -5 "$work/reload.log" >&2
    fail "the proxy refused FF's route: put back as it was"
  fi
  echo "  installed, the proxy reloaded"
fi

step "every hostname, through the server's proxy, as from the internet"
# Let's Encrypt's certificates for the fixed names, which the proxy asks for once it has the route: a minute
# or so the first time. Checked against the system's roots alone. Each name needs its record in the DNS (README.md).
# The status page answers once its own step has started its web server, and the downloads site, the website and the
# documentation once their account has them (README.md); the proxy has their certificates before.
for host in {api,console,admin,login,s3,sqs,sns,email,lambda,status,get}."$domain" {www,docs}."$parent_domain" "$parent_domain"; do
  for i in $(seq 1 60); do
    curl -s -o /dev/null --cacert /etc/ssl/certs/ca-certificates.crt --resolve "$host:443:127.0.0.1" "https://$host/" && break
    [ "$i" -lt 60 ] || fail "no certificate from Let's Encrypt for $host after 3 minutes: the proxy's log says why (docker compose --project-directory $proxy logs caddy)"
    sleep 3
  done
done
# Then as a browser that trusts the system's roots and the proxy's own, which signs function URLs', buckets' and sites'
# on a server without the DNS key.
{ cat /etc/ssl/certs/ca-certificates.crt
  docker compose --project-directory "$proxy" exec -T caddy cat /data/caddy/pki/authorities/local/root.crt; } >"$work/roots.pem"
passed=0
check() { # <description> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "  ok   $1"; passed=$((passed + 1)); else echo "  FAIL $1 (expected '$2', got '$3')" >&2; exit 1; fi
}
# <host> <path> [curl option...]: the answer's status, its body in $work/body, its headers in $work/headers.
at() {
  local host=$1 path=$2
  shift 2
  curl -sS --cacert "$work/roots.pem" --resolve "$host:443:127.0.0.1" -D "$work/headers" -o "$work/body" -w '%{http_code}' "$@" "https://$host$path"
}
header() { tr -d '\r' <"$work/headers" | awk -F': ' -v name="$1" 'tolower($1) == name {print $2}'; }
check "the console, with the edge's HSTS" "200 true max-age=31536000; includeSubDomains" \
  "$(at "console.$domain" /) $(grep -q '<div id="root">' "$work/body" && echo true || echo false) $(header strict-transport-security)"
check "the API: ready, its database and the cluster answering" '200 {"database":"ok","kubernetes":"ok"}' \
  "$(at "api.$domain" /readyz) $(python3 -c 'import json, sys; print(json.dumps(json.load(open(sys.argv[1]))["checks"], separators=(",", ":")))' "$work/body")"
check "the login: the realm's issuer is the public address" "200 https://login.$domain/realms/ff" \
  "$(at "login.$domain" /realms/ff/.well-known/openid-configuration) $(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["issuer"])' "$work/body")"
check "the admin app and Keycloak's administration refuse an address not allowed: this machine's" "403 403" \
  "$(at "admin.$domain" /) $(at "login.$domain" /admin/master/console/)"
check "buckets' S3 endpoint: S3's refusal of an unsigned request" 403 "$(at "s3.$domain" /)"
# A host under the function domain, the S3 endpoint or the sites' domain that is no URL, no bucket and no site: the
# edge gets no certificate for it, as the backend says no. Asked of the edge itself, beside a name it serves: the proxy
# sends these hosts' requests to the edge over the connections it keeps open for them, whichever host opened one, and
# the status page's probe asks for its site and its function's URL every minute, so through the proxy such a host
# reaches the edge, and the backend's own answer, unless no connection is open, as just after the edge restarts.
base64 -d <<<"$root" | openssl x509 -inform der -out "$work/edge-root.pem"
edge_at() { # <host>: the edge's answer's status, from the edge itself; 000 when it has no certificate for the host
  curl -s --max-time 20 --cacert "$work/edge-root.pem" --resolve "$1:443:$edge_address" -o /dev/null -w '%{http_code}' \
    "https://$1/" || true
}
check "a host that is no function URL, no bucket or no site gets no certificate from the edge, which serves the console" \
  "200 000 000 000" "$(edge_at "console.$domain") $(edge_at "nothing-$(hex 4).fn.$domain") $(edge_at "nobody-$(hex 4).s3.$domain") $(
    edge_at "nosite-$(hex 4).site.$domain")"
if [ "$wildcards_tls" != internal ]; then
  # Any host under a wildcard, whatever answers there: the handshake, checked against the system's roots alone.
  trusted() { # <host>: curl's verdict on the certificate, 0 when it is good
    curl -s --max-time 20 --cacert /etc/ssl/certs/ca-certificates.crt --resolve "$1:443:127.0.0.1" -o /dev/null -w '%{ssl_verify_result}' "https://$1/" || true
  }
  check "function URLs', buckets' and sites' hosts: a certificate that browsers trust, through the proxy" "0 0 0" \
    "$(trusted "any-$(hex 4).fn.$domain") $(trusted "any-$(hex 4).s3.$domain") $(trusted "any-$(hex 4).site.$domain")"
fi
check "queues' SQS endpoint: SQS's refusal of an unsigned request" "true" \
  "$(code="$(at "sqs.$domain" / -X POST)"; [ "${code:0:1}" = 4 ] && echo true || echo "false ($code)")"
check "topics' SNS endpoint: SNS's refusal of an unsigned request" "403 MissingAuthenticationToken" \
  "$(at "sns.$domain" / -X POST) $(sed -n 's|.*<Code>\(.*\)</Code>.*|\1|p' "$work/body")"
check "customers' mail's SES endpoint: SES's refusal of an unsigned request" "403 MissingAuthenticationTokenException" \
  "$(at "email.$domain" /v2/email/account) $(header x-amzn-errortype | cut -d: -f1)"
check "Lambda's endpoint: Lambda's refusal of an unsigned request" "403 MissingAuthenticationTokenException" \
  "$(at "lambda.$domain" /2015-03-31/functions/) $(header x-amzn-errortype)"
check "FF's website: its bare name sends its callers to www, with their path" "301 https://www.$parent_domain/pricing" \
  "$(at "$parent_domain" /pricing) $(header location)"
# Customers' own domains: every hostname that no route names (ff.caddy's catch-all). One that is nobody's: FF says no
# to the proxy's question, asked here of the edge as the proxy asks it, from this host, whose connections reach the
# edge with the node's address as the proxy's do; and through the proxy, no certificate, so no handshake. One that is
# proved is the status page's probe's, checked below, once that step has it.
nobody="nobody-$(hex 4).example.net"
check "the proxy's question before a certificate on demand, asked of the edge: no for a hostname that is nobody's" 404 \
  "$(curl -s --max-time 20 -o /dev/null -w '%{http_code}' "$tls_ask?domain=$nobody" || true)"
check "a hostname that is nobody's gets no certificate from the proxy: its handshake fails" 000 \
  "$(curl -s --max-time 20 --cacert "$work/roots.pem" --resolve "$nobody:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$nobody/" || true)"
echo "server.sh: $passed checks passed; FF $version is up at https://console.$domain"

step "ff, built here as one static binary, which the smoke test deploys a template with"
# After FF's install, which needs none of it. In Rust's image (hack/build-cli.sh --container), on half the server's
# processors, as other projects share them; Cargo's downloads and build kept in cli/target, which install.sh's copy
# leaves alone, so that an update builds what changed.
FF_BUILD_COMMIT="$version" CARGO_BUILD_JOBS="$(($(nproc) / 2))" "$src/hack/build-cli.sh" --container >"$work/ff-build.log" 2>&1 ||
  { tail -n 20 "$work/ff-build.log" >&2; fail "ff's build failed"; }
echo "  $("$src/cli/target/dist/ff-linux-x86_64" version | head -1)"

step "the status page: each piece of FF, as a customer meets it, every minute, at https://status.$domain (status/)"
"$src/deploy/dev-server/status/setup.sh" || fail "the status page's probe wasn't set up"
timer ff-status-probe "$src/deploy/dev-server/status" "every minute"
# Its web server, beside the cluster on the proxy's network, once the page's folder is there: built without BuildKit's
# provenance, as customers' servers are, so that an update starts it again only when it changed.
docker build -q --provenance=false -t ff-status-web:dev-server "$src/deploy/dev-server/status/web" >/dev/null
"${compose[@]}" up -d --no-build --wait status-web >"$work/compose.log" 2>&1 ||
  { tail -20 "$work/compose.log" >&2; fail "the status page's web server didn't start"; }
# The probe once, so that the page is there now, not in a minute; then the page through the proxy.
systemctl start ff-status-probe.service || fail "the status page's probe failed: journalctl -u ff-status-probe says why"
check "the status page, through the proxy: made, never cached" "200 true no-cache" \
  "$(at "status.$domain" /) $(grep -q '<title>FF status</title>' "$work/body" && echo true || echo false) $(header cache-control)"
# A customer's own domain, proved: the probe's site's (status/setup.sh), which no route names. FF says yes to the
# proxy's question, and through the proxy the site answers there, with the certificate the proxy got from Let's
# Encrypt at the domain's first request: checked against the system's roots alone.
own_domain="own-domain.$domain"
check "a site's own domain, proved, which no route names: yes to the proxy's question, and through the proxy the site, its certificate Let's Encrypt's" \
  "200 200 true" "$(curl -s --max-time 20 -o /dev/null -w '%{http_code}' "$tls_ask?domain=$own_domain" || true) $(
    curl -s --max-time 20 --cacert /etc/ssl/certs/ca-certificates.crt --resolve "$own_domain:443:127.0.0.1" -o "$work/body" -w '%{http_code}' "https://$own_domain/" || true) $(
    grep -F "FF's status probe" "$work/body" >/dev/null && echo true || echo false)"

step "the updater: master's newest commit that passed, installed at night (updater/update.sh, $home/updater)"
# Its settings: the admin allow list, which it gives this script; the server's mail and FF's inbox, for a failure.
# Then the version installed, last, as everything above passed.
updater="$home/updater"
install -d -m 0700 "$updater"
write_if_changed "$updater/settings" "admin_allow=$admin_allow
mail=smtp://$host_address:1025
operator=$operator_inbox" 0600 || true
# A failure stops its timer until someone looks; this script, run by hand once someone has, starts it again.
timer ff-updater "$src/deploy/dev-server/updater" "every 10 minutes"
[ -s "$updater/deploy-key" ] || echo "  no deploy key, which install.sh carries: git reaches GitHub over HTTPS, as a public repository allows"
[ -s "$updater/github-token" ] || echo "  no GitHub token, which install.sh carries: the workflow's runs asked as anyone, as a public repository allows"
printf '%s\n' "$version" >"$updater/installed"
