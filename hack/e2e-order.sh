#!/usr/bin/env bash
# A test that tries to break a FIFO queue's order, and a test of that test: in a job of its own each night, and before
# a release.
#   PostgreSQL + S3 (compose project "ff-order", ports 25438 / 29009) + the k3d dev cluster + two backends (built, in
#   development mode, on free ports), which share the database as FF's replicas would.
# Several senders, several careless consumers and a function share one FIFO queue (hack/lib/queue-order/traffic.mjs and
# reader.mjs), while a backend is killed and started again, one after the other, and PostgreSQL's connections are cut.
# Everyone writes what they got and when, and judge.mjs says what broke: a group's messages given out of order or one
# passed over, a group held by two at once, a message that came back after its delete, a repeat kept or delivered as
# another message, one lost, dead letters out of order. Nothing may break. The same with a FIFO topic that two FIFO
# queues are subscribed to, each with consumers of its own: both must give every message, in the topic's order. Then the
# first traffic again on backends that leave the groups' locks out, a setting that exists for this alone
# (FF_TEST_UNLOCK_QUEUE_GROUPS): that run must break, or the others prove nothing.
# Removes its compose project, its namespaces and the backends on exit; keeps the cluster. Its sections run alone too
# (hack/lib/sections.sh): --list names them, --only and --from choose; --keep and --reuse as hack/lib/e2e-stack.sh says.
#   FF_ORDER_SECONDS=60   how long messages are sent to the queue, then as long to the topic
#   hack/e2e-order.sh [--teardown | --keep] [--reuse] [--list | --only <section>[,<section>…] | --from <section>]
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/k8s/env.sh"
E2E_PROJECT=ff-order
E2E_NAME=order
export FF_PG_PORT="${FF_ORDER_PG_PORT:-25438}"
export FF_S3_PORT="${FF_ORDER_S3_PORT:-29009}"
source "$FF_REPO_ROOT/hack/lib/e2e-stack.sh"
source "$FF_REPO_ROOT/hack/lib/sections.sh"
sections_options "$@"
e2e_options "${sections_rest[@]}"

account="$(random_account)"
e2e_namespaces+=("$(tenant_namespace "$account")")
# Each backend's port, and its SQS and SNS endpoints': the same ones each time it starts again.
api_ports=("$(free_port)" "$(free_port)")
sqs_ports=("$(free_port)" "$(free_port)")
sns_ports=("$(free_port)" "$(free_port)")
backend_pids=(0 0)
# The queue's own visibility timeout, over its function's timeout, as FF asks of a queue a function reads.
queue_seconds=4
function_seconds=3

# What more than one section uses: FF's database and API, a backend started, traffic run and judged.

# sql <statement>: run on FF's database, its answer printed.
sql() { "${compose[@]}" exec -T postgres psql -U postgres -d serverless_platform -qAtc "$1"; }

# api <method> <path> [body]: FF's API, of the backend that is up; the body printed, the status in $work/status.
api() {
  local at=0
  kill -0 "${backend_pids[0]}" 2>/dev/null || at=1
  http_at "http://127.0.0.1:${api_ports[$at]}" "$@"
}

# start_backend <0 or 1> [VAR=value…]: the backend of that number, on its ports, its log after the one before.
start_backend() {
  local at=$1
  shift
  e2e_start_backend "$work/backend-$at-$(date -u +%H%M%S).log" "http://127.0.0.1:${api_ports[$at]}" "${be_env[@]}" \
    PORT="${api_ports[$at]}" FF_SQS_PORT="${sqs_ports[$at]}" FF_SNS_PORT="${sns_ports[$at]}" "$@"
  backend_pids[$at]="${e2e_pids[${#e2e_pids[@]}-1]}"
}

# stop_backend <0 or 1>: killed, as a pod whose node is gone: it finishes nothing.
stop_backend() {
  kill -9 "${backend_pids[$1]}"
  e2e_gone "${backend_pids[$1]}"
}

# queues <name>: a FIFO queue, and its dead-letter queue, where a message goes after three receives.
queues() {
  api POST /queues "{\"name\": \"$1-dead.fifo\"}" >/dev/null
  api POST /queues "$(jq -cn --arg name "$1.fifo" --arg dead "arn:aws:sqs:tn-tunis-1:$account:$1-dead.fifo" --argjson seconds "$queue_seconds" \
    '{name: $name, visibilityTimeout: $seconds, redrivePolicy: {deadLetterTargetArn: $dead, maxReceiveCount: 3}}')" >/dev/null
  [ "$(status)" = 201 ] || fail "no queue $1.fifo: $(cat "$work/body")"
}

