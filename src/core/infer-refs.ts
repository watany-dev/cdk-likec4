import type { CfnResource, Template } from "./assembly.js";
import { at, inferFromEnds, namesStackResource, quiet, self } from "./infer-ends.js";
import type { End, Ends } from "./infer-ends.js";
import { referencedIds } from "./infer-iam.js";
import type { InferResult } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, EdgeKind, Json } from "./ir.js";

const alarmActions: Ends = (r) => [
  self(r),
  at(r, "AlarmActions", "OKActions", "InsufficientDataActions"),
];
/** Dimensions name the resource a metric is about; literal values name no resource. */
const alarmDimensions: Ends = (r) => [
  self(r),
  {
    name: "Dimensions",
    values: at(r, "Dimensions.Value", "Metrics.MetricStat.Metric.Dimensions.Value").values.filter(
      namesStackResource,
    ),
  },
];
const chatChannel: Ends = (r) => [at(r, "SnsTopicArns"), self(r)];
const isAwsManagedKey = (value: Json) =>
  typeof value === "string" && value.startsWith("alias/aws/");

const selfTo =
  (path: string): Ends =>
  (r) => [self(r), { name: path, values: at(r, path).values.filter((v) => !isAwsManagedKey(v)) }];

/** Access, connection and health check logs; the other attributes are literal settings. */
const logBuckets = (r: CfnResource): End => ({
  name: "LoadBalancerAttributes",
  values: at(r, "LoadBalancerAttributes").values.filter(
    (attribute) =>
      isJsonObject(attribute) &&
      typeof attribute.Key === "string" &&
      attribute.Key.endsWith(".s3.bucket"),
  ),
});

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
  ["monitor", { "AWS::CloudWatch::Alarm": alarmDimensions }],
  [
    "uses",
    {
      "AWS::CloudFront::Distribution": selfTo("DistributionConfig.WebACLId"),
      "AWS::CloudTrail::Trail": selfTo("KMSKeyId"),
      "AWS::DynamoDB::Table": selfTo("SSESpecification.KMSMasterKeyId"),
      "AWS::ECR::Repository": selfTo("EncryptionConfiguration.KmsKey"),
      "AWS::EFS::FileSystem": selfTo("KmsKeyId"),
      "AWS::Kinesis::Stream": selfTo("StreamEncryption.KeyId"),
      "AWS::Lambda::Function": selfTo("KmsKeyArn"),
      "AWS::RDS::DBCluster": (r) => [self(r), at(r, "KmsKeyId", "PerformanceInsightsKmsKeyId")],
      "AWS::RDS::DBInstance": (r) => [self(r), at(r, "KmsKeyId", "PerformanceInsightsKMSKeyId")],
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
      "AWS::CloudTrail::Trail": selfTo("S3BucketName"),
      "AWS::Logs::MetricFilter": (r) => [quiet(at(r, "LogGroupName")), self(r)],
      "AWS::EC2::FlowLog": selfTo("LogDestination"),
      "AWS::ElasticLoadBalancingV2::LoadBalancer": (r) => [self(r), logBuckets(r)],
      "AWS::S3::Bucket": selfTo("LoggingConfiguration.DestinationBucketName"),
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
      name: "RunConfig.EnvironmentVariables",
      values: at(r, "RunConfig.EnvironmentVariables").values.filter(namesStackResource),
    },
  ],
};

/** Properties through which a resource sends its logs to a log group. */
const LOG_WRITERS: Readonly<Record<string, string>> = {
  "AWS::CloudTrail::Trail": "CloudWatchLogsLogGroupArn",
};

/**
 * A log group that belongs to no element stands for the one element that writes to it, so a metric
 * filter on it starts at the writer. A log group with two writers stands for neither.
 */
function withLogWriters(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): ReadonlyMap<string, ConstructPath> {
  const writers = new Map<string, Set<ConstructPath>>();
  for (const resource of template.resources) {
    const property = LOG_WRITERS[resource.type];
    const writer = absorbedBy.get(resource.logicalId);
    if (property === undefined || writer === undefined) continue;
    for (const id of referencedIds(at(resource, property).values))
      if (!absorbedBy.has(id)) writers.set(id, (writers.get(id) ?? new Set()).add(writer));
  }
  const extended = new Map(absorbedBy);
  for (const [id, [writer, ...others]] of writers)
    if (writer !== undefined && others.length === 0) extended.set(id, writer);
  return extended;
}

/** `namespace/name` of a metric whose namespace and name are both literal. */
function metricName(metric: Json | undefined, namespaceKey: string): string[] {
  if (!isJsonObject(metric)) return [];
  const [namespace, name] = [metric[namespaceKey], metric.MetricName];
  return typeof namespace === "string" && typeof name === "string" ? [`${namespace}/${name}`] : [];
}

const alarmMetrics = (alarm: CfnResource) =>
  [alarm.properties, ...at(alarm, "Metrics.MetricStat.Metric").values].flatMap((metric) =>
    metricName(metric, "Namespace"),
  );

const filterMetrics = (filter: CfnResource) =>
  at(filter, "MetricTransformations").values.flatMap((metric) =>
    metricName(metric, "MetricNamespace"),
  );

/**
 * A metric filter publishes to each alarm of the template on a metric it puts: they share the
 * metric's literal namespace and name, not a reference.
 */
function inferMetricFilters(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): Edge[] {
  const filtersOf = new Map<string, CfnResource[]>();
  for (const filter of template.resources.filter((r) => r.type === "AWS::Logs::MetricFilter"))
    for (const metric of filterMetrics(filter))
      filtersOf.set(metric, [...(filtersOf.get(metric) ?? []), filter]);
  const edges = new Map<string, Edge>();
  for (const alarm of template.resources.filter((r) => r.type === "AWS::CloudWatch::Alarm")) {
    const to = absorbedBy.get(alarm.logicalId);
    for (const filter of alarmMetrics(alarm).flatMap((metric) => filtersOf.get(metric) ?? [])) {
      const from = absorbedBy.get(filter.logicalId);
      if (from === undefined || to === undefined || from === to) continue;
      const key = JSON.stringify([from, to]);
      const evidence = new Set([
        ...(edges.get(key)?.evidence ?? []),
        `${alarm.logicalId}: ${alarm.type}`,
        `${filter.logicalId}: ${filter.type}`,
      ]);
      edges.set(key, {
        from,
        to,
        kind: "publish",
        via: "metric",
        confidence: "medium",
        evidence: [...evidence].sort(),
      });
    }
  }
  return [...edges.values()];
}

export function inferRefs(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  hidden: ReadonlySet<string> = new Set(),
): InferResult {
  const logged = withLogWriters(template, absorbedBy);
  const results = [
    ...REFS.map(([kind, table]) =>
      inferFromEnds(
        table,
        { kind, via: "ref", confidence: "high", warningSubject: "Reference" },
        template,
        logged,
        hidden,
      ),
    ),
    inferFromEnds(
      ENV,
      { kind: "uses", via: "env", confidence: "medium", warningSubject: "Environment variable" },
      template,
      absorbedBy,
      hidden,
    ),
  ];
  return {
    edges: [
      ...results.flatMap((result) => result.edges),
      ...inferMetricFilters(template, absorbedBy),
    ],
    warnings: results.flatMap((result) => result.warnings),
  };
}
