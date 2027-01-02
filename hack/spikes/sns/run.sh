#!/usr/bin/env bash
# What AWS's clients send to an SNS endpoint, and what they make of its answers: sns-endpoint.mjs on a free port, fresh
# for each client, recording every request; then the AWS CLI, AWS's SDK for JavaScript v3 with the two validators of a
# message's signature, boto3, Celery's kombu fanning out to queues, and Terraform's AWS provider with OpenTofu and with
# Terraform's CLI, each with its defaults and only the endpoint, the region and a key. Each client's steps and its
# requests land in hack/.spikes/sns/, and in recordings/ too: the requests for a test to replay without the clients, both
# for the nightly to compare the newest clients with (hack/ci.sh tools, with hack/spikes/lambda/compare.py). analyze.py
# says what each called. It fails when a step isn't as it should be.
#   AWS_CLI_VERSION=2.37.9                                                   # the AWS CLI's image of that version, not this machine's
#   hack/spikes/sns/run.sh [cli] [sdk] [boto3] [kombu] [tofu] [terraform]    # all without an argument; Terraform's waits make the time
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
source "$repo/hack/lib/spikes.sh"
spike_work sns
recordings="${SPIKE_RECORDINGS:-$here/recordings}"
"$repo/hack/check-resources.sh"
mkdir -p "$recordings"

tools_bin="${FF_TOOLS_BIN:-$repo/hack/bin}"
SDK_VERSION="${SDK_VERSION:-3.1156.0}"
LIB_SNS_VERSION="${LIB_SNS_VERSION:-3.1176.0}"
VALIDATOR_VERSION="${VALIDATOR_VERSION:-0.3.6}"
BOTO3_VERSION="${BOTO3_VERSION:-1.43.118}"
KOMBU_VERSION="${KOMBU_VERSION:-5.7.0}"
[ "$(jq -r .version "$work/js/node_modules/@aws-sdk/client-sns/package.json" 2>/dev/null)" = "$SDK_VERSION" ] ||
  npm install --prefix "$work/js" --no-audit --no-fund --silent "@aws-sdk/client-sns@$SDK_VERSION" "@aws-sdk/client-sqs@$SDK_VERSION" "@aws-sdk/lib-sns@$LIB_SNS_VERSION" "sns-validator@$VALIDATOR_VERSION" >/dev/null
[ -x "$work/venv/bin/python" ] || python3 -m venv "$work/venv"
[ "$("$work/venv/bin/python" -c 'import boto3, kombu; print(boto3.__version__, kombu.__version__)' 2>/dev/null)" = "$BOTO3_VERSION $KOMBU_VERSION" ] ||
  "$work/venv/bin/pip" install --quiet --disable-pip-version-check "boto3==$BOTO3_VERSION" "kombu==$KOMBU_VERSION"

# The certificate that signs the messages and holds the endpoint's HTTPS door, made for this run, and a key of the
# spike's own, its secret made up too: the recordings keep each request as signed.
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/key.pem" -out "$work/cert.pem" -days 2 -subj /CN=127.0.0.1 -addext 'subjectAltName=IP:127.0.0.1' 2>/dev/null
export AWS_ACCESS_KEY_ID=AKFFSPIKETOPICS23456 AWS_SECRET_ACCESS_KEY=the-spike-s-own-secret-not-a-real-one
export AWS_REGION=tn-tunis-1 AWS_DEFAULT_REGION=tn-tunis-1 AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_PAGER=