# traffic <name> <seconds> [VAR=value…]: sends to the queue and receives from it, or what the variables say, as
# traffic.mjs reads them; what everyone saw in $work/<name>.json.
traffic() {
  env ENDPOINTS="http://localhost:${sqs_ports[0]},http://localhost:${sqs_ports[1]}" ACCOUNT="$account" QUEUES="$1" \
    KEY="$(jq -r .id "$work/key.json")" SECRET="$(jq -r .secretAccessKey "$work/key.json")" SENDING_SECONDS="$2" "${@:3}" \
    node "$FF_REPO_ROOT/hack/lib/queue-order/traffic.mjs" "$work/$1.json" >"$work/$1.log" 2>&1
}

# under_failures <name> <the traffic's pid>: until that traffic ends, PostgreSQL's connections cut and the backends
# killed in turn, how many in $cuts and $kills; then whether it ended as it should.
under_failures() {
  local traffic_pid=$2 cutting_pid at=0 died=0
  kills=0
  # A third of PostgreSQL's connections cut, every second or so, while messages come and go: but the newest, as a backend
  # that loses one while it starts ends, for its supervisor to start it again, and these have none.
  : >"$work/cuts"
  while kill -0 "$traffic_pid" 2>/dev/null; do
    sql "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = 'serverless_platform' AND pid <> pg_backend_pid() AND backend_start < now() - interval '5 seconds' AND random() < 0.3" >>"$work/cuts" 2>/dev/null || true
    sleep 1
  done &
  cutting_pid=$!
  # A backend killed, then the other once it is back: one is always there, as a rollout keeps one.
  while kill -0 "$traffic_pid" 2>/dev/null; do
    sleep 2
    for pid in "${backend_pids[@]}"; do kill -0 "$pid" 2>/dev/null || died=$((died + 1)); done
    [ "$died" = 0 ] || break
    stop_backend "$at"
    kills=$((kills + 1))
    start_backend "$at"
    at=$((1 - at))
  done
  check "no backend stops by itself, whatever is cut" 0 "$died"
  check "every message is answered for, and nothing is left to receive once the last is sent" 0 \
    "$(wait "$traffic_pid" && echo 0 || { echo "$?"; tail -1 "$work/$1.log"; })"
  wait "$cutting_pid" || true
  cuts="$(awk '{ sum += $1 } END { print sum + 0 }' "$work/cuts")"
}

# nothing_broke <name> <what the run must have had in it>… -- [<the function's output> <its queue's seconds>]: what
# everyone saw judged, and the run worth something: each of what is named, as report.mjs counts it, at least once.
nothing_broke() {
  local name=$1 wanted=() report
  shift
  while [ "$1" != -- ]; do wanted+=("$1") && shift; done
  shift
  report="$(node "$FF_REPO_ROOT/hack/lib/queue-order/report.mjs" "$work/$name.json" "$@")"
  echo "  $(jq -c 'del(.broken, .first)' <<<"$report"), backends killed $kills, connections cut $cuts"
  check "nothing broke: each group in order, held by one at a time, no message lost, none twice" '{} {}' "$(jq -c .broken <<<"$report") $(jq -c .first <<<"$report")"
  check "  ... with each of these in the run: $(printf '%s, ' "${wanted[@]//_/ }")backends killed, connections cut" "" \
    "$(jq -r --args '. as $all | $ARGS.positional[] | select($all[.] == 0)' "${wanted[@]}" <<<"$report" | paste -sd' ')$(
      [ "$kills" -ge 2 ] || echo " kills"
      [ "$cuts" -gt 0 ] || echo " cuts")"
}

section_stack() {
section "the stack: its database and object storage, the cluster"
e2e_dependencies
e2e_cluster
}
section_def stack section_stack budget=90

section_backends() {
section "two backends on one database"
e2e_build
be_env=("${e2e_base_env[@]}" FF_AUTH_MODE=dev FF_DEV_ACCOUNT_ID="$account" FF_SQS_BASE="http://localhost:${sqs_ports[0]}"
  FF_SNS_BASE="http://localhost:${sns_ports[0]}")
e2e_migrate "${be_env[@]}"
# FIFO queues and topics, of which the default plan has none, and as many requests and calls as the traffic makes.
sql "UPDATE plans SET limits = limits || '{\"fifoQueues\": 10, \"topics\": 5, \"queueRequestsPerSecond\": 10000, \"topicRequestsPerSecond\": 10000}' WHERE id = '$default_plan'"
start_backend 0
start_backend 1
api POST /storage-keys '{}' >"$work/key.json"
check "both answer, and the account has a key for its queues" "201 200" \
  "$(status) $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${api_ports[1]}/functions")"
}
section_def backends section_backends stack budget=90

