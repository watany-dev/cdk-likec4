import type { CfnResource } from "./assembly.js";
import type { ResolvedTemplate } from "./cross-stack.js";
import { at, each, inferFromEnds, namesStackResource, quiet, self } from "./infer-ends.js";
import type { End, Ends } from "./infer-ends.js";
import { isJsonObject } from "./ir.js";
import type { EdgeKind, InferResult } from "./ir.js";
import type { NameLookup } from "./names.js";

const alarmActions: Ends = (r) => [
  self(r),
  at(r, "AlarmActions", "OKActions", "InsufficientDataActions"),
];
const alarmDimensions: Ends = (r) => [
  self(r),
  quiet(at(r, "Dimensions.Value", "Metrics.MetricStat.Metric.Dimensions.Value")),
];
const chatChannel: Ends = (r) => [at(r, "SnsTopicArns"), self(r)];
const selfTo =
  (path: string): Ends =>
  (r) => [self(r), at(r, path)];

/** Access, connection and health check logs; the other attributes are literal settings. */
const logBuckets = (r: CfnResource): End => ({
  values: at(r, "LoadBalancerAttributes").values.filter(
    ({ value: attribute }) =>
      isJsonObject(attribute) &&
      typeof attribute.Key === "string" &&
      attribute.Key.endsWith(".s3.bucket"),
  ),
});

const credentialsSecretUnlessLiteral: Ends = (r) => [
  self(r),
  quiet(at(r, "MasterUsername", "MasterUserPassword")),
];

const REFS: readonly (readonly [EdgeKind, Readonly<Record<string, Ends | readonly Ends[]>>])[] = [
  [
    "invoke",
    {
      "AWS::Bedrock::Agent": [
        (r) => [self(r), each(at(r, "ActionGroups.ActionGroupExecutor.Lambda"))],
        selfTo("CustomOrchestration.Executor.Lambda"),
        selfTo("PromptOverrideConfiguration.OverrideLambda"),
      ],
    },
  ],
  [
    "read",
    { "AWS::Bedrock::DataSource": selfTo("DataSourceConfiguration.S3Configuration.BucketArn") },
  ],
  [
    "trigger",
    {
      "AWS::CloudWatch::Alarm": alarmActions,
      "AWS::CloudWatch::CompositeAlarm": alarmActions,
      "AWS::RDS::EventSubscription": (r) => [self(r), at(r, "SnsTopicArn")],
      "AWS::Chatbot::SlackChannelConfiguration": chatChannel,
      "AWS::Chatbot::MicrosoftTeamsChannelConfiguration": chatChannel,
      "AWS::Config::RemediationConfiguration": (r) => [at(r, "ConfigRuleName"), self(r)],
    },
  ],
  [
    "monitor",
    {
      "AWS::CloudWatch::Alarm": alarmDimensions,
      "AWS::CloudWatch::Dashboard": (r) => [self(r), quiet(at(r, "DashboardBody"))],
    },
  ],
  [
    "deploy",
    {
      "AWS::CodeDeploy::DeploymentGroup": (r) => [
        self(r),
        at(r, "ECSServices.ServiceName", "AutoScalingGroups"),
      ],
    },
  ],
  ["route", { "AWS::Route53::RecordSet": selfTo("AliasTarget.DNSName") }],
  ["hosts", { "AWS::ECS::Service": (r) => [at(r, "Cluster"), self(r)] }],
  [
    "depends",
    {
      "AWS::ServiceCatalog::PortfolioProductAssociation": (r) => [
        at(r, "ProductId"),
        at(r, "PortfolioId"),
      ],
    },
  ],
  [
    "uses",
    {
      "AWS::ApiGateway::Authorizer": selfTo("ProviderARNs"),
      "AWS::AppSync::Api": selfTo("EventConfig.AuthProviders.CognitoConfig.UserPoolId"),
      "AWS::Athena::WorkGroup": selfTo(
        "WorkGroupConfiguration.ResultConfiguration.EncryptionConfiguration.KmsKey",
      ),
      "AWS::CloudFront::Distribution": [
        selfTo("DistributionConfig.WebACLId"),
        selfTo("DistributionConfig.ViewerCertificate.AcmCertificateArn"),
      ],
      "AWS::CloudTrail::Trail": selfTo("KMSKeyId"),
      "AWS::CodeDeploy::DeploymentGroup": (r) => [
        self(r),
        at(
          r,
          "LoadBalancerInfo.TargetGroupPairInfoList.TargetGroups.Name",
          "LoadBalancerInfo.TargetGroupInfoList.Name",
        ),
      ],
      "AWS::DynamoDB::Table": selfTo("SSESpecification.KMSMasterKeyId"),
      "AWS::ECR::Repository": selfTo("EncryptionConfiguration.KmsKey"),
      "AWS::EFS::FileSystem": selfTo("KmsKeyId"),
      "AWS::FSx::FileSystem": selfTo("KmsKeyId"),
      "AWS::FSx::S3AccessPointAttachment": [
        selfTo("OntapConfiguration.VolumeId"),
        selfTo("OpenZFSConfiguration.VolumeId"),
      ],
      "AWS::FSx::StorageVirtualMachine": selfTo("FileSystemId"),
      "AWS::FSx::Volume": selfTo("OntapConfiguration.StorageVirtualMachineId"),
      "AWS::Kendra::Index": selfTo("UserTokenConfigurations.JwtTokenTypeConfiguration.URL"),
      "AWS::Kinesis::Stream": selfTo("StreamEncryption.KeyId"),
      "AWS::Lambda::Function": selfTo("KmsKeyArn"),
      "AWS::RDS::DBCluster": [
        (r) => [
          self(r),
          at(r, "KmsKeyId", "PerformanceInsightsKmsKeyId", "MasterUserSecret.KmsKeyId"),
        ],
        credentialsSecretUnlessLiteral,
      ],
      "AWS::RDS::DBInstance": [
        (r) => [
          self(r),
          at(r, "KmsKeyId", "PerformanceInsightsKMSKeyId", "MasterUserSecret.KmsKeyId"),
        ],
        credentialsSecretUnlessLiteral,
      ],
      "AWS::S3::Bucket": selfTo(
        "BucketEncryption.ServerSideEncryptionConfiguration.ServerSideEncryptionByDefault.KMSMasterKeyID",
      ),
      "AWS::SNS::Topic": selfTo("KmsMasterKeyId"),
      "AWS::SQS::Queue": selfTo("KmsMasterKeyId"),
      "AWS::SSM::Parameter": (r) => [self(r), quiet(at(r, "Value"))],
      "AWS::SecretsManager::Secret": selfTo("KmsKeyId"),
      "AWS::StepFunctions::StateMachine": selfTo("EncryptionConfiguration.KmsKeyId"),
      "AWS::WAFv2::WebACLAssociation": (r) => [at(r, "ResourceArn"), at(r, "WebACLArn")],
    },
  ],
  [
    "write",
    {
      "AWS::Athena::WorkGroup": selfTo("WorkGroupConfiguration.ResultConfiguration.OutputLocation"),
      "AWS::CloudFront::Distribution": selfTo("DistributionConfig.Logging.Bucket"),
      "AWS::CloudTrail::Trail": selfTo("S3BucketName"),
      "AWS::Config::DeliveryChannel": selfTo("S3BucketName"),
      "AWS::EC2::FlowLog": selfTo("LogDestination"),
      "AWS::ElasticLoadBalancingV2::LoadBalancer": (r) => [self(r), logBuckets(r)],
      "AWS::S3::Bucket": selfTo("LoggingConfiguration.DestinationBucketName"),
      "AWS::SQS::Queue": selfTo("RedrivePolicy.deadLetterTargetArn"),
    },
  ],
];

