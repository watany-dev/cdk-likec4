import { dig } from "./cfn-values.js";
import type { EdgeKind, Json, JsonObject } from "./ir.js";
import { must } from "./must.js";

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
  | "ecs"
  | "registry"
  | "key"
  | "alarm"
  | "network"
  | "security"
  | "management"
  | "filesystem"
  | "analytics"
  | "ai"
  | "instance"
  | "devtools"
  | "internal"
  | "resource";

type Rule<T> = readonly [pattern: string, value: T];

export const KIND_RULES: readonly Rule<ElementKind>[] = [
  ["AWS::DynamoDB::Table", "database"],
  ["AWS::DynamoDB::GlobalTable", "database"],
  ["AWS::RDS::DBCluster", "database"],
  ["AWS::RDS::DBInstance", "database"],
  ["AWS::RDS::GlobalCluster", "database"],
  ["AWS::RDS::EventSubscription", "rule"],
  ["AWS::S3::Bucket", "bucket"],
  ["AWS::SQS::Queue", "queue"],
  ["AWS::KMS::Key", "key"],
  ["AWS::ECS::Service", "service"],
  ["AWS::Events::EventBus", "topic"],
  ["AWS::CloudWatch::Alarm", "alarm"],
  ["AWS::CloudWatch::CompositeAlarm", "alarm"],
  ["AWS::CloudWatch::Dashboard", "alarm"],
  ["AWS::EC2::VPC", "network"],
  ["AWS::EC2::Subnet", "network"],
  ["AWS::EC2::NatGateway", "network"],
  ["AWS::EC2::InternetGateway", "network"],
  ["AWS::EC2::VPCEndpoint", "network"],
  ["AWS::EC2::SecurityGroup", "security"],
  ["AWS::EC2::Instance", "instance"],
  ["AWS::AutoScaling::AutoScalingGroup", "instance"],
  ["AWS::OpenSearchServerless::Collection", "analytics"],
  ["AWS::Lambda::*", "function"],
  ["AWS::SNS::*", "topic"],
  ["AWS::Events::*", "rule"],
  ["AWS::ApiGateway::*", "api"],
  ["AWS::ApiGatewayV2::*", "api"],
  ["AWS::AppSync::*", "api"],
  ["AWS::StepFunctions::*", "workflow"],
  ["AWS::ElasticLoadBalancing::*", "loadbalancer"],
  ["AWS::ElasticLoadBalancingV2::*", "loadbalancer"],
  ["AWS::CloudFront::*", "cdn"],
  ["AWS::ECS::*", "ecs"],
  ["AWS::ECR::*", "registry"],
  ["AWS::Route53::*", "network"],
  ["AWS::Route53Resolver::*", "network"],
  ["AWS::WAFv2::*", "security"],
  ["AWS::GuardDuty::*", "security"],
  ["AWS::SecurityHub::*", "security"],
  ["AWS::LakeFormation::*", "security"],
  ["AWS::Cognito::*", "security"],
  ["AWS::SecretsManager::*", "security"],
  ["AWS::CertificateManager::*", "security"],
  ["AWS::CloudWatch::*", "management"],
  ["AWS::Logs::*", "management"],
  ["AWS::Synthetics::*", "management"],
  ["AWS::CloudTrail::*", "management"],
  ["AWS::Config::*", "management"],
  ["AWS::Chatbot::*", "management"],
  ["AWS::SSM::*", "management"],
  ["AWS::ServiceCatalog::*", "management"],
  ["AWS::Backup::*", "management"],
  ["AWS::FSx::*", "filesystem"],
  ["AWS::EFS::*", "filesystem"],
  ["AWS::Glue::*", "analytics"],
  ["AWS::Athena::*", "analytics"],
  ["AWS::OpenSearchService::*", "analytics"],
  ["AWS::Kinesis::*", "analytics"],
  ["AWS::KinesisFirehose::*", "analytics"],
  ["AWS::MSK::*", "analytics"],
  ["AWS::Bedrock::*", "ai"],
  ["AWS::BedrockAgentCore::*", "ai"],
  ["AWS::Kendra::*", "ai"],
  ["AWS::SageMaker::*", "ai"],
  ["AWS::EKS::*", "instance"],
  ["AWS::Batch::*", "instance"],
  ["AWS::CodePipeline::*", "devtools"],
  ["AWS::CodeBuild::*", "devtools"],
  ["AWS::CodeCommit::*", "devtools"],
  ["AWS::CodeDeploy::*", "devtools"],
];

