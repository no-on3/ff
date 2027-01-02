# SNS protocol spike

What AWS's clients send to an SNS endpoint and what they make of its answers, the ground of [ADR 0021](../../../docs/adr/0021-fifo-queues-and-topics.md)'s part on topics:

```bash
hack/spikes/sns/run.sh                     # every client; Terraform's waits make the time
hack/spikes/sns/run.sh cli sdk boto3 kombu # half a minute, or a minute and a half with AWS_CLI_VERSION
```

It needs Node.js 22 or later, Python 3, `jq`, `openssl`, the AWS CLI, and for Terraform's provider `hack/install-tools.sh`'s `tofu` and `terraform`. Its work is in `hack/.spikes/sns/`, which git ignores.

- **`sns-endpoint.mjs`:** a minimal SNS endpoint, Node.js's standard library only: SNS's Query protocol (a form in, XML out), Signature Version 4, topics and subscriptions in memory, messages signed as SNS signs them, its certificate served over HTTPS; and as much of SQS as a subscribed queue needs. Its answers and errors are AWS's, as [LocalStack](https://github.com/localstack/localstack)'s tests recorded them from AWS (Apache License 2.0).
- **The clients,** each with its defaults and only the endpoint, the region and a key: the AWS CLI; AWS's SDK for JavaScript v3, with the two validators of a message's signature, `sns-validator` and `@aws-sdk/lib-sns` (`sdk-check.mjs`); boto3 (`boto3_check.py`); Celery's kombu, fanning out to queues (`kombu_check.py`); Terraform's AWS provider with OpenTofu and with Terraform's CLI (`terraform/main.tf`).
- **`recordings/`:** every request each client sent, whole, as signed with a key made up for the spike, for a test to replay without the clients, and how each of its steps ended. Terraform's CLI has none: OpenTofu's holds the same calls, 230 of them, as both run one provider.
- **`analyze.py`:** the calls each client made, the attributes it set, and what it was refused.

It fails when a client's step isn't as it should be. Each night, `hack/ci.sh tools` runs it with each client's latest release (`hack/lib/latest-tools.sh`), and [`compare.py`](../lambda/compare.py), the Lambda spike's, sets what they sent and how their steps ended against `recordings/`. Celery itself, its workers included, runs against FF's own endpoints in `hack/e2e.sh` (`hack/lib/sqs-clients/celery_fanout.py`).