/**
 * Environment variables that name a stack resource. Only a canary's: its script reads the host it
 * probes from them, while a function's may name anything it never calls.
 */
const ENV: Readonly<Record<string, Ends>> = {
  "AWS::Synthetics::Canary": (r) => [
    self(r),
    {
      values: at(r, "RunConfig.EnvironmentVariables").values.filter(({ value }) =>
        namesStackResource(value),
      ),
    },
  ],
};

interface RefsTemplate extends Pick<ResolvedTemplate, "template" | "refs" | "hidden"> {
  readonly named?: NameLookup;
}

/**
 * The relations of every template, by row of the tables and then by template, so that of two kinds
 * that tie, which one `onePerDirection` keeps does not tell how the resources are split into
 * templates and Stages.
 */
export function inferRefs(templates: readonly RefsTemplate[]): InferResult {
  const results = [
    ...REFS.flatMap(([kind, table]) =>
      templates.map(({ template, refs, hidden, named }) =>
        inferFromEnds(
          table,
          { kind, via: "ref", confidence: "high", warningSubject: "Reference" },
          template,
          refs,
          hidden,
          named,
        ),
      ),
    ),
    ...templates.map(({ template, refs, hidden }) =>
      inferFromEnds(
        ENV,
        { kind: "uses", via: "env", confidence: "medium", warningSubject: "Environment variable" },
        template,
        refs,
        hidden,
      ),
    ),
  ];
  return {
    edges: results.flatMap((result) => result.edges),
    warnings: results.flatMap((result) => result.warnings),
    unlisted: results.flatMap((result) => result.unlisted ?? []),
  };
}