type LikeC4Color =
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

type LikeC4Shape = "rectangle" | "storage" | "bucket" | "queue";

export const KIND_STYLES: {
  readonly [kind in ElementKind]: { color: LikeC4Color; shape: LikeC4Shape };
} = {
  function: { color: "amber", shape: "rectangle" },
  service: { color: "amber", shape: "rectangle" },
  ecs: { color: "amber", shape: "rectangle" },
  registry: { color: "green", shape: "rectangle" },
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
  instance: { color: "amber", shape: "rectangle" },
  filesystem: { color: "green", shape: "storage" },
  network: { color: "indigo", shape: "rectangle" },
  analytics: { color: "indigo", shape: "rectangle" },
  ai: { color: "blue", shape: "rectangle" },
  security: { color: "red", shape: "rectangle" },
  management: { color: "slate", shape: "rectangle" },
  devtools: { color: "secondary", shape: "rectangle" },
  internal: { color: "muted", shape: "rectangle" },
  resource: { color: "gray", shape: "rectangle" },
};

export const RELATION_STYLES: {
  readonly [kind in EdgeKind]: {
    title: string;
    color: LikeC4Color;
    line: "solid" | "dashed" | "dotted";
  };
} = {
  read: { title: "reads", color: "green", line: "solid" },
  write: { title: "writes", color: "amber", line: "solid" },
  readwrite: { title: "reads/writes", color: "blue", line: "solid" },
  invoke: { title: "invokes", color: "sky", line: "solid" },
  route: { title: "routes", color: "indigo", line: "solid" },
  connect: { title: "connects", color: "slate", line: "dashed" },
  trigger: { title: "triggers", color: "secondary", line: "dashed" },
  publish: { title: "publishes", color: "secondary", line: "dashed" },
  uses: { title: "uses", color: "gray", line: "dotted" },
  monitor: { title: "monitors", color: "red", line: "dashed" },
  deploy: { title: "deploys", color: "indigo", line: "dashed" },
  hosts: { title: "hosts", color: "gray", line: "dotted" },
  depends: { title: "depends on", color: "muted", line: "dotted" },
};

/** An icon bundled with LikeC4 (`@likec4/icons/aws` or `@likec4/icons/bootstrap`). */
export type Icon = `aws:${string}` | `bootstrap:${string}`;

/** First matching rule wins; a type that matches none gets no icon. */
export const ICON_RULES: readonly Rule<Icon>[] = [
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
  ["Custom::AWSCDK-EKS-Cluster", "aws:elastic-kubernetes-service"],
  ["AWS::StepFunctions::*", "aws:step-functions"],
  ["AWS::CloudFront::*", "aws:cloud-front"],
  ["AWS::ElasticLoadBalancing::*", "aws:elastic-load-balancing"],
  ["AWS::ElasticLoadBalancingV2::*", "aws:elastic-load-balancing"],
  ["AWS::AutoScaling::*", "aws:ec2-auto-scaling"],
  ["AWS::ApplicationAutoScaling::*", "aws:application-auto-scaling"],
  ["AWS::EC2::Instance", "aws:ec2"],
  ["AWS::EC2::LaunchTemplate", "aws:ec2"],
  ["AWS::EC2::KeyPair", "aws:ec2"],
  ["AWS::EC2::VPC", "aws:virtual-private-cloud"],
  ["AWS::EC2::Subnet", "aws:virtual-private-cloud"],
  ["AWS::EC2::NatGateway", "aws:virtual-private-cloud"],
  ["AWS::EC2::InternetGateway", "aws:virtual-private-cloud"],
  ["AWS::EC2::VPCEndpoint", "aws:private-link"],
  ["AWS::EC2::SecurityGroup", "bootstrap:shield-lock"],
  ["AWS::EFS::*", "aws:efs"],
  ["AWS::FSx::*", "aws:fsx"],
  ["AWS::ElastiCache::*", "aws:elasti-cache"],
  ["AWS::OpenSearchService::*", "aws:open-search-service"],
  ["AWS::OpenSearchServerless::Collection", "aws:open-search-service"],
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
  ["AWS::ServiceCatalog::*", "aws:service-catalog"],
  ["AWS::CertificateManager::*", "aws:certificate-manager"],
  ["AWS::WAFv2::*", "aws:waf"],
  ["AWS::Route53::*", "aws:route-53"],
  ["AWS::Route53Resolver::*", "aws:route-53"],
  ["AWS::CloudWatch::*", "aws:cloud-watch"],
  ["AWS::Logs::*", "aws:cloud-watch"],
  ["AWS::Synthetics::*", "aws:cloud-watch"],
  ["AWS::CloudTrail::*", "aws:cloud-trail"],
  ["AWS::Chatbot::*", "aws:chatbot"],
  ["AWS::Config::*", "aws:config"],
  ["AWS::GuardDuty::*", "aws:guard-duty"],
  ["AWS::SecurityHub::*", "aws:security-hub"],
  ["AWS::LakeFormation::*", "aws:lake-formation"],
  ["AWS::Backup::*", "aws:backup"],
  ["AWS::Batch::*", "aws:batch"],
  ["AWS::CodeBuild::*", "aws:code-build"],
  ["AWS::CodePipeline::*", "aws:code-pipeline"],
  ["AWS::CodeCommit::*", "aws:code-commit"],
  ["AWS::CodeDeploy::*", "aws:code-deploy"],
  ["AWS::SageMaker::*", "aws:sage-maker"],
  ["AWS::Kendra::*", "aws:kendra"],
];