section_order() {
section "the order kept: senders, careless consumers and a function on one FIFO queue, backends killed, connections cut"
local reader traffic_pid
queues order
reader="$(api POST /functions "$(jq -n --rawfile code "$FF_REPO_ROOT/hack/lib/queue-order/reader.mjs" --argjson seconds "$function_seconds" \
  '{name: "order-reader", runtime: "nodejs", code: $code, memory: 128, timeout: $seconds}')" | jq -r .id)"
[ "$(status)" = 201 ] || fail "no function: $(cat "$work/body")"
# Two pods from the first message to the last: no cold start outlasts the visibility timeout, and no pod goes with its output.
api PUT "/functions/$reader/scaling-config" '{"minInstances": 2, "maxInstances": 2}' >/dev/null
kubectl -n "${e2e_namespaces[0]}" wait "deployment/fn-$reader" --for=jsonpath='{.status.readyReplicas}'=2 --timeout=120s >/dev/null ||
  fail "the function's two pods did not start"
api POST "/functions/$reader/event-sources" "$(jq -cn --arg arn "arn:aws:sqs:tn-tunis-1:$account:order.fifo" \
  '{eventSourceArn: $arn, functionResponseTypes: ["ReportBatchItemFailures"], scalingConfig: {maximumConcurrency: 2}}')" >/dev/null
[ "$(status)" = 201 ] || fail "no mapping: $(cat "$work/body")"

traffic order "${FF_ORDER_SECONDS:-60}" &
traffic_pid=$!
under_failures order "$traffic_pid"
kubectl -n "${e2e_namespaces[0]}" logs -l "ff.dev/function-id=$reader" -c function --tail=-1 --max-log-requests=10 >"$work/reader.log"
nothing_broke order repeats stopped cut asked_again dead_letters function_batches -- "$work/reader.log" "$queue_seconds"
api DELETE "/functions/$reader" >/dev/null
}
section_def order section_order backends budget=180

section_topic() {
section "the order kept through a FIFO topic: two FIFO queues subscribed, each with careless consumers, backends killed, connections cut"
local queue traffic_pid
api POST /topics '{"name": "told.fifo"}' >/dev/null
[ "$(status)" = 201 ] || fail "no topic: $(cat "$work/body")"
for queue in books audit; do
  queues "$queue"
  api POST /topics/told.fifo/subscriptions "$(jq -cn --arg arn "arn:aws:sqs:tn-tunis-1:$account:$queue.fifo" '{protocol: "sqs", endpoint: $arn, rawMessageDelivery: true}')" >/dev/null
  [ "$(status)" = 201 ] || fail "$queue.fifo is not subscribed: $(cat "$work/body")"
done
# As many consumers in all as the one queue has.
traffic told "${FF_ORDER_SECONDS:-60}" TOPIC=told QUEUES=books,audit CONSUMERS=3 \
  SNS_ENDPOINTS="http://localhost:${sns_ports[0]},http://localhost:${sns_ports[1]}" &
traffic_pid=$!
under_failures told "$traffic_pid"
nothing_broke told repeats stopped cut asked_again dead_letters --
}
section_def topic section_topic backends budget=180

section_unlocked() {
section "the test of the test: the same traffic with the groups' locks left out must break the order"
local report
stop_backend 0
stop_backend 1
start_backend 0 FF_TEST_UNLOCK_QUEUE_GROUPS=true
start_backend 1 FF_TEST_UNLOCK_QUEUE_GROUPS=true
queues unlocked
# Nothing else goes wrong here: what breaks, the missing locks break.
traffic unlocked 20 || true
report="$(node "$FF_REPO_ROOT/hack/lib/queue-order/report.mjs" "$work/unlocked.json")"
echo "  $(jq -c . <<<"$report")"
check "without the locks, two consumers hold one group at once, and the judge says so" true "$(jq '(.broken["held by two"] // 0) > 0' <<<"$report")"
}
section_def unlocked section_unlocked backends budget=90

sections_run
checks_done e2e-order
