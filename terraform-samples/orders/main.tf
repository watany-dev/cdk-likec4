# A sample for the Terraform prototype. It is planned without AWS credentials and never applied.
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region                      = "ap-northeast-1"
  access_key                  = "offline"
  secret_key                  = "offline"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

locals {
  prefix = "orders"
}

resource "aws_kms_key" "data" {
  description = "Orders data"
}

resource "aws_dynamodb_table" "orders" {
  name             = "${local.prefix}-orders"
  billing_mode     = "PAY_PER_REQUEST"
  hash_key         = "id"
  stream_enabled   = true
  stream_view_type = "NEW_IMAGE"

  attribute {
    name = "id"
    type = "S"
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.data.arn
  }
}

resource "aws_sqs_queue" "dead_letter" {
  name = "${local.prefix}-dead-letter"
}

resource "aws_sqs_queue" "orders" {
  name = "${local.prefix}-queue"
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead_letter.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sns_topic" "alerts" {
  name = "${local.prefix}-alerts"
}

module "network" {
  source = "./modules/network"
  prefix = local.prefix
}

module "api" {
  source     = "./modules/api"
  prefix     = local.prefix
  table_name = aws_dynamodb_table.orders.name
  table_arn  = aws_dynamodb_table.orders.arn
  queue_url  = aws_sqs_queue.orders.url
  queue_arn  = aws_sqs_queue.orders.arn
}

module "worker" {
  source     = "./modules/worker"
  prefix     = local.prefix
  queue_arn  = aws_sqs_queue.orders.arn
  stream_arn = aws_dynamodb_table.orders.stream_arn
  table_arn  = aws_dynamodb_table.orders.arn
}

module "web" {
  source     = "./modules/web"
  prefix     = local.prefix
  vpc_id     = module.network.vpc_id
  public     = module.network.public_subnet_ids
  private    = module.network.private_subnet_ids
  table_arn  = aws_dynamodb_table.orders.arn
  table_name = aws_dynamodb_table.orders.name
}

resource "aws_cloudwatch_metric_alarm" "dead_letter" {
  alarm_name          = "${local.prefix}-dead-letter"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  comparison_operator = "GreaterThanThreshold"
  statistic           = "Maximum"
  threshold           = 0
  period              = 60
  evaluation_periods  = 1
  dimensions          = { QueueName = aws_sqs_queue.dead_letter.name }
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
