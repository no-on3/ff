# ff export wrote this on 2026-10-31 from FF's account 123456789012.
resource "aws_sns_topic" "orders_placed" {
  name                 = "orders-placed"
  display_name         = "Orders"
  signature_version    = 1
  maximum_message_size = 262144
}

data "aws_iam_policy_document" "orders_placed_from_buckets" {
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.orders_placed.arn]
    principals {
      type        = "Service"
      identifiers = ["s3.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = [aws_s3_bucket.photos.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "orders_placed" {
  arn    = aws_sns_topic.orders_placed.arn
  policy = data.aws_iam_policy_document.orders_placed_from_buckets.json
}

resource "aws_sns_topic_subscription" "orders_placed_to_orders" {
  topic_arn           = aws_sns_topic.orders_placed.arn
  protocol            = "sqs"
  endpoint            = aws_sqs_queue.orders.arn
  filter_policy_scope = "MessageAttributes"
  filter_policy = jsonencode({
    kind = ["new", "changed"]
    total = [
      {
        numeric = [">=", 0.5]
      },
    ]
  })
  raw_message_delivery = true
}

resource "aws_lambda_permission" "send_receipts_sns_orders_placed" {
  statement_id  = "sns-orders-placed"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.send_receipts.function_name
  qualifier     = aws_lambda_alias.send_receipts.name
  principal     = "sns.amazonaws.com"
  source_arn    = aws_sns_topic.orders_placed.arn
}

resource "aws_sns_topic_subscription" "orders_placed_to_send_receipts" {
  topic_arn           = aws_sns_topic.orders_placed.arn
  protocol            = "lambda"
  endpoint            = aws_lambda_alias.send_receipts.arn
  filter_policy_scope = "MessageBody"
  filter_policy = jsonencode({
    order = {
      paid = [true]
    }
  })
}

resource "aws_sns_topic_subscription" "orders_placed_to_partner_tn" {
  topic_arn = aws_sns_topic.orders_placed.arn
  protocol  = "https"
  endpoint  = "https://partner.tn/hooks/orders?shop=7"
  delivery_policy = jsonencode({
    healthyRetryPolicy = {
      numRetries = 5
    }
  })
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.orders_dlq.arn
  })
}
