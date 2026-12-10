import type { CfnResource, Template } from "./assembly.js";
import { at, inferFromEnds, self } from "./infer-ends.js";
import type { End, Ends } from "./infer-ends.js";
import type { InferResult } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, EdgeKind } from "./ir.js";

const alarmActions: Ends = (r) => [
  self(r),
  at(r, "AlarmActions", "OKActions", "InsufficientDataActions"),
];
const chatChannel: Ends = (r) => [at(r, "SnsTopicArns"), self(r)];
const selfTo =
  (path: string, ...more: readonly string[]): Ends =>
  (r) => [self(r), at(r, path, ...more)];

/** Access, connection and health check logs; the other attributes are literal settings. */
const logBuckets = (r: CfnResource): End => ({
  name: "LoadBalancerAttributes",
  values: at(r, "LoadBalancerAttributes")
    .values.filter(isJsonObject)
    .filter(({ Key: key }) => typeof key === "string" && key.endsWith(".s3.bucket"))
    .flatMap((attribute) => (attribute.Value === undefined ? [] : [attribute.Value])),
});

/** Per kind: the properties of each CloudFormation type that name another resource. */
const REFS: readonly (readonly [EdgeKind, Readonly<Record<string, Ends>>])[] = [
  [
    "trigger",
    {
      "AWS::CloudWatch::Alarm": alarmActions,
      "AWS::CloudWatch::CompositeAlarm": alarmActions,
      "AWS::RDS::EventSubscription": (r) => [self(r), at(r, "SnsTopicArn")],
      "AWS::Chatbot::SlackChannelConfiguration": chatChannel,
      "AWS::Chatbot::MicrosoftTeamsChannelConfiguration": chatChannel,
    },
  ],
  [
    "uses",
    {
      "AWS::CloudFront::Distribution": selfTo("DistributionConfig.WebACLId"),
      "AWS::DynamoDB::Table": selfTo("SSESpecification.KMSMasterKeyId"),
      "AWS::ECR::Repository": selfTo("EncryptionConfiguration.KmsKey"),
      "AWS::EFS::FileSystem": selfTo("KmsKeyId"),
      "AWS::Kinesis::Stream": selfTo("StreamEncryption.KeyId"),
      "AWS::Lambda::Function": selfTo("KmsKeyArn"),
      "AWS::RDS::DBCluster": selfTo("KmsKeyId", "PerformanceInsightsKmsKeyId"),
      "AWS::RDS::DBInstance": selfTo("KmsKeyId", "PerformanceInsightsKMSKeyId"),
      "AWS::S3::Bucket": selfTo(
        "BucketEncryption.ServerSideEncryptionConfiguration.ServerSideEncryptionByDefault.KMSMasterKeyID",
      ),
      "AWS::SNS::Topic": selfTo("KmsMasterKeyId"),
      "AWS::SQS::Queue": selfTo("KmsMasterKeyId"),
      "AWS::SecretsManager::Secret": selfTo("KmsKeyId"),
      "AWS::StepFunctions::StateMachine": selfTo("EncryptionConfiguration.KmsKeyId"),
      "AWS::WAFv2::WebACLAssociation": (r) => [at(r, "ResourceArn"), at(r, "WebACLArn")],
    },
  ],
  [
    "write",
    {
      "AWS::CloudFront::Distribution": selfTo("DistributionConfig.Logging.Bucket"),
      "AWS::EC2::FlowLog": selfTo("LogDestination"),
      "AWS::ElasticLoadBalancingV2::LoadBalancer": (r) => [self(r), logBuckets(r)],
      "AWS::S3::Bucket": selfTo("LoggingConfiguration.DestinationBucketName"),
    },
  ],
];

export function inferRefs(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  const results = REFS.map(([kind, table]) =>
    inferFromEnds(table, { kind, via: "ref", warningSubject: "Reference" }, template, absorbedBy),
  );
  return {
    edges: results.flatMap((result) => result.edges),
    warnings: results.flatMap((result) => result.warnings),
  };
}
