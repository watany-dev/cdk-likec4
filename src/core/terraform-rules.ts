import type { Edge, EdgeKind } from "./ir.js";
import { matches } from "./registry.js";

/** CloudFormation type that gives a drawn Terraform type its kind and icon. */
const DRAWN: Readonly<Record<string, string>> = {
  aws_acm_certificate: "AWS::CertificateManager::Certificate",
  aws_alb: "AWS::ElasticLoadBalancingV2::LoadBalancer",
  aws_api_gateway_rest_api: "AWS::ApiGateway::RestApi",
  aws_apigatewayv2_api: "AWS::ApiGatewayV2::Api",
  aws_appsync_graphql_api: "AWS::AppSync::GraphQLApi",
  aws_autoscaling_group: "AWS::AutoScaling::AutoScalingGroup",
  aws_cloudfront_distribution: "AWS::CloudFront::Distribution",
  aws_cloudtrail: "AWS::CloudTrail::Trail",
  aws_cloudwatch_dashboard: "AWS::CloudWatch::Dashboard",
  aws_cloudwatch_event_bus: "AWS::Events::EventBus",
  aws_cloudwatch_event_rule: "AWS::Events::Rule",
  aws_cloudwatch_metric_alarm: "AWS::CloudWatch::Alarm",
  aws_codebuild_project: "AWS::CodeBuild::Project",
  aws_codepipeline: "AWS::CodePipeline::Pipeline",
  aws_cognito_user_pool: "AWS::Cognito::UserPool",
  aws_db_instance: "AWS::RDS::DBInstance",
  aws_dynamodb_table: "AWS::DynamoDB::Table",
  aws_ecr_repository: "AWS::ECR::Repository",
  aws_ecs_cluster: "AWS::ECS::Cluster",
  aws_ecs_service: "AWS::ECS::Service",
  aws_ecs_task_definition: "AWS::ECS::TaskDefinition",
  aws_efs_file_system: "AWS::EFS::FileSystem",
  aws_eks_cluster: "AWS::EKS::Cluster",
  aws_elasticache_cluster: "AWS::ElastiCache::CacheCluster",
  aws_elasticache_replication_group: "AWS::ElastiCache::ReplicationGroup",
  aws_instance: "AWS::EC2::Instance",
  aws_kinesis_firehose_delivery_stream: "AWS::KinesisFirehose::DeliveryStream",
  aws_kinesis_stream: "AWS::Kinesis::Stream",
  aws_kms_key: "AWS::KMS::Key",
  aws_lambda_function: "AWS::Lambda::Function",
  aws_launch_template: "AWS::EC2::LaunchTemplate",
  aws_lb: "AWS::ElasticLoadBalancingV2::LoadBalancer",
  aws_lb_target_group: "AWS::ElasticLoadBalancingV2::TargetGroup",
  aws_rds_cluster: "AWS::RDS::DBCluster",
  aws_route53_zone: "AWS::Route53::HostedZone",
  aws_s3_bucket: "AWS::S3::Bucket",
  aws_secretsmanager_secret: "AWS::SecretsManager::Secret",
  aws_security_group: "AWS::EC2::SecurityGroup",
  aws_sfn_state_machine: "AWS::StepFunctions::StateMachine",
  aws_sns_topic: "AWS::SNS::Topic",
  aws_sqs_queue: "AWS::SQS::Queue",
  aws_ssm_parameter: "AWS::SSM::Parameter",
  aws_vpc: "AWS::EC2::VPC",
  aws_wafv2_web_acl: "AWS::WAFv2::WebACL",
};

/** Settings of another resource: the attribute that names their owner. The first match wins. */
const ATTACHED: readonly (readonly [pattern: string, owner: string])[] = [
  ["aws_api_gateway_*", "rest_api_id"],
  ["aws_apigatewayv2_*", "api_id"],
  ["aws_appautoscaling_*", "resource_id"],
  ["aws_cloudwatch_event_target", "rule"],
  ["aws_db_subnet_group", "subnet_ids"],
  ["aws_ecr_lifecycle_policy", "repository"],
  ["aws_ecr_repository_policy", "repository"],
  ["aws_ecs_cluster_capacity_providers", "cluster_name"],
  ["aws_efs_mount_target", "file_system_id"],
  ["aws_elasticache_subnet_group", "subnet_ids"],
  ["aws_internet_gateway", "vpc_id"],
  ["aws_kms_alias", "target_key_id"],
  ["aws_lambda_alias", "function_name"],
  ["aws_lambda_event_source_mapping", "function_name"],
  ["aws_lambda_function_url", "function_name"],
  ["aws_lambda_permission", "function_name"],
  ["aws_lb_listener", "load_balancer_arn"],
  ["aws_lb_listener_rule", "listener_arn"],
  ["aws_lb_target_group_attachment", "target_group_arn"],
  ["aws_nat_gateway", "subnet_id"],
  ["aws_rds_cluster_instance", "cluster_identifier"],
  ["aws_route", "route_table_id"],
  ["aws_route53_record", "zone_id"],
  ["aws_route_table", "vpc_id"],
  ["aws_route_table_association", "route_table_id"],
  ["aws_s3_bucket_*", "bucket"],
  ["aws_secretsmanager_secret_*", "secret_id"],
  ["aws_security_group_rule", "security_group_id"],
  ["aws_sns_topic_policy", "arn"],
  ["aws_sns_topic_subscription", "topic_arn"],
  ["aws_sqs_queue_policy", "queue_url"],
  ["aws_sqs_queue_redrive_policy", "queue_url"],
  ["aws_subnet", "vpc_id"],
  ["aws_vpc_security_group_*", "security_group_id"],
];

