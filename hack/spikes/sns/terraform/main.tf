# Terraform's AWS provider against the spike's endpoint (run.sh's tofu and terraform clients): topics, their
# subscriptions and policies, and the FIFO queues beside them, made, planned again with nothing to change, changed, and
# destroyed. The provider is told the two endpoints and nothing else of AWS.
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "6.69.1" }
  }
}

variable "endpoint" { type = string }
variable "name" { type = string }
variable "stage" {
  type    = string
  default = "first"
}

provider "aws" {
  region                      = "tn-tunis-1"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
  endpoints {
    sns = var.endpoint
    sqs = var.endpoint
  }
}

resource "aws_sns_topic" "orders" {
  name              = "${var.name}-orders"
  display_name      = var.stage
  signature_version = 2
  tags              = { stage = var.stage }
}

resource "aws_sns_topic" "moves" {
  name                        = "${var.name}-moves.fifo"
  fifo_topic                  = true
  content_based_deduplication = true
  fifo_throughput_scope       = "MessageGroup"
}

resource "aws_sns_topic_policy" "orders" {
  arn = aws_sns_topic.orders.arn
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Sid = "bucket", Effect = "Allow", Principal = { Service = "s3.amazonaws.com" }, Action = "SNS:Publish", Resource = aws_sns_topic.orders.arn }]
  })
}

resource "aws_sqs_queue" "failed" {
  name       = "${var.name}-failed.fifo"
  fifo_queue = true
}

resource "aws_sqs_queue" "moves" {
  name                        = "${var.name}-moves.fifo"
  fifo_queue                  = true
  content_based_deduplication = true
  deduplication_scope         = "messageGroup"
  fifo_throughput_limit       = "perMessageGroupId"
  redrive_policy              = jsonencode({ deadLetterTargetArn = aws_sqs_queue.failed.arn, maxReceiveCount = 3 })
}

resource "aws_sqs_queue_redrive_allow_policy" "failed" {
  queue_url            = aws_sqs_queue.failed.id
  redrive_allow_policy = jsonencode({ redrivePermission = "byQueue", sourceQueueArns = [aws_sqs_queue.moves.arn] })
}

resource "aws_sqs_queue" "mail" {
  name = "${var.name}-mail"
}

resource "aws_sqs_queue_policy" "mail" {
  queue_url = aws_sqs_queue.mail.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Sid = "topic", Effect = "Allow", Principal = { Service = "sns.amazonaws.com" }, Action = "sqs:SendMessage", Resource = aws_sqs_queue.mail.arn, Condition = { ArnEquals = { "aws:SourceArn" = aws_sns_topic.orders.arn } } }]
  })
}

resource "aws_sns_topic_subscription" "mail" {
  topic_arn           = aws_sns_topic.orders.arn
  protocol            = "sqs"
  endpoint            = aws_sqs_queue.mail.arn
  filter_policy       = jsonencode({ kind = ["order", var.stage] })
  filter_policy_scope = "MessageAttributes"
}

resource "aws_sns_topic_subscription" "handler" {
  topic_arn      = aws_sns_topic.orders.arn
  protocol       = "lambda"
  endpoint       = "arn:aws:lambda:tn-tunis-1:123456789012:function:handler"
  redrive_policy = jsonencode({ deadLetterTargetArn = aws_sqs_queue.mail.arn })
}

resource "aws_sns_topic_subscription" "moves" {
  topic_arn            = aws_sns_topic.moves.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.moves.arn
  raw_message_delivery = true
}