export const AUXILIARY_TYPES: readonly string[] = [
  "AWS::IAM::*",
  "AWS::Logs::LogGroup",
  "AWS::Lambda::Permission",
  "AWS::LakeFormation::PrincipalPermissions",
  "AWS::LakeFormation::Permissions",
  "AWS::LakeFormation::TagAssociation",
  "AWS::OpenSearchServerless::AccessPolicy",
  "AWS::OpenSearchServerless::SecurityPolicy",
  "AWS::OpenSearchServerless::LifecyclePolicy",
  "AWS::CDK::Metadata",
  "Custom::*",
  "AWS::CloudFormation::CustomResource",
  "AWS::ServiceCatalog::PortfolioPrincipalAssociation",
  "AWS::ServiceCatalog::PortfolioProductAssociation",
  "AWS::ServiceCatalog::TagOptionAssociation",
];

/** The fqn tree.json gives every provider aws-cdk-lib defines for itself; a user's is `CustomResourceProvider`. */
export const CDK_PROVIDER_FQN = "aws-cdk-lib.CustomResourceProviderBase";

export interface AttachRule {
  readonly accessory: string;
  readonly owners: readonly string[];
  readonly outgoing?: readonly string[];
  readonly incoming?: readonly string[];
  readonly incomingFrom?: readonly string[];
  readonly soleOwner?: true;
  readonly drawUsers?: true;
  readonly foldsOnlyWith?: readonly string[];
}

export interface PartRule {
  readonly parentId: string;
  readonly parents: readonly string[];
  readonly parts: readonly string[];
  readonly domainMappings: readonly string[];
}