/** Never drawn: IAM becomes relations, and the rest names nothing a reader looks for. */
const HIDDEN = [
  "aws_iam_*",
  "aws_cloudwatch_log_group",
  "aws_cloudfront_origin_access_*",
  "aws_eip",
];

export type Role =
  | { readonly draw: string | undefined }
  | { readonly attachTo: string }
  | { readonly hide: true };

/** How a Terraform type appears. A type in no table is drawn, without an icon. */
export function roleOf(type: string): Role {
  const cfnType = DRAWN[type];
  if (cfnType !== undefined) return { draw: cfnType };
  if (HIDDEN.some((pattern) => matches(pattern, type))) return { hide: true };
  const owner = ATTACHED.find(([pattern]) => matches(pattern, type))?.[1];
  return owner === undefined ? { draw: undefined } : { attachTo: owner };
}

export interface RelationRule {
  readonly type: string;
  /** Dotted attribute paths, or none for the resource itself. */
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly kind: EdgeKind;
  readonly via: Edge["via"];
  readonly confidence?: "medium";
}

const event = (type: string, from: readonly string[], to: readonly string[]): RelationRule => ({
  type,
  from,
  to,
  kind: "trigger",
  via: "event-source",
});
const route = (type: string, from: readonly string[], to: readonly string[]): RelationRule => ({
  type,
  from,
  to,
  kind: "route",
  via: "integration",
});
const ref = (type: string, kind: EdgeKind, ...to: readonly string[]): RelationRule => ({
  type,
  from: [],
  to,
  kind,
  via: "ref",
});

export const RELATION_RULES: readonly RelationRule[] = [
  event("aws_lambda_event_source_mapping", ["event_source_arn"], ["function_name"]),
  event("aws_sns_topic_subscription", ["topic_arn"], ["endpoint"]),
  event("aws_cloudwatch_event_target", ["rule"], ["arn"]),
  event(
    "aws_s3_bucket_notification",
    ["bucket"],
    ["lambda_function.lambda_function_arn", "queue.queue_arn", "topic.topic_arn"],
  ),
  route("aws_apigatewayv2_integration", ["api_id"], ["integration_uri"]),
  route("aws_api_gateway_integration", ["rest_api_id"], ["uri"]),
  route("aws_cloudfront_distribution", [], ["origin.domain_name"]),
  ...["aws_lb_listener", "aws_lb_listener_rule"].map((type) => {
    const [from, action] =
      type === "aws_lb_listener"
        ? ["load_balancer_arn", "default_action"]
        : ["listener_arn", "action"];
    return route(
      type,
      [from],
      [`${action}.target_group_arn`, `${action}.forward.target_group.arn`],
    );
  }),
  route("aws_lb_target_group_attachment", ["target_group_arn"], ["target_id"]),
  route("aws_ecs_service", ["load_balancer.target_group_arn"], []),
  route("aws_autoscaling_group", ["target_group_arns"], []),
  ref(
    "aws_cloudwatch_metric_alarm",
    "trigger",
    "alarm_actions",
    "ok_actions",
    "insufficient_data_actions",
  ),
  ref("aws_cloudwatch_metric_alarm", "monitor", "dimensions", "metric_query.metric.dimensions"),
  ref("aws_ecs_service", "uses", "cluster", "task_definition"),
  { ...ref("aws_ecs_task_definition", "uses", "container_definitions"), confidence: "medium" },
  ref("aws_autoscaling_group", "uses", "launch_template.id"),
  ref("aws_sfn_state_machine", "invoke", "definition"),
  ref("aws_sqs_queue", "uses", "redrive_policy"),
  {
    ...ref("aws_lambda_function", "uses", "environment.variables"),
    via: "env",
    confidence: "medium",
  },
  {
    type: "aws_vpc_security_group_ingress_rule",
    from: ["referenced_security_group_id"],
    to: ["security_group_id"],
    kind: "connect",
    via: "security-group",
  },
  {
    type: "aws_vpc_security_group_egress_rule",
    from: ["security_group_id"],
    to: ["referenced_security_group_id"],
    kind: "connect",
    via: "security-group",
  },
];

/** Attributes that put a resource in a VPC, itself or through its subnets. */
export const PLACEMENTS = [
  "db_subnet_group_name",
  "network_configuration.subnets",
  "subnet_id",
  "subnet_ids",
  "subnets",
  "vpc_config.subnet_ids",
  "vpc_id",
  "vpc_zone_identifier",
];
