import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import { inferRefs } from "../src/core/infer-refs.js";
import type { Json } from "../src/core/ir.js";
import { assembly, foldOnly, multiStackAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const key: TestResource = { type: "AWS::KMS::Key", path: "Key/Resource" };
const topic: TestResource = { type: "AWS::SNS::Topic", path: "Topic/Resource" };
const bucket = (path: string, properties?: Record<string, Json>): TestResource => ({
  type: "AWS::S3::Bucket",
  path,
  ...(properties === undefined ? {} : { properties }),
});

function infer(resources: Record<string, TestResource>) {
  const { template, absorbedBy } = foldOnly(assembly(resources));
  return inferRefs([{ template, refs: absorbedBy, hidden: new Set() }]);
}

const ref = (kind: string, from: string, to: string, ...evidence: string[]) => ({
  from,
  to,
  kind,
  via: "ref",
  confidence: "high",
  evidence,
});

describe("property reference inference", () => {
  it("points an alarm at every action it fires", () => {
    const { edges, warnings } = infer({
      Topic: topic,
      Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
      Errors: {
        type: "AWS::CloudWatch::Alarm",
        path: "Errors/Resource",
        properties: { AlarmActions: [{ Ref: "Topic" }], OKActions: [arn("Fn")] },
      },
    });
    expect(edges).toEqual([
      ref("trigger", "Errors", "Topic", "Errors: AWS::CloudWatch::Alarm"),
      ref("trigger", "Errors", "Fn", "Errors: AWS::CloudWatch::Alarm"),
    ]);
    expect(warnings).toEqual([]);
  });

  it("points a Service Catalog product at each portfolio it is associated with, whether or not the association is under the portfolio", () => {
    const portfolio = (path: string): TestResource => ({
      type: "AWS::ServiceCatalog::Portfolio",
      path: `${path}/Resource`,
    });
    const link = (path: string, portfolioId: string): TestResource => ({
      type: "AWS::ServiceCatalog::PortfolioProductAssociation",
      path,
      properties: { PortfolioId: { Ref: portfolioId }, ProductId: { Ref: "Product" } },
    });
    const { edges, warnings } = infer({
      Product: { type: "AWS::ServiceCatalog::CloudFormationProduct", path: "Product/Resource" },
      Mine: portfolio("Mine"),
      MineLink: link("Mine/Link", "Mine"),
      Shared: portfolio("Shared"),
      SharedLink: link("SharedLink", "Shared"),
    });
    expect(edges).toEqual([
      ref(
        "depends",
        "Product",
        "Mine",
        "MineLink: AWS::ServiceCatalog::PortfolioProductAssociation",
      ),
      ref(
        "depends",
        "Product",
        "Shared",
        "SharedLink: AWS::ServiceCatalog::PortfolioProductAssociation",
      ),
    ]);
    expect(warnings).toEqual([]);
  });

  it("points a topic at the chat channel that subscribes to it", () => {
    const { edges } = infer({
      Topic: topic,
      Chat: {
        type: "AWS::Chatbot::SlackChannelConfiguration",
        path: "Chat/Resource",
        properties: { SnsTopicArns: [{ Ref: "Topic" }] },
      },
    });
    expect(edges).toEqual([
      ref("trigger", "Topic", "Chat", "Chat: AWS::Chatbot::SlackChannelConfiguration"),
    ]);
  });

  it("points a resource at the KMS key that encrypts it, wherever its type names the key", () => {
    const { edges } = infer({
      Key: key,
      Table: {
        type: "AWS::DynamoDB::Table",
        path: "Table/Resource",
        properties: { SSESpecification: { SSEEnabled: true, KMSMasterKeyId: arn("Key") } },
      },
      Data: bucket("Data/Resource", {
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              ServerSideEncryptionByDefault: {
                SSEAlgorithm: "aws:kms",
                KMSMasterKeyID: arn("Key"),
              },
            },
          ],
        },
      }),
      Db: {
        type: "AWS::RDS::DBCluster",
        path: "Db/Resource",
        properties: { KmsKeyId: arn("Key") },
      },
    });
    expect(edges).toEqual([
      ref("uses", "Data", "Key", "Data: AWS::S3::Bucket"),
      ref("uses", "Db", "Key", "Db: AWS::RDS::DBCluster"),
      ref("uses", "Table", "Key", "Table: AWS::DynamoDB::Table"),
    ]);
  });

  it("points a distribution at its web ACL and the bucket it logs to", () => {
    const { edges } = infer({
      Acl: { type: "AWS::WAFv2::WebACL", path: "Acl/Resource" },
      Logs: bucket("Logs/Resource"),
      Cdn: {
        type: "AWS::CloudFront::Distribution",
        path: "Cdn/Resource",
        properties: {
          DistributionConfig: {
            WebACLId: arn("Acl"),
            Logging: { Bucket: { "Fn::GetAtt": ["Logs", "RegionalDomainName"] } },
          },
        },
      },
    });
    expect(edges).toEqual([
      ref("uses", "Cdn", "Acl", "Cdn: AWS::CloudFront::Distribution"),
      ref("write", "Cdn", "Logs", "Cdn: AWS::CloudFront::Distribution"),
    ]);
  });

  it("points log producers at the bucket they write to", () => {
    const { edges, warnings } = infer({
      Logs: bucket("Logs/Resource"),
      Data: bucket("Data/Resource", {
        LoggingConfiguration: { DestinationBucketName: { Ref: "Logs" } },
      }),
      Alb: {
        type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
        path: "Alb/Resource",
        properties: {
          LoadBalancerAttributes: [
            { Key: "deletion_protection.enabled", Value: "false" },
            { Key: "access_logs.s3.enabled", Value: "true" },
            { Key: "access_logs.s3.bucket", Value: { Ref: "Logs" } },
            null,
            { Key: 1, Value: "1" },
          ],
        },
      },
      Flow: {
        type: "AWS::EC2::FlowLog",
        path: "Flow/Resource",
        properties: { LogDestination: arn("Logs"), LogDestinationType: "s3" },
      },
    });
    expect(edges).toEqual([
      ref("write", "Alb", "Logs", "Alb: AWS::ElasticLoadBalancingV2::LoadBalancer"),
      ref("write", "Data", "Logs", "Data: AWS::S3::Bucket"),
      ref("write", "Flow", "Logs", "Flow: AWS::EC2::FlowLog"),
    ]);
    expect(warnings).toEqual([]);
  });

  const LISTED: readonly [string, Record<string, Json>, string, "self" | "other"][] = [
    [
      "AWS::CloudWatch::CompositeAlarm",
      { InsufficientDataActions: [{ Ref: "Other" }] },
      "trigger",
      "self",
    ],
    ["AWS::RDS::EventSubscription", { SnsTopicArn: { Ref: "Other" } }, "trigger", "self"],
    [
      "AWS::Chatbot::MicrosoftTeamsChannelConfiguration",
      { SnsTopicArns: [{ Ref: "Other" }] },
      "trigger",
      "other",
    ],
    [
      "AWS::Config::RemediationConfiguration",
      { ConfigRuleName: { Ref: "Other" } },
      "trigger",
      "other",
    ],
    ["AWS::Config::DeliveryChannel", { S3BucketName: { Ref: "Other" } }, "write", "self"],
    [
      "AWS::Athena::WorkGroup",
      {
        WorkGroupConfiguration: {
          ResultConfiguration: {
            OutputLocation: { "Fn::Join": ["", ["s3://", { Ref: "Other" }, "/results/"]] },
          },
        },
      },
      "write",
      "self",
    ],
    [
      "AWS::Athena::WorkGroup",
      {
        WorkGroupConfiguration: {
          ResultConfiguration: { EncryptionConfiguration: { KmsKey: arn("Other") } },
        },
      },
      "uses",
      "self",
    ],
    ["AWS::ECR::Repository", { EncryptionConfiguration: { KmsKey: arn("Other") } }, "uses", "self"],
    ["AWS::FSx::FileSystem", { KmsKeyId: arn("Other") }, "uses", "self"],
    ["AWS::FSx::StorageVirtualMachine", { FileSystemId: { Ref: "Other" } }, "uses", "self"],
    [
      "AWS::FSx::Volume",
      { OntapConfiguration: { StorageVirtualMachineId: { Ref: "Other" } } },
      "uses",
      "self",
    ],
    [
      "AWS::FSx::S3AccessPointAttachment",
      { OntapConfiguration: { VolumeId: { Ref: "Other" } } },
      "uses",
      "self",
    ],
    [
      "AWS::FSx::S3AccessPointAttachment",
      { OpenZFSConfiguration: { VolumeId: { Ref: "Other" } } },
      "uses",
      "self",
    ],
    ["AWS::EFS::FileSystem", { KmsKeyId: arn("Other") }, "uses", "self"],
    ["AWS::Kinesis::Stream", { StreamEncryption: { KeyId: arn("Other") } }, "uses", "self"],
    ["AWS::Lambda::Function", { KmsKeyArn: arn("Other") }, "uses", "self"],
    ["AWS::RDS::DBCluster", { PerformanceInsightsKmsKeyId: arn("Other") }, "uses", "self"],
    ["AWS::RDS::DBInstance", { KmsKeyId: arn("Other") }, "uses", "self"],
    ["AWS::RDS::DBInstance", { PerformanceInsightsKMSKeyId: arn("Other") }, "uses", "self"],
    ["AWS::SNS::Topic", { KmsMasterKeyId: arn("Other") }, "uses", "self"],
    ["AWS::SQS::Queue", { KmsMasterKeyId: arn("Other") }, "uses", "self"],
    ["AWS::SecretsManager::Secret", { KmsKeyId: arn("Other") }, "uses", "self"],
    [
      "AWS::StepFunctions::StateMachine",
      { EncryptionConfiguration: { KmsKeyId: arn("Other") } },
      "uses",
      "self",
    ],
  ];

  it.each(LISTED)("reads %s %j as %s", (type, properties, kind, owner) => {
    const { edges, warnings } = infer({
      Other: { type: "AWS::KMS::Key", path: "Other/Resource" },
      Owner: { type, path: "Owner/Resource", properties },
    });
    const [from, to] = owner === "self" ? ["Owner", "Other"] : ["Other", "Owner"];
    expect(edges).toEqual([ref(kind, from, to, `Owner: ${type}`)]);
    expect(warnings).toEqual([]);
  });

  it("names the full property path of an FSx access point volume outside the stack", () => {
    const attachment = (properties: Record<string, Json>): TestResource => ({
      type: "AWS::FSx::S3AccessPointAttachment",
      path: "Ap/Resource",
      properties,
    });
    for (const engine of ["OntapConfiguration", "OpenZFSConfiguration"])
      expect(
        infer({ Ap: attachment({ [engine]: { VolumeId: "fsvol-0123456789abcdef0" } }) }),
      ).toEqual({
        edges: [],
        warnings: [
          `Reference Ap (AWS::FSx::S3AccessPointAttachment): ${engine}.VolumeId is not in this stack; no relation inferred.`,
        ],
        unlisted: [],
      });
  });

  it("points a resource at the web ACL that a WAF association attaches to it", () => {
    const { edges } = infer({
      Acl: { type: "AWS::WAFv2::WebACL", path: "Acl/Resource" },
      Alb: { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", path: "Alb/Resource" },
      Assoc: {
        type: "AWS::WAFv2::WebACLAssociation",
        path: "Assoc/Resource",
        properties: { ResourceArn: { Ref: "Alb" }, WebACLArn: arn("Acl") },
      },
    });
    expect(edges).toEqual([ref("uses", "Alb", "Acl", "Assoc: AWS::WAFv2::WebACLAssociation")]);
  });

  it("points a canary at what its environment variables name, with medium confidence via env", () => {
    const canary = (variables: Record<string, Json>): TestResource => ({
      type: "AWS::Synthetics::Canary",
      path: "Probe/Resource",
      properties: { RunConfig: { EnvironmentVariables: variables } },
    });
    const site = bucket("Site/Resource");
    expect(
      infer({ Site: site, Probe: canary({ HOST: { "Fn::GetAtt": ["Site", "DomainName"] } }) }),
    ).toEqual({
      edges: [
        {
          ...ref("uses", "Probe", "Site", "Probe: AWS::Synthetics::Canary"),
          via: "env",
          confidence: "medium",
        },
      ],
      warnings: [],
      unlisted: [],
    });
    // Literals and pseudo parameters name nothing to point at or to warn about.
    expect(
      infer({ Site: site, Probe: canary({ MODE: "probe", REGION: { Ref: "AWS::Region" } }) }),
    ).toEqual({ edges: [], warnings: [], unlisted: [] });
    expect(infer({ Probe: canary({ HOST: { "Fn::ImportValue": "Missing" } }) })).toEqual({
      edges: [],
      warnings: [
        "Environment variable Probe (AWS::Synthetics::Canary): RunConfig.EnvironmentVariables is not in this stack; no relation inferred.",
      ],
      unlisted: [],
    });
  });

  it("points an alarm at what its metric dimensions name, including those of a metric math alarm", () => {
    const fn: TestResource = { type: "AWS::Lambda::Function", path: "Fn/Resource" };
    const { edges, warnings } = infer({
      Fn: fn,
      Table: { type: "AWS::DynamoDB::Table", path: "Table/Resource" },
      Orphan: { type: "AWS::Logs::LogGroup", path: "Orphan/Resource" },
      Errors: {
        type: "AWS::CloudWatch::Alarm",
        path: "Errors/Resource",
        properties: {
          Namespace: "AWS/Lambda",
          MetricName: "Errors",
          Dimensions: [{ Name: "FunctionName", Value: { Ref: "Fn" } }],
        },
      },
      Reads: {
        type: "AWS::CloudWatch::Alarm",
        path: "Reads/Resource",
        properties: {
          Metrics: [
            { Id: "e", Expression: "m1 * 2" },
            {
              Id: "m1",
              MetricStat: {
                Metric: {
                  Namespace: "AWS/DynamoDB",
                  MetricName: "ConsumedReadCapacityUnits",
                  Dimensions: [{ Name: "TableName", Value: { Ref: "Table" } }],
                },
              },
            },
          ],
        },
      },
      Api: {
        type: "AWS::CloudWatch::Alarm",
        path: "Api/Resource",
        properties: {
          Namespace: "AWS/ApiGateway",
          MetricName: "Count",
          Dimensions: [
            { Name: "ApiName", Value: "RestApi" },
            { Name: "Region", Value: { Ref: "AWS::Region" } },
            { Name: "LogGroupName", Value: { Ref: "Orphan" } },
          ],
        },
      },
    });
    expect(edges).toEqual([
      ref("monitor", "Errors", "Fn", "Errors: AWS::CloudWatch::Alarm"),
      ref("monitor", "Reads", "Table", "Reads: AWS::CloudWatch::Alarm"),
    ]);
    expect(warnings).toEqual([]);
  });

  it("points a dashboard once at each element its body's metrics and alarm widgets name", () => {
    const fn: TestResource = { type: "AWS::Lambda::Function", path: "Fn/Resource" };
    const { edges, warnings } = infer({
      Fn: fn,
      Table: { type: "AWS::DynamoDB::Table", path: "Table/Resource" },
      Errors: {
        type: "AWS::CloudWatch::Alarm",
        path: "Errors/Resource",
        properties: { Dimensions: [{ Name: "FunctionName", Value: { Ref: "Fn" } }] },
      },
      Board: {
        type: "AWS::CloudWatch::Dashboard",
        path: "Board/Resource",
        properties: {
          DashboardBody: {
            "Fn::Join": [
              "",
              [
                '{"widgets":[{"properties":{"region":"',
                { Ref: "AWS::Region" },
                '","metrics":[["AWS/Lambda","Errors","FunctionName","',
                { Ref: "Fn" },
                '"],["AWS/Lambda","Duration","FunctionName","',
                { Ref: "Fn" },
                '"],["AWS/DynamoDB","ConsumedReadCapacityUnits","TableName","',
                { Ref: "Table" },
                '"]]}},{"properties":{"annotations":{"alarms":["',
                { "Fn::GetAtt": ["Errors", "Arn"] },
                '"]}}}]}',
              ],
            ],
          },
        },
      },
      Empty: {
        type: "AWS::CloudWatch::Dashboard",
        path: "Empty/Resource",
        properties: { DashboardBody: '{"widgets":[]}' },
      },
    });
    expect(edges).toEqual([
      ref("monitor", "Board", "Fn", "Board: AWS::CloudWatch::Dashboard"),
      ref("monitor", "Board", "Table", "Board: AWS::CloudWatch::Dashboard"),
      ref("monitor", "Board", "Errors", "Board: AWS::CloudWatch::Dashboard"),
      ref("monitor", "Errors", "Fn", "Errors: AWS::CloudWatch::Alarm"),
    ]);
    expect(warnings).toEqual([]);
  });

  it("points a dashboard at what another stack exports, in the alarms view only", () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        Data: {
          resources: { Orders: { type: "AWS::DynamoDB::Table", path: "Orders/Resource" } },
          outputs: { OrdersName: { Value: { Ref: "Orders" }, Export: { Name: "Data:Orders" } } },
        },
        Api: {
          resources: {
            Board: {
              type: "AWS::CloudWatch::Dashboard",
              path: "Board/Resource",
              properties: {
                DashboardBody: {
                  "Fn::Join": ["", ['{"metrics":["', { "Fn::ImportValue": "Data:Orders" }, '"]}']],
                },
              },
            },
          },
        },
      }),
    );
    expect(model).toContain("    board = alarm 'Board' {");
    expect(model).toContain("  api.board -[monitor]-> data.orders {");
    expect(model).toContain("  view alarms {");
    expect(warnings).toEqual([]);
  });

  it("points a trail at its bucket and key", () => {
    const { edges, warnings } = infer({
      Key: key,
      Logs: bucket("Logs/Resource"),
      Trail: {
        type: "AWS::CloudTrail::Trail",
        path: "Trail/Resource",
        properties: { S3BucketName: { Ref: "Logs" }, KMSKeyId: arn("Key") },
      },
    });
    expect(edges).toEqual([
      ref("uses", "Trail", "Key", "Trail: AWS::CloudTrail::Trail"),
      ref("write", "Trail", "Logs", "Trail: AWS::CloudTrail::Trail"),
    ]);
    expect(warnings).toEqual([]);
  });

  it("points an SSM parameter to the element its value names, and stays quiet on anything else", () => {
    const parameter = (path: string, value: Json): TestResource => ({
      type: "AWS::SSM::Parameter",
      path,
      properties: { Type: "String", Value: value },
    });
    const { edges, warnings } = infer({
      Data: bucket("Data/Resource"),
      Name: parameter("Name/Resource", { Ref: "Data" }),
      Role: { type: "AWS::IAM::Role", path: "Role/Resource" },
      RoleArn: parameter("RoleArn/Resource", arn("Role")),
      Literal: parameter("Literal/Resource", "v1"),
    });
    expect(edges).toEqual([ref("uses", "Name", "Data", "Name: AWS::SSM::Parameter")]);
    expect(warnings).toEqual([]);
  });

  it("ignores properties that the table does not list, such as a parameter's description", () => {
    const { edges, warnings } = infer({
      Data: bucket("Data/Resource"),
      Name: {
        type: "AWS::SSM::Parameter",
        path: "Name/Resource",
        properties: { Type: "String", Value: "v1", Description: { Ref: "Data" } },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("names the full property path, without the value, when the referenced resource is outside the stack", () => {
    const { edges, warnings } = infer({
      Logs: bucket("Logs/Resource"),
      Cdn: {
        type: "AWS::CloudFront::Distribution",
        path: "Cdn/Resource",
        properties: {
          DistributionConfig: {
            WebACLId: "arn:aws:wafv2:us-east-1:123456789012:global/webacl/edge/abc",
            Logging: { Bucket: { "Fn::GetAtt": ["Logs", "RegionalDomainName"] } },
          },
        },
      },
    });
    expect(edges).toEqual([ref("write", "Cdn", "Logs", "Cdn: AWS::CloudFront::Distribution")]);
    expect(warnings).toEqual([
      "Reference Cdn (AWS::CloudFront::Distribution): DistributionConfig.WebACLId is not in this stack; no relation inferred.",
    ]);
  });

  it("sums up references to AWS managed keys, which no stack can hold, by name or ARN", () => {
    const { edges, warnings, unlisted } = infer({
      Jobs: {
        type: "AWS::SQS::Queue",
        path: "Jobs/Resource",
        properties: { KmsMasterKeyId: "alias/aws/sqs" },
      },
      Feed: {
        type: "AWS::Kinesis::Stream",
        path: "Feed/Resource",
        properties: { StreamEncryption: { EncryptionType: "KMS", KeyId: "alias/aws/kinesis" } },
      },
      Topic: {
        type: "AWS::SNS::Topic",
        path: "Topic/Resource",
        properties: {
          KmsMasterKeyId: {
            "Fn::Join": [
              "",
              ["arn:", { Ref: "AWS::Partition" }, ":kms:us-east-1:123456789012:alias/aws/sns"],
            ],
          },
        },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([]);
    expect(unlisted).toEqual([
      "Reference Feed (AWS::Kinesis::Stream): StreamEncryption.KeyId is not in this stack; no relation inferred.",
      "Reference Jobs (AWS::SQS::Queue): KmsMasterKeyId is not in this stack; no relation inferred.",
      "Reference Topic (AWS::SNS::Topic): KmsMasterKeyId is not in this stack; no relation inferred.",
    ]);
  });

  it("lists a reference whose values are an AWS managed key and anything else", () => {
    const { warnings, unlisted } = infer({
      Jobs: {
        type: "AWS::Lambda::Function",
        path: "Jobs/Resource",
        properties: { KmsKeyArn: ["alias/aws/lambda", "arn:aws:kms:us-east-1:123456789012:key/x"] },
      },
    });
    expect(unlisted).toEqual([]);
    expect(warnings).toEqual([
      "Reference Jobs (AWS::Lambda::Function): KmsKeyArn is not in this stack; no relation inferred.",
    ]);
  });

  it("names the property that holds the reference outside the stack, not the first one listed", () => {
    const external = "arn:aws:sns:us-east-1:123456789012:ext";
    const { warnings } = infer({
      Alarm: {
        type: "AWS::CloudWatch::Alarm",
        path: "Alarm/Resource",
        properties: { OKActions: [external] },
      },
      Db: {
        type: "AWS::RDS::DBInstance",
        path: "Db/Resource",
        properties: { PerformanceInsightsKMSKeyId: "arn:aws:kms:us-east-1:123456789012:key/abc" },
      },
    });
    expect(warnings).toEqual([
      "Reference Alarm (AWS::CloudWatch::Alarm): OKActions is not in this stack; no relation inferred.",
      "Reference Db (AWS::RDS::DBInstance): PerformanceInsightsKMSKeyId is not in this stack; no relation inferred.",
    ]);
  });

  it("warns once for each property outside the stack and lists an AWS managed key apart", () => {
    const { warnings, unlisted } = infer({
      Alarm: {
        type: "AWS::CloudWatch::Alarm",
        path: "Alarm/Resource",
        properties: {
          InsufficientDataActions: ["arn:aws:sns:us-east-1:123456789012:a"],
          AlarmActions: ["arn:aws:sns:us-east-1:123456789012:b"],
        },
      },
      Db: {
        type: "AWS::RDS::DBInstance",
        path: "Db/Resource",
        properties: {
          KmsKeyId: "alias/aws/rds",
          PerformanceInsightsKMSKeyId: "arn:aws:kms:us-east-1:123456789012:key/abc",
        },
      },
    });
    expect(warnings).toEqual([
      "Reference Alarm (AWS::CloudWatch::Alarm): AlarmActions is not in this stack; no relation inferred.",
      "Reference Alarm (AWS::CloudWatch::Alarm): InsufficientDataActions is not in this stack; no relation inferred.",
      "Reference Db (AWS::RDS::DBInstance): PerformanceInsightsKMSKeyId is not in this stack; no relation inferred.",
    ]);
    expect(unlisted).toEqual([
      "Reference Db (AWS::RDS::DBInstance): KmsKeyId is not in this stack; no relation inferred.",
    ]);
  });

  it("names the property whose reference is left once the hidden ones are dropped", () => {
    const { template, absorbedBy } = foldOnly(
      assembly({
        Handler: { type: "AWS::Lambda::Function", path: "Handler/Resource" },
        Alarm: {
          type: "AWS::CloudWatch::Alarm",
          path: "Alarm/Resource",
          properties: {
            AlarmActions: [arn("Handler")],
            OKActions: ["arn:aws:sns:us-east-1:123456789012:ext"],
          },
        },
      }),
    );
    expect(
      inferRefs([{ template, refs: absorbedBy, hidden: new Set(["Handler"]) }]).warnings,
    ).toEqual([
      "Reference Alarm (AWS::CloudWatch::Alarm): OKActions is not in this stack; no relation inferred.",
    ]);
  });

  it("follows an import to the alarm topic that another stack exports", () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        Ops: {
          resources: { Alerts: { type: "AWS::SNS::Topic", path: "Alerts/Resource" } },
          outputs: { AlertsArn: { Value: { Ref: "Alerts" }, Export: { Name: "Ops:Alerts" } } },
        },
        Api: {
          resources: {
            Errors: {
              type: "AWS::CloudWatch::Alarm",
              path: "Errors/Resource",
              properties: { AlarmActions: [{ "Fn::ImportValue": "Ops:Alerts" }] },
            },
          },
        },
      }),
    );
    expect(model).toContain("  api.errors -[trigger]-> ops.alerts {");
    expect(warnings).toEqual([]);
  });

  it("warns about a load balancer's log bucket that only its name gives", () => {
    const { edges, warnings } = infer({
      Alb: {
        type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
        path: "Alb/Resource",
        properties: {
          LoadBalancerAttributes: [
            { Key: "idle_timeout.timeout_seconds", Value: "60" },
            { Key: "access_logs.s3.bucket", Value: "shared-logs" },
          ],
        },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([
      "Reference Alb (AWS::ElasticLoadBalancingV2::LoadBalancer): LoadBalancerAttributes is not in this stack; no relation inferred.",
    ]);
  });

  it("loses to IAM for the same direction in the generated model", () => {
    const { model } = generate(
      assembly({
        Key: key,
        Fn: {
          type: "AWS::Lambda::Function",
          path: "Fn/Resource",
          properties: { Role: arn("FnRole"), KmsKeyArn: arn("Key") },
        },
        FnRole: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
        Policy: {
          type: "AWS::IAM::Policy",
          path: "Fn/Role/Policy/Resource",
          properties: {
            Roles: [{ Ref: "FnRole" }],
            PolicyDocument: {
              Statement: [{ Effect: "Allow", Action: "kms:Decrypt", Resource: arn("Key") }],
            },
          },
        },
      }),
    );
    expect(model).toContain("fn -[uses]-> key {");
    expect(model).toContain("via 'iam'");
    expect(model).not.toContain("via 'ref'");
  });
});

describe("references from #100", () => {
  it("points a queue at its dead-letter queue", () => {
    const { edges, warnings } = infer({
      Dlq: { type: "AWS::SQS::Queue", path: "Dlq/Resource" },
      Q: {
        type: "AWS::SQS::Queue",
        path: "Q/Resource",
        properties: { RedrivePolicy: { deadLetterTargetArn: arn("Dlq"), maxReceiveCount: 3 } },
      },
    });
    expect(edges).toEqual([ref("write", "Q", "Dlq", "Q: AWS::SQS::Queue")]);
    expect(warnings).toEqual([]);
  });

  it("routes an alias record to its target and points a distribution at its certificate", () => {
    const { edges, warnings } = infer({
      Cert: { type: "AWS::CertificateManager::Certificate", path: "Cert/Resource" },
      Dist: {
        type: "AWS::CloudFront::Distribution",
        path: "Dist/Resource",
        properties: {
          DistributionConfig: { ViewerCertificate: { AcmCertificateArn: { Ref: "Cert" } } },
        },
      },
      Alias: {
        type: "AWS::Route53::RecordSet",
        path: "Alias/Resource",
        properties: {
          AliasTarget: { DNSName: { "Fn::GetAtt": ["Dist", "DomainName"] }, HostedZoneId: "Z2" },
        },
      },
      Plain: {
        type: "AWS::Route53::RecordSet",
        path: "Plain/Resource",
        properties: { ResourceRecords: ["192.0.2.1"] },
      },
      Outside: {
        type: "AWS::Route53::RecordSet",
        path: "Outside/Resource",
        properties: { AliasTarget: { DNSName: "d111111abcdef8.cloudfront.net" } },
      },
    });
    expect(edges).toEqual([
      ref("route", "Alias", "Dist", "Alias: AWS::Route53::RecordSet"),
      ref("uses", "Dist", "Cert", "Dist: AWS::CloudFront::Distribution"),
    ]);
    expect(warnings).toEqual([
      "Reference Outside (AWS::Route53::RecordSet): AliasTarget.DNSName is not in this stack; no relation inferred.",
    ]);
  });

  it("points an API at the user pool its authorizer trusts", () => {
    const { edges } = infer({
      Pool: { type: "AWS::Cognito::UserPool", path: "Pool/Resource" },
      Api: { type: "AWS::ApiGateway::RestApi", path: "Api/Resource" },
      Auth: {
        type: "AWS::ApiGateway::Authorizer",
        path: "Api/Auth/Resource",
        properties: { RestApiId: { Ref: "Api" }, ProviderARNs: [arn("Pool")] },
      },
    });
    expect(edges).toEqual([ref("uses", "Api", "Pool", "Auth: AWS::ApiGateway::Authorizer")]);
  });

  it("points a database at the secret that holds its credentials, and literals at nothing", () => {
    const resolve = (field: string): Json => ({
      "Fn::Join": [
        "",
        ["{{resolve:secretsmanager:", { Ref: "Secret" }, `:SecretString:${field}::}}`],
      ],
    });
    const { edges, warnings } = infer({
      Key: key,
      Secret: { type: "AWS::SecretsManager::Secret", path: "Secret/Resource" },
      Db: {
        type: "AWS::RDS::DBInstance",
        path: "Db/Resource",
        properties: { MasterUsername: "admin", MasterUserPassword: resolve("password") },
      },
      Cluster: {
        type: "AWS::RDS::DBCluster",
        path: "Cluster/Resource",
        properties: {
          MasterUsername: resolve("username"),
          ManageMasterUserPassword: true,
          MasterUserSecret: { KmsKeyId: { Ref: "Key" } },
        },
      },
      Managed: {
        type: "AWS::RDS::DBInstance",
        path: "Managed/Resource",
        properties: {
          MasterUsername: "postgres",
          ManageMasterUserPassword: true,
          MasterUserSecret: { KmsKeyId: { Ref: "Key" } },
        },
      },
    });
    expect(edges).toEqual([
      ref("uses", "Cluster", "Key", "Cluster: AWS::RDS::DBCluster"),
      ref("uses", "Cluster", "Secret", "Cluster: AWS::RDS::DBCluster"),
      ref("uses", "Db", "Secret", "Db: AWS::RDS::DBInstance"),
      ref("uses", "Managed", "Key", "Managed: AWS::RDS::DBInstance"),
    ]);
    expect(warnings).toEqual([]);
  });

  it("points a deployment group at what it deploys to and the target groups it shifts", () => {
    const name = (id: string, attribute: string): Json => ({ "Fn::GetAtt": [id, attribute] });
    const { edges } = infer({
      Svc: { type: "AWS::ECS::Service", path: "Svc/Resource" },
      Asg: { type: "AWS::AutoScaling::AutoScalingGroup", path: "Asg/Resource" },
      Blue: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Blue/Resource" },
      Green: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Green/Resource" },
      EcsDg: {
        type: "AWS::CodeDeploy::DeploymentGroup",
        path: "EcsDg/Resource",
        properties: {
          ECSServices: [{ ServiceName: name("Svc", "Name") }],
          LoadBalancerInfo: {
            TargetGroupPairInfoList: [
              {
                TargetGroups: [
                  { Name: name("Blue", "TargetGroupName") },
                  { Name: name("Green", "TargetGroupName") },
                ],
              },
            ],
          },
        },
      },
      ServerDg: {
        type: "AWS::CodeDeploy::DeploymentGroup",
        path: "ServerDg/Resource",
        properties: {
          AutoScalingGroups: [{ Ref: "Asg" }],
          LoadBalancerInfo: { TargetGroupInfoList: [{ Name: name("Blue", "TargetGroupName") }] },
        },
      },
    });
    expect(edges).toEqual([
      ref("deploy", "EcsDg", "Svc", "EcsDg: AWS::CodeDeploy::DeploymentGroup"),
      ref("deploy", "ServerDg", "Asg", "ServerDg: AWS::CodeDeploy::DeploymentGroup"),
      ref("uses", "EcsDg", "Blue", "EcsDg: AWS::CodeDeploy::DeploymentGroup"),
      ref("uses", "EcsDg", "Green", "EcsDg: AWS::CodeDeploy::DeploymentGroup"),
      ref("uses", "ServerDg", "Blue", "ServerDg: AWS::CodeDeploy::DeploymentGroup"),
    ]);
  });
});

describe("references from #110", () => {
  const service = (path: string, properties: Record<string, Json>): TestResource => ({
    type: "AWS::ECS::Service",
    path,
    properties,
  });

  it("points a cluster at each service it hosts, and warns about a cluster named outside the stack", () => {
    const { edges, warnings } = infer({
      Cluster: { type: "AWS::ECS::Cluster", path: "Cluster/Resource" },
      Svc: service("Svc/Resource", { Cluster: { Ref: "Cluster" } }),
      Default: service("Default/Resource", {}),
      Named: service("Named/Resource", { Cluster: "shared" }),
    });
    expect(edges).toEqual([ref("hosts", "Cluster", "Svc", "Svc: AWS::ECS::Service")]);
    expect(warnings).toEqual([
      "Reference Named (AWS::ECS::Service): Cluster is not in this stack; no relation inferred.",
    ]);
  });

  it("draws no arrow when the service folds into the cluster it is defined in", () => {
    const { model } = generate(
      assembly({
        Cluster: { type: "AWS::ECS::Cluster", path: "Cluster/Resource" },
        Svc: service("Cluster/Svc/Resource", { Cluster: { Ref: "Cluster" } }),
      }),
    );
    expect(model).toContain("cluster = ecs 'Cluster'");
    expect(model).not.toMatch(/svc = |-\[hosts\]->/);
  });
});

describe("references from #235", () => {
  const pool: TestResource = { type: "AWS::Cognito::UserPool", path: "Pool/Resource" };

  it("points a Bedrock agent at each Lambda function its action groups invoke", () => {
    const { edges, warnings } = infer({
      Search: { type: "AWS::Lambda::Function", path: "Search/Resource" },
      Fetch: { type: "AWS::Lambda::Function", path: "Fetch/Resource" },
      Agent: {
        type: "AWS::Bedrock::Agent",
        path: "Agent/Resource",
        properties: {
          ActionGroups: [
            { ActionGroupName: "search", ActionGroupExecutor: { Lambda: arn("Search") } },
            { ActionGroupName: "fetch", ActionGroupExecutor: { Lambda: arn("Fetch") } },
            { ActionGroupName: "ask", ActionGroupExecutor: { CustomControl: "RETURN_CONTROL" } },
          ],
        },
      },
      Outside: {
        type: "AWS::Bedrock::Agent",
        path: "Outside/Resource",
        properties: {
          ActionGroups: [
            {
              ActionGroupExecutor: {
                Lambda: "arn:aws:lambda:us-east-1:111111111111:function:shared",
              },
            },
          ],
        },
      },
    });
    expect(edges).toEqual([
      ref("invoke", "Agent", "Search", "Agent: AWS::Bedrock::Agent"),
      ref("invoke", "Agent", "Fetch", "Agent: AWS::Bedrock::Agent"),
    ]);
    expect(warnings).toEqual([
      "Reference Outside (AWS::Bedrock::Agent): ActionGroups.ActionGroupExecutor.Lambda is not in this stack; no relation inferred.",
    ]);
  });

  it("warns once about the action group functions outside the stack next to one inside it", () => {
    const outside = (name: string) => `arn:aws:lambda:us-east-1:111111111111:function:${name}`;
    const { edges, warnings } = infer({
      Search: { type: "AWS::Lambda::Function", path: "Search/Resource" },
      Agent: {
        type: "AWS::Bedrock::Agent",
        path: "Agent/Resource",
        properties: {
          ActionGroups: [
            { ActionGroupExecutor: { Lambda: outside("shared") } },
            { ActionGroupExecutor: { Lambda: arn("Search") } },
            { ActionGroupExecutor: { Lambda: outside("other") } },
          ],
        },
      },
    });
    expect(edges).toEqual([ref("invoke", "Agent", "Search", "Agent: AWS::Bedrock::Agent")]);
    expect(warnings).toEqual([
      "Reference Agent (AWS::Bedrock::Agent): ActionGroups.ActionGroupExecutor.Lambda is not in this stack; no relation inferred.",
    ]);
  });

  it("does not warn about an alarm action outside the stack next to one inside it", () => {
    const { edges, warnings } = infer({
      Topic: topic,
      Alarm: {
        type: "AWS::CloudWatch::Alarm",
        path: "Alarm/Resource",
        properties: {
          AlarmActions: [{ Ref: "Topic" }, "arn:aws:automate:us-east-1:ec2:recover"],
        },
      },
    });
    expect(edges).toEqual([ref("trigger", "Alarm", "Topic", "Alarm: AWS::CloudWatch::Alarm")]);
    expect(warnings).toEqual([]);
  });

  it("points a Bedrock agent at the Lambda functions that orchestrate it and parse its output", () => {
    const { edges, warnings } = infer({
      Search: { type: "AWS::Lambda::Function", path: "Search/Resource" },
      Orchestrate: { type: "AWS::Lambda::Function", path: "Orchestrate/Resource" },
      Parse: { type: "AWS::Lambda::Function", path: "Parse/Resource" },
      Agent: {
        type: "AWS::Bedrock::Agent",
        path: "Agent/Resource",
        properties: {
          OrchestrationType: "CUSTOM_ORCHESTRATION",
          CustomOrchestration: { Executor: { Lambda: arn("Orchestrate") } },
          PromptOverrideConfiguration: {
            OverrideLambda: arn("Parse"),
            PromptConfigurations: [{ PromptType: "ORCHESTRATION", ParserMode: "OVERRIDDEN" }],
          },
        },
      },
      Outside: {
        type: "AWS::Bedrock::Agent",
        path: "Outside/Resource",
        properties: {
          ActionGroups: [{ ActionGroupExecutor: { Lambda: arn("Search") } }],
          CustomOrchestration: {
            Executor: { Lambda: "arn:aws:lambda:us-east-1:111111111111:function:orchestrate" },
          },
          PromptOverrideConfiguration: {
            OverrideLambda: "arn:aws:lambda:us-east-1:111111111111:function:parse",
            PromptConfigurations: [],
          },
        },
      },
    });
    expect(edges).toEqual([
      ref("invoke", "Agent", "Orchestrate", "Agent: AWS::Bedrock::Agent"),
      ref("invoke", "Agent", "Parse", "Agent: AWS::Bedrock::Agent"),
      ref("invoke", "Outside", "Search", "Outside: AWS::Bedrock::Agent"),
    ]);
    expect(warnings).toEqual([
      "Reference Outside (AWS::Bedrock::Agent): CustomOrchestration.Executor.Lambda is not in this stack; no relation inferred.",
      "Reference Outside (AWS::Bedrock::Agent): PromptOverrideConfiguration.OverrideLambda is not in this stack; no relation inferred.",
    ]);
  });

  it("points a Bedrock data source at the bucket it reads", () => {
    const { edges, warnings } = infer({
      Docs: bucket("Docs/Resource"),
      Source: {
        type: "AWS::Bedrock::DataSource",
        path: "Source/Resource",
        properties: {
          DataSourceConfiguration: {
            Type: "S3",
            S3Configuration: { BucketArn: arn("Docs") },
          },
        },
      },
    });
    expect(edges).toEqual([ref("read", "Source", "Docs", "Source: AWS::Bedrock::DataSource")]);
    expect(warnings).toEqual([]);
  });

  it("points an AppSync Events API at each user pool its auth providers trust", () => {
    const { edges, warnings } = infer({
      Pool: pool,
      Api: {
        type: "AWS::AppSync::Api",
        path: "Api/Resource",
        properties: {
          EventConfig: {
            AuthProviders: [
              { AuthType: "API_KEY" },
              {
                AuthType: "AMAZON_COGNITO_USER_POOLS",
                CognitoConfig: { UserPoolId: { Ref: "Pool" }, AwsRegion: { Ref: "AWS::Region" } },
              },
            ],
          },
        },
      },
    });
    expect(edges).toEqual([ref("uses", "Api", "Pool", "Api: AWS::AppSync::Api")]);
    expect(warnings).toEqual([]);
  });

  it("points a Kendra index at the user pool whose tokens it trusts", () => {
    const { edges, warnings } = infer({
      Pool: pool,
      Index: {
        type: "AWS::Kendra::Index",
        path: "Index/Resource",
        properties: {
          UserTokenConfigurations: [
            {
              JwtTokenTypeConfiguration: {
                KeyLocation: "URL",
                URL: { "Fn::GetAtt": ["Pool", "ProviderURL"] },
              },
            },
          ],
        },
      },
    });
    expect(edges).toEqual([ref("uses", "Index", "Pool", "Index: AWS::Kendra::Index")]);
    expect(warnings).toEqual([]);
  });
});