export const PART_RULES: readonly PartRule[] = [
  {
    parentId: "RestApiId",
    parents: ["AWS::ApiGateway::RestApi"],
    parts: [
      "AWS::ApiGateway::Authorizer",
      "AWS::ApiGateway::Deployment",
      "AWS::ApiGateway::DocumentationPart",
      "AWS::ApiGateway::DocumentationVersion",
      "AWS::ApiGateway::GatewayResponse",
      "AWS::ApiGateway::Method",
      "AWS::ApiGateway::Model",
      "AWS::ApiGateway::RequestValidator",
      "AWS::ApiGateway::Resource",
      "AWS::ApiGateway::Stage",
    ],
    domainMappings: ["AWS::ApiGateway::BasePathMapping", "AWS::ApiGateway::BasePathMappingV2"],
  },
  {
    parentId: "ApiId",
    parents: ["AWS::ApiGatewayV2::Api"],
    parts: [
      "AWS::ApiGatewayV2::ApiGatewayManagedOverrides",
      "AWS::ApiGatewayV2::Authorizer",
      "AWS::ApiGatewayV2::Deployment",
      "AWS::ApiGatewayV2::Integration",
      "AWS::ApiGatewayV2::IntegrationResponse",
      "AWS::ApiGatewayV2::Model",
      "AWS::ApiGatewayV2::Route",
      "AWS::ApiGatewayV2::RouteResponse",
      "AWS::ApiGatewayV2::Stage",
    ],
    domainMappings: ["AWS::ApiGatewayV2::ApiMapping", "AWS::ApiGatewayV2::RoutingRule"],
  },
  {
    parentId: "ApiId",
    parents: ["AWS::AppSync::GraphQLApi", "AWS::AppSync::Api"],
    parts: [
      "AWS::AppSync::ApiCache",
      "AWS::AppSync::ApiKey",
      "AWS::AppSync::ChannelNamespace",
      "AWS::AppSync::DataSource",
      "AWS::AppSync::FunctionConfiguration",
      "AWS::AppSync::GraphQLSchema",
      "AWS::AppSync::Resolver",
      "AWS::AppSync::Type",
    ],
    domainMappings: ["AWS::AppSync::DomainNameApiAssociation"],
  },
  {
    parentId: "FileSystemId",
    parents: ["AWS::FSx::FileSystem"],
    parts: [
      "AWS::FSx::ClusterPeer",
      "AWS::FSx::DataRepositoryAssociation",
      "AWS::FSx::StorageVirtualMachine",
    ],
    domainMappings: [],
  },
  {
    parentId: "StorageVirtualMachineId",
    parents: ["AWS::FSx::StorageVirtualMachine"],
    parts: ["AWS::FSx::StorageVirtualMachinePeer", "AWS::FSx::Volume"],
    domainMappings: [],
  },
  {
    parentId: "VolumeId",
    parents: ["AWS::FSx::Volume", "AWS::FSx::FileSystem"],
    parts: [
      "AWS::FSx::S3AccessPointAttachment",
      "AWS::FSx::SnapmirrorRelationship",
      "AWS::FSx::Snapshot",
    ],
    domainMappings: [],
  },
  {
    parentId: "ParentVolumeId",
    parents: ["AWS::FSx::Volume", "AWS::FSx::FileSystem"],
    parts: ["AWS::FSx::Volume"],
    domainMappings: [],
  },
  {
    parentId: "AgentId",
    parents: ["AWS::Bedrock::Agent"],
    parts: ["AWS::Bedrock::AgentAlias"],
    domainMappings: [],
  },
  {
    parentId: "KnowledgeBaseId",
    parents: ["AWS::Bedrock::KnowledgeBase"],
    parts: ["AWS::Bedrock::DataSource", "AWS::Bedrock::KnowledgeBasePolicy"],
    domainMappings: [],
  },
  {
    parentId: "IndexId",
    parents: ["AWS::Kendra::Index"],
    parts: [
      "AWS::Kendra::DataSource",
      "AWS::Kendra::Faq",
      "AWS::Kendra::FeaturedResultsSet",
      "AWS::Kendra::QuerySuggestionsBlockList",
      "AWS::Kendra::Thesaurus",
    ],
    domainMappings: [],
  },
  {
    parentId: "UserPoolId",
    parents: ["AWS::Cognito::UserPool"],
    parts: [
      "AWS::Cognito::CIMDPolicy",
      "AWS::Cognito::LogDeliveryConfiguration",
      "AWS::Cognito::ManagedLoginBranding",
      "AWS::Cognito::Terms",
      "AWS::Cognito::UserPoolClient",
      "AWS::Cognito::UserPoolClientSessionConfigurationAttachment",
      "AWS::Cognito::UserPoolDomain",
      "AWS::Cognito::UserPoolGroup",
      "AWS::Cognito::UserPoolIdentityProvider",
      "AWS::Cognito::UserPoolRegionalConfigurationAttachment",
      "AWS::Cognito::UserPoolReplica",
      "AWS::Cognito::UserPoolResourceServer",
      "AWS::Cognito::UserPoolRiskConfigurationAttachment",
      "AWS::Cognito::UserPoolSessionConfigurationAttachment",
      "AWS::Cognito::UserPoolUICustomizationAttachment",
      "AWS::Cognito::UserPoolUser",
      "AWS::Cognito::UserPoolUserToGroupAttachment",
    ],
    domainMappings: [],
  },
];

const serviceOf = (type: string) => type.split("::")[1];