endpoint_start() { # <client>: a fresh endpoint, its requests in $work/<client>.requests.jsonl; sets $endpoint_pid
  local port tls_port
  read -r port tls_port < <(python3 -c 'import socket
one, two = socket.socket(), socket.socket()
one.bind(("127.0.0.1", 0)); two.bind(("127.0.0.1", 0))
print(one.getsockname()[1], two.getsockname()[1])')
  : >"$work/$1.requests.jsonl"
  PORT="$port" TLS_PORT="$tls_port" CERTIFICATE="$work/cert.pem" CERTIFICATE_KEY="$work/key.pem" KEY="$AWS_ACCESS_KEY_ID" SECRET="$AWS_SECRET_ACCESS_KEY" \
    REQUESTS="$work/$1.requests.jsonl" node "$here/sns-endpoint.mjs" 2>"$work/$1.endpoint.log" &
  endpoint_pid=$!
  export ENDPOINT="http://127.0.0.1:$port" AWS_ENDPOINT_URL="http://127.0.0.1:$port"
  for _ in $(seq 50); do curl -s -o /dev/null "$ENDPOINT/" && break; sleep 0.1; done
  : >"$work/$1.requests.jsonl" # the probe above isn't the client's
}

run_step() { # <step> <wanted: ok, or a word of the refusal> <command…>: its JSON line, with what the command said
  local step=$1 want=$2 got=ok shown ok=true started
  shift 2
  started="$(date +%s%3N)"
  shown="$("$@" 2>&1)" || got="${shown:-failed}"
  if [ "$want" = ok ]; then [ "$got" = ok ] || ok=false; else [[ "$got" == *"$want"* ]] || ok=false; fi
  jq -cn --arg step "$step" --arg want "$want" --arg got "${got:0:300}" --arg shown "${shown:0:400}" --argjson ok "$ok" --argjson ms "$(($(date +%s%3N) - started))" \
    '{step: $step, want: $want, got: $got, ok: $ok, ms: $ms, shown: $shown}'
}

# The AWS CLI: this machine's, or its image at the version asked for, on this machine's network.
if [ -n "${AWS_CLI_VERSION:-}" ]; then
  aws() {
    docker run --rm --network host -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_REGION -e AWS_DEFAULT_REGION -e AWS_ENDPOINT_URL -e AWS_PAGER= \
      "amazon/aws-cli:$AWS_CLI_VERSION" "$@"
  }
fi
client_cli() {
  local url arn subscription
  url="$(aws sqs create-queue --queue-name cli-orders --query QueueUrl --output text)"
  arn="$(aws sns create-topic --name cli-orders --attributes DisplayName=Orders --tags Key=team,Value=shop --query TopicArn --output text)"
  run_step "create-topic, its ARN" ok test "$arn" = "arn:aws:sns:tn-tunis-1:123456789012:cli-orders"
  subscription="$(aws sns subscribe --topic-arn "$arn" --protocol sqs --notification-endpoint arn:aws:sqs:tn-tunis-1:123456789012:cli-orders --attributes RawMessageDelivery=true --query SubscriptionArn --output text)"
  run_step "subscribe, its ARN at once" ok test "${subscription%:*}" = "$arn"
  run_step publish ok aws sns publish --topic-arn "$arn" --message 'hello from the CLI' --subject hi --message-attributes '{"kind": {"DataType": "String", "StringValue": "order"}}'
  run_step "the message in the queue" ok test "$(aws sqs receive-message --queue-url "$url" --wait-time-seconds 1 --query 'Messages[0].Body' --output text)" = 'hello from the CLI'
  run_step publish-batch ok aws sns publish-batch --topic-arn "$arn" --publish-batch-request-entries Id=a,Message=1 Id=b,Message=2
  run_step set-subscription-attributes ok aws sns set-subscription-attributes --subscription-arn "$subscription" --attribute-name FilterPolicy --attribute-value '{"kind": ["order"]}'
  run_step get-subscription-attributes ok aws sns get-subscription-attributes --subscription-arn "$subscription"
  run_step set-topic-attributes ok aws sns set-topic-attributes --topic-arn "$arn" --attribute-name DisplayName --attribute-value Other
  run_step get-topic-attributes ok aws sns get-topic-attributes --topic-arn "$arn" --query Attributes.DisplayName --output text
  run_step "get-topic-attributes of none" "Topic does not exist" aws sns get-topic-attributes --topic-arn "$arn-no"
  run_step list-topics ok aws sns list-topics
  run_step list-subscriptions ok aws sns list-subscriptions
  run_step unsubscribe ok aws sns unsubscribe --subscription-arn "$subscription"
  run_step delete-topic ok aws sns delete-topic --topic-arn "$arn"
}
client_sdk() { MODULES="$work/js" NODE_EXTRA_CA_CERTS="$work/cert.pem" node "$here/sdk-check.mjs"; }
client_boto3() { "$work/venv/bin/python" "$here/boto3_check.py"; }
client_kombu() { "$work/venv/bin/python" "$here/kombu_check.py"; }
iac() { # <the command>: made, nothing to change, one value changed, nothing to change, destroyed
  local command="$1" dir="$work/$1"
  mkdir -p "$dir"
  cp "$here/terraform/main.tf" "$dir/main.tf"
  # Another version of the provider than the one main.tf names: AWS_PROVIDER_VERSION, as hack/install-tools.sh takes it.
  if [ -n "${AWS_PROVIDER_VERSION:-}" ]; then sed -i "s/version = \"[0-9.]*\"/version = \"$AWS_PROVIDER_VERSION\"/" "$dir/main.tf"; fi
  export TF_IN_AUTOMATION=1 CHECKPOINT_DISABLE=1 TF_VAR_endpoint="$ENDPOINT" TF_VAR_name="$command"
  # The provider weighs hundreds of MB: from the mirror hack/install-tools.sh fills.
  export TF_CLI_CONFIG_FILE="$repo/hack/.terraform/cli.tfrc"
  rm -f "$dir"/terraform.tfstate*
  run_step init ok "$tools_bin/$command" -chdir="$dir" init -input=false -no-color
  run_step apply ok "$tools_bin/$command" -chdir="$dir" apply -auto-approve -input=false -no-color
  run_step "plan, nothing to change" ok "$tools_bin/$command" -chdir="$dir" plan -detailed-exitcode -input=false -no-color
  run_step "apply, one value changed" ok "$tools_bin/$command" -chdir="$dir" apply -auto-approve -input=false -no-color -var stage=second
  run_step "plan, nothing to change again" ok "$tools_bin/$command" -chdir="$dir" plan -detailed-exitcode -input=false -no-color -var stage=second
  run_step destroy ok "$tools_bin/$command" -chdir="$dir" destroy -auto-approve -input=false -no-color -var stage=second
}
client_tofu() { iac tofu; }
client_terraform() { iac terraform; }

# One client with an endpoint of its own, in a process of its own.
run_client() {
  local client=$1 status=0
  endpoint_start "$client"
  trap 'kill "$endpoint_pid" 2>/dev/null || true' EXIT
  "client_$client" >"$work/$client.steps.jsonl" 2>"$work/$client.errors.log" || status=1
  # Terraform's CLI and OpenTofu run one provider, which sends the same calls: one recording for both.
  [ "$client" = terraform ] || cp "$work/$client.requests.jsonl" "$work/$client.steps.jsonl" "$recordings/"
  return "$status"
}

[ $# -gt 0 ] || set -- cli sdk boto3 kombu tofu terraform
case " $* " in *" tofu "* | *" terraform "*) "$repo/hack/install-tools.sh" tofu terraform aws-provider >/dev/null ;; esac
failed=0
running=()
for client in "$@"; do
  case $client in
    # One at a time, alone: the provider is hundreds of MB, read whole at each command.
    tofu | terraform) ;;
    *) (run_client "$client") & running+=($!) ;;
  esac
done
for pid in "${running[@]}"; do wait "$pid" || failed=1; done
for client in "$@"; do
  case $client in tofu | terraform) (run_client "$client") || failed=1 ;; esac
done
for client in "$@"; do
  echo "== $client"
  jq -r '"  \(if .ok then "ok  " else "FAIL" end) \(.step)\(if .ok then "" else ": \(.shown)" end)"' "$work/$client.steps.jsonl"
  if [ -s "$work/$client.errors.log" ]; then head -5 "$work/$client.errors.log"; fi
  jq -e -s 'length > 0 and all(.[]; .ok)' "$work/$client.steps.jsonl" >/dev/null || failed=1
done
python3 "$here/analyze.py" "$work" "$@" | tee "$work/summary.md"
exit "$failed"
