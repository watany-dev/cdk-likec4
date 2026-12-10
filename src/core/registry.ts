import type { EdgeKind } from "./ir.js";

export type ElementKind =
  | "function"
  | "database"
  | "bucket"
  | "queue"
  | "topic"
  | "api"
  | "service"
  | "workflow"
  | "rule"
  | "loadbalancer"
  | "cdn"
  | "container"
  | "key"
  | "alarm"
  | "resource";

type Rule<T> = readonly [pattern: string, value: T];

/** First matching rule wins; `resource` is the fallback. */
export const KIND_RULES: readonly Rule<ElementKind>[] = [
  ["AWS::Lambda::Function", "function"],
  ["AWS::DynamoDB::Table", "database"],
  ["AWS::RDS::DBCluster", "database"],
  ["AWS::RDS::DBInstance", "database"],
  ["AWS::RDS::DBProxy", "database"],
  ["AWS::RDS::GlobalCluster", "database"],
  ["AWS::S3::Bucket", "bucket"],
  ["AWS::SQS::Queue", "queue"],
  ["AWS::SNS::Topic", "topic"],
  ["AWS::Events::EventBus", "topic"],
  ["AWS::ApiGateway::*", "api"],
  ["AWS::ApiGatewayV2::*", "api"],
  ["AWS::ECS::Service", "service"],
  ["AWS::StepFunctions::StateMachine", "workflow"],
  ["AWS::Events::Rule", "rule"],
  ["AWS::RDS::EventSubscription", "rule"],
  ["AWS::ElasticLoadBalancingV2::LoadBalancer", "loadbalancer"],
  ["AWS::ElasticLoadBalancing::LoadBalancer", "loadbalancer"],
  ["AWS::CloudFront::Distribution", "cdn"],
  ["AWS::ECS::Cluster", "container"],
  ["AWS::ECS::TaskDefinition", "container"],
  ["AWS::ECR::Repository", "container"],
  ["AWS::KMS::Key", "key"],
  ["AWS::CloudWatch::Alarm", "alarm"],
  ["AWS::CloudWatch::CompositeAlarm", "alarm"],
];

/** A LikeC4 theme color. */
type Color =
  | "amber"
  | "blue"
  | "green"
  | "secondary"
  | "indigo"
  | "slate"
  | "red"
  | "gray"
  | "sky"
  | "muted";

/** A LikeC4 element shape. */
type Shape = "rectangle" | "storage" | "bucket" | "queue";

/** Color and shape per kind, so that a diagram tells kinds apart without reading titles. */
export const KIND_STYLES: { readonly [kind in ElementKind]: { color: Color; shape: Shape } } = {
  function: { color: "amber", shape: "rectangle" },
  service: { color: "amber", shape: "rectangle" },
  container: { color: "amber", shape: "rectangle" },
  database: { color: "blue", shape: "storage" },
  bucket: { color: "green", shape: "bucket" },
  queue: { color: "secondary", shape: "queue" },
  topic: { color: "secondary", shape: "rectangle" },
  rule: { color: "secondary", shape: "rectangle" },
  workflow: { color: "secondary", shape: "rectangle" },
  api: { color: "indigo", shape: "rectangle" },
  loadbalancer: { color: "indigo", shape: "rectangle" },
  cdn: { color: "indigo", shape: "rectangle" },
  key: { color: "slate", shape: "rectangle" },
  alarm: { color: "red", shape: "rectangle" },
  resource: { color: "gray", shape: "rectangle" },
};

/**
 * Label, color and line per relationship kind. Data access is solid, events are dashed, and
 * relations that only say "uses" are dotted, so the kinds read apart without a legend.
 */
export const RELATION_STYLES: {
  readonly [kind in EdgeKind]: {
    title: string;
    color: Color;
    line: "solid" | "dashed" | "dotted";
  };
} = {
  read: { title: "reads", color: "green", line: "solid" },
  write: { title: "writes", color: "amber", line: "solid" },
  readwrite: { title: "reads/writes", color: "blue", line: "solid" },
  invoke: { title: "invokes", color: "sky", line: "solid" },
  route: { title: "routes", color: "indigo", line: "solid" },
  trigger: { title: "triggers", color: "secondary", line: "dashed" },
  publish: { title: "publishes", color: "secondary", line: "dashed" },
  uses: { title: "uses", color: "gray", line: "dotted" },
  depends: { title: "depends on", color: "muted", line: "dotted" },
};

/** An icon bundled with LikeC4 (`@likec4/icons/aws`). */
export type AwsIcon = `aws:${string}`;