const serviceRules = (rule: PartRule) =>
  PART_RULES.filter(
    ({ parents }) => serviceOf(must(parents[0])) === serviceOf(must(rule.parents[0])),
  );

const PARAMETER_GROUP_NAMES = [
  "DBClusterParameterGroupName",
  "DBParameterGroupName",
  "DBInstanceParameterGroupName",
];

/** Settings groups that a database names by `incoming` and that several databases can share. */
const DATABASE_GROUPS: readonly {
  readonly groups: readonly string[];
  readonly owners: readonly string[];
  readonly incoming: readonly string[];
}[] = [
  {
    owners: ["AWS::RDS::DBCluster", "AWS::RDS::DBInstance"],
    incoming: [...PARAMETER_GROUP_NAMES, "OptionGroupName"],
    groups: [
      "AWS::RDS::DBClusterParameterGroup",
      "AWS::RDS::DBParameterGroup",
      "AWS::RDS::OptionGroup",
    ],
  },
  {
    owners: ["AWS::Neptune::DBCluster", "AWS::Neptune::DBInstance"],
    incoming: PARAMETER_GROUP_NAMES,
    groups: ["AWS::Neptune::DBClusterParameterGroup", "AWS::Neptune::DBParameterGroup"],
  },
  {
    owners: ["AWS::DocDB::DBCluster"],
    incoming: ["DBClusterParameterGroupName"],
    groups: ["AWS::DocDB::DBClusterParameterGroup"],
  },
];

/**
 * Settings that a distribution or a web ACL names by `incoming`, through a function, a key group
 * or a rule group too, and that several can share. `incomingFrom` is set where the property name
 * alone (`Arn`, `Items`) says too little.
 */
const EDGE_SETTINGS: readonly Pick<
  AttachRule,
  "accessory" | "owners" | "incoming" | "incomingFrom"
>[] = [
  ...(
    [
      ["AWS::CloudFront::Function", "FunctionARN"],
      ["AWS::CloudFront::OriginAccessControl", "OriginAccessControlId"],
      ["AWS::CloudFront::ResponseHeadersPolicy", "ResponseHeadersPolicyId"],
      ["AWS::CloudFront::CachePolicy", "CachePolicyId"],
      ["AWS::CloudFront::OriginRequestPolicy", "OriginRequestPolicyId"],
      ["AWS::CloudFront::KeyGroup", "TrustedKeyGroups"],
    ] as const
  ).map(([accessory, key]) => ({
    accessory,
    owners: ["AWS::CloudFront::Distribution"],
    incoming: [key],
  })),
  {
    accessory: "AWS::CloudFront::KeyValueStore",
    owners: ["AWS::CloudFront::Function", "AWS::CloudFront::Distribution"],
    incoming: ["KeyValueStoreARN"],
  },
  {
    accessory: "AWS::CloudFront::PublicKey",
    owners: ["AWS::CloudFront::KeyGroup", "AWS::CloudFront::Distribution"],
    incoming: ["Items", "PublicKeyId"],
    incomingFrom: ["AWS::CloudFront::KeyGroup", "AWS::CloudFront::FieldLevelEncryptionProfile"],
  },
  ...["AWS::WAFv2::IPSet", "AWS::WAFv2::RegexPatternSet"].map((accessory) => ({
    accessory,
    owners: ["AWS::WAFv2::RuleGroup", "AWS::WAFv2::WebACL"],
    incoming: ["Arn"],
    incomingFrom: ["AWS::WAFv2::RuleGroup", "AWS::WAFv2::WebACL"],
  })),
  {
    accessory: "AWS::WAFv2::RuleGroup",
    owners: ["AWS::WAFv2::WebACL"],
    incoming: ["Arn"],
    incomingFrom: ["AWS::WAFv2::WebACL"],
  },
];
const TARGET_GROUP = "AWS::ElasticLoadBalancingV2::TargetGroup";

/** Blue/Green settings that swap traffic between the target groups they name. */
export const TRAFFIC_SWAPS: Readonly<Record<string, (properties: JsonObject) => readonly Json[]>> =
  {
    "AWS::CodeDeploy::DeploymentGroup": (properties) => dig(properties, ["LoadBalancerInfo"]),
    "AWS::ECS::Service": (properties) =>
      dig(properties, ["LoadBalancers"]).flatMap((entry) => {
        const alternates = dig(entry, ["AdvancedConfiguration", "AlternateTargetGroupArn"]);
        return alternates.length === 0 ? [] : [...dig(entry, ["TargetGroupArn"]), ...alternates];
      }),
  };

export const ATTACH_RULES: readonly AttachRule[] = [
  {
    accessory: "AWS::EC2::SecurityGroup",
    owners: ["*"],
    incoming: [
      "SecurityGroups",
      "SecurityGroupIds",
      "VpcSecurityGroupIds",
      "VPCSecurityGroups",
      "GroupSet",
      "Groups",
    ],
    drawUsers: true,
  },
  {
    accessory: "AWS::ECS::TaskDefinition",
    owners: ["AWS::ECS::Service"],
    incoming: ["TaskDefinition", "TaskDefinitionArn"],
    drawUsers: true,
  },
  { accessory: "AWS::SNS::Subscription", owners: ["AWS::SNS::Topic"], outgoing: ["TopicArn"] },
  { accessory: "AWS::EC2::NetworkAcl", owners: ["AWS::EC2::VPC"], outgoing: ["VpcId"] },
  {
    accessory: "AWS::EC2::VPCEndpoint",
    owners: ["AWS::EC2::VPC"],
    outgoing: ["VpcId"],
    foldsOnlyWith: [
      "AWS::EC2::VPCEndpoint",
      "AWS::EC2::SecurityGroup",
      "AWS::EC2::SecurityGroupIngress",
      "AWS::EC2::SecurityGroupEgress",
    ],
  },
  {
    accessory: "AWS::ApplicationAutoScaling::ScalableTarget",
    owners: ["AWS::ECS::Service", "AWS::DynamoDB::*", "AWS::Lambda::*", "AWS::RDS::*"],
    outgoing: ["ResourceId"],
  },
  { accessory: "AWS::WAFv2::WebACLAssociation", owners: ["*"], outgoing: ["ResourceArn"] },
  {
    accessory: "AWS::KMS::Alias",
    owners: ["AWS::KMS::Key"],
    outgoing: ["TargetKeyId"],
    drawUsers: true,
  },
  {
    accessory: "AWS::AutoScaling::LaunchConfiguration",
    owners: ["AWS::AutoScaling::AutoScalingGroup"],
    incoming: ["LaunchConfigurationName"],
  },
  {
    accessory: "AWS::EC2::LaunchTemplate",
    owners: ["AWS::AutoScaling::AutoScalingGroup", "AWS::EC2::Instance"],
    incoming: ["LaunchTemplateId", "LaunchTemplateName", "Version"],
    drawUsers: true,
  },
  {
    accessory: "AWS::EC2::KeyPair",
    owners: [
      "AWS::EC2::Instance",
      "AWS::AutoScaling::AutoScalingGroup",
      "AWS::AutoScaling::LaunchConfiguration",
      "AWS::EC2::LaunchTemplate",
    ],
    incoming: ["KeyName", "Ec2SshKey", "Ec2KeyPair", "Ec2KeyName", "KeyPair"],
    drawUsers: true,
  },
  {
    accessory: "AWS::AutoScaling::ScalingPolicy",
    owners: ["AWS::AutoScaling::AutoScalingGroup"],
    outgoing: ["AutoScalingGroupName"],
  },
  ...DATABASE_GROUPS.flatMap(({ groups, owners, incoming }) =>
    groups.map((accessory): AttachRule => ({
      accessory,
      soleOwner: true,
      owners,
      incoming,
      drawUsers: true,
      foldsOnlyWith: groups,
    })),
  ),
  ...EDGE_SETTINGS.map((rule): AttachRule => ({
    ...rule,
    soleOwner: true,
    drawUsers: true,
    foldsOnlyWith: EDGE_SETTINGS.map(({ accessory }) => accessory).filter(
      (accessory) => serviceOf(accessory) === serviceOf(rule.accessory),
    ),
  })),
  {
    accessory: TARGET_GROUP,
    soleOwner: true,
    owners: ["AWS::ElasticLoadBalancingV2::LoadBalancer"],
    incoming: ["TargetGroupArn"],
    incomingFrom: [
      "AWS::ElasticLoadBalancingV2::Listener",
      "AWS::ElasticLoadBalancingV2::ListenerRule",
    ],
    foldsOnlyWith: [TARGET_GROUP],
  },
  ...PART_RULES.flatMap((rule) =>
    rule.parts.map((accessory): AttachRule => ({
      accessory,
      owners: serviceRules(rule).flatMap(({ parents }) => parents),
      outgoing: [...new Set(serviceRules(rule).map(({ parentId }) => parentId))],
      foldsOnlyWith: serviceRules(rule).flatMap(({ parts, domainMappings }) => [
        ...parts,
        ...domainMappings,
      ]),
    })),
  ),
];