/** First matching rule wins; a type that matches none gets no icon. */
export const ICON_RULES: readonly Rule<AwsIcon>[] = [
  ["AWS::Lambda::*", "aws:lambda"],
  ["AWS::DynamoDB::*", "aws:dynamo-db"],
  ["AWS::RDS::*", "aws:rds"],
  ["AWS::S3::*", "aws:simple-storage-service"],
  ["AWS::SQS::*", "aws:simple-queue-service"],
  ["AWS::SNS::*", "aws:simple-notification-service"],
  ["AWS::Events::*", "aws:event-bridge"],
  ["AWS::ApiGateway::*", "aws:api-gateway"],
  ["AWS::ApiGatewayV2::*", "aws:api-gateway"],
  ["AWS::AppSync::*", "aws:app-sync"],
  ["AWS::ECS::*", "aws:elastic-container-service"],
  ["AWS::ECR::*", "aws:elastic-container-registry"],
  ["AWS::EKS::*", "aws:elastic-kubernetes-service"],
  ["AWS::StepFunctions::*", "aws:step-functions"],
  ["AWS::CloudFront::*", "aws:cloud-front"],
  ["AWS::ElasticLoadBalancing::*", "aws:elastic-load-balancing"],
  ["AWS::ElasticLoadBalancingV2::*", "aws:elastic-load-balancing"],
  ["AWS::AutoScaling::*", "aws:ec2-auto-scaling"],
  ["AWS::ApplicationAutoScaling::*", "aws:application-auto-scaling"],
  ["AWS::EC2::Instance", "aws:ec2"],
  ["AWS::EC2::LaunchTemplate", "aws:ec2"],
  ["AWS::EC2::VPC", "aws:virtual-private-cloud"],
  ["AWS::EC2::Subnet", "aws:virtual-private-cloud"],
  ["AWS::EC2::NatGateway", "aws:virtual-private-cloud"],
  ["AWS::EC2::InternetGateway", "aws:virtual-private-cloud"],
  ["AWS::EC2::VPCEndpoint", "aws:private-link"],
  ["AWS::EFS::*", "aws:efs"],
  ["AWS::ElastiCache::*", "aws:elasti-cache"],
  ["AWS::OpenSearchService::*", "aws:open-search-service"],
  ["AWS::DocDB::*", "aws:document-db"],
  ["AWS::Neptune::*", "aws:neptune"],
  ["AWS::Redshift::*", "aws:redshift"],
  ["AWS::Kinesis::*", "aws:kinesis-data-streams"],
  ["AWS::KinesisFirehose::*", "aws:kinesis-firehose"],
  ["AWS::MSK::*", "aws:managed-streaming-for-apache-kafka"],
  ["AWS::AmazonMQ::*", "aws:mq"],
  ["AWS::Glue::*", "aws:glue"],
  ["AWS::Athena::*", "aws:athena"],
  ["AWS::SES::*", "aws:simple-email-service"],
  ["AWS::Cognito::*", "aws:cognito"],
  ["AWS::KMS::*", "aws:key-management-service"],
  ["AWS::SecretsManager::*", "aws:secrets-manager"],
  ["AWS::SSM::*", "aws:systems-manager"],
  ["AWS::CertificateManager::*", "aws:certificate-manager"],
  ["AWS::WAFv2::*", "aws:waf"],
  ["AWS::Route53::*", "aws:route-53"],
  ["AWS::CloudWatch::*", "aws:cloud-watch"],
  ["AWS::Logs::*", "aws:cloud-watch"],
  ["AWS::Synthetics::*", "aws:cloud-watch"],
  ["AWS::CloudTrail::*", "aws:cloud-trail"],
  ["AWS::Chatbot::*", "aws:chatbot"],
  ["AWS::Backup::*", "aws:backup"],
  ["AWS::Batch::*", "aws:batch"],
  ["AWS::CodeBuild::*", "aws:code-build"],
  ["AWS::CodePipeline::*", "aws:code-pipeline"],
  ["AWS::SageMaker::*", "aws:sage-maker"],
];

export const AUXILIARY_TYPES: readonly string[] = [
  "AWS::IAM::*",
  "AWS::Logs::LogGroup",
  "AWS::Lambda::Permission",
  "AWS::CDK::Metadata",
  "Custom::*",
];

export function matches(pattern: string, type: string): boolean {
  return pattern.endsWith("*") ? type.startsWith(pattern.slice(0, -1)) : type === pattern;
}

export function kindOf(type: string): ElementKind {
  return KIND_RULES.find(([pattern]) => matches(pattern, type))?.[1] ?? "resource";
}

export function iconOf(type: string): AwsIcon | undefined {
  return ICON_RULES.find(([pattern]) => matches(pattern, type))?.[1];
}

export function isAuxiliary(type: string): boolean {
  return AUXILIARY_TYPES.some((pattern) => matches(pattern, type));
}