/**
 * Constructs CDK adds directly under a stack for its own handlers, by id and, where the id alone
 * could be a user's, by fqn: the Lambda of `logRetention`, of `addEventNotification`, of
 * `AwsCustomResource`, of `BucketDeployment` (its fixed uuid, then the memory, storage, VPC and
 * security groups it runs with), the providers of `autoDeleteObjects`, cross-region
 * references, `Trigger`, `CfnJson` and so on, and the nested stacks that hold aws-eks's handlers.
 */
export const INTERNAL_CONSTRUCT_RULES: readonly (readonly [id: RegExp, fqn?: string])[] = [
  [/^LogRetention[0-9a-f]{32}$/, "constructs.Construct"],
  [/^BucketNotificationsHandler[0-9a-f]{32}$/, "constructs.Construct"],
  [/^AWS679f53fac002430cb0da5b7982bd2287$/],
  [/CustomResourceProvider$/, CDK_PROVIDER_FQN],
  [
    /^Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C[0-9A-Za-z]*$/,
    "aws-cdk-lib.aws_lambda.Function",
  ],
  [/^@aws-cdk--aws-eks\.ClusterResourceProvider$/, "aws-cdk-lib.NestedStack"],
  [/^@aws-cdk--aws-eks\.KubectlProvider$/, "aws-cdk-lib.aws_eks.KubectlProvider"],
];

export const BUCKET_DEPLOYMENT_FQNS: readonly string[] = [
  "aws-cdk-lib.aws_s3_deployment.BucketDeployment",
  "aws-cdk-lib.aws_s3_deployment.DeployTimeSubstitutedFile",
];

export const CDK_PIPELINES_FQN = "aws-cdk-lib.pipelines.CodePipeline";
export const CDK_PIPELINES_ROLES = {
  serviceRole: /^Pipeline\/Role$/,
  codeBuildActionRole: /^CodeBuildActionRole$/,
  selfMutationRole: /^UpdatePipeline\/SelfMutation\/Role$/,
  assetPublishingRoles: /^Assets\/(?:File|Docker)Role$/,
  sourceActionRole: /^Pipeline\/Source\/[^/]+\/CodePipelineActionRole$/,
} as const;

export const UNSPLIT_CONSTRUCT_FQNS: readonly string[] = ["aws-cdk-lib.custom_resources.Provider"];

/**
 * Constructs that fold like `UNSPLIT_CONSTRUCT_FQNS`, by their id below a construct of an fqn:
 * CDK Pipelines adds one CodeBuild project to `Assets` per asset, so the box count would follow
 * the asset count.
 */
export const UNSPLIT_CHILDREN: readonly (readonly [parentFqn: string, id: string])[] = [
  [CDK_PIPELINES_FQN, "Assets"],
];

export function matches(pattern: string, type: string): boolean {
  return pattern.endsWith("*") ? type.startsWith(pattern.slice(0, -1)) : type === pattern;
}

export function kindOf(type: string): ElementKind {
  return KIND_RULES.find(([pattern]) => matches(pattern, type))?.[1] ?? "resource";
}

export function iconOf(type: string): Icon | undefined {
  return ICON_RULES.find(([pattern]) => matches(pattern, type))?.[1];
}

export function attachRuleOf(type: string): AttachRule | undefined {
  return ATTACH_RULES.find((rule) => matches(rule.accessory, type));
}

export function isAuxiliary(type: string): boolean {
  return AUXILIARY_TYPES.some((pattern) => matches(pattern, type));
}

export function isInternalConstruct(id: string, fqn: string | undefined): boolean {
  return INTERNAL_CONSTRUCT_RULES.some(
    ([pattern, required]) => pattern.test(id) && (required === undefined || required === fqn),
  );
}
