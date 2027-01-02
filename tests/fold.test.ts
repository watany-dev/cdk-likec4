import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { ICON_RULES, iconOf, isAuxiliary, KIND_RULES, kindOf } from "../src/core/registry.js";
import { assembly, foldOnly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

function folded(resources: Record<string, TestResource>, fqns: Record<string, string> = {}) {
  const { folded: result, absorbedBy } = foldOnly(assembly(resources, "S", fqns));
  return {
    elements: result.elements.map((e) => ({ path: e.path, kind: e.kind, cfnTypes: e.cfnTypes })),
    absorbedBy: Object.fromEntries([...absorbedBy].sort(([a], [b]) => (a < b ? -1 : 1))),
    stackPath: result.stackPath,
  };
}

describe("kind and auxiliary registry", () => {
  it.each([
    ["AWS::Lambda::Function", "function"],
    ["AWS::DynamoDB::Table", "database"],
    ["AWS::RDS::DBCluster", "database"],
    ["AWS::RDS::DBInstance", "database"],
    ["AWS::RDS::EventSubscription", "rule"],
    ["AWS::RDS::DBSubnetGroup", "resource"],
    ["AWS::Events::Rule", "rule"],
    ["AWS::ElasticLoadBalancingV2::LoadBalancer", "loadbalancer"],
    ["AWS::ElasticLoadBalancing::LoadBalancer", "loadbalancer"],
    ["AWS::ElasticLoadBalancingV2::TargetGroup", "loadbalancer"],
    ["AWS::ElasticLoadBalancingV2::Listener", "loadbalancer"],
    ["AWS::CloudFront::Distribution", "cdn"],
    ["AWS::ECS::Cluster", "ecs"],
    ["AWS::ECS::TaskDefinition", "ecs"],
    ["AWS::ECR::Repository", "registry"],
    ["AWS::RDS::GlobalCluster", "database"],
    ["AWS::RDS::DBProxy", "resource"],
    ["AWS::KMS::Key", "key"],
    ["AWS::S3::Bucket", "bucket"],
    ["AWS::SQS::Queue", "queue"],
    ["AWS::SNS::Topic", "topic"],
    ["AWS::Events::EventBus", "topic"],
    ["AWS::ApiGateway::RestApi", "api"],
    ["AWS::ApiGatewayV2::Api", "api"],
    ["AWS::ECS::Service", "service"],
    ["AWS::StepFunctions::StateMachine", "workflow"],
    ["AWS::CloudWatch::Alarm", "alarm"],
    ["AWS::CloudWatch::CompositeAlarm", "alarm"],
    ["AWS::CloudWatch::Dashboard", "alarm"],
    ["AWS::ECR::PullThroughCacheRule", "registry"],
    ["AWS::EC2::VPC", "network"],
    ["AWS::EC2::Subnet", "network"],
    ["AWS::EC2::NatGateway", "network"],
    ["AWS::EC2::InternetGateway", "network"],
    ["AWS::EC2::VPCEndpoint", "network"],
    ["AWS::EC2::SecurityGroup", "security"],
    ["AWS::EC2::SecurityGroupIngress", "resource"],
    ["AWS::EC2::VPCX", "resource"],
    ["AWS::WAFv2::WebACL", "security"],
    ["AWS::GuardDuty::Detector", "security"],
    ["AWS::SecurityHub::Hub", "security"],
    ["AWS::LakeFormation::Resource", "security"],
    ["AWS::Logs::MetricFilter", "management"],
    ["AWS::Synthetics::Canary", "management"],
    ["AWS::CloudTrail::Trail", "management"],
    ["AWS::Config::ConfigRule", "management"],
    ["AWS::Config::ConfigurationRecorder", "management"],
    ["AWS::Config::DeliveryChannel", "management"],
    ["AWS::Config::RemediationConfiguration", "management"],
    ["AWS::Chatbot::SlackChannelConfiguration", "management"],
    ["AWS::FSx::FileSystem", "filesystem"],
    ["AWS::FSx::StorageVirtualMachine", "filesystem"],
    ["AWS::FSx::Volume", "filesystem"],
    ["AWS::FSx::S3AccessPointAttachment", "filesystem"],
    ["AWS::EFS::FileSystem", "filesystem"],
    ["AWS::Glue::Crawler", "analytics"],
    ["AWS::Glue::Database", "analytics"],
    ["AWS::Athena::WorkGroup", "analytics"],
    ["AWS::EC2::Instance", "instance"],
    ["AWS::AutoScaling::AutoScalingGroup", "instance"],
    ["AWS::AutoScaling::LaunchConfiguration", "resource"],
    ["AWS::SSM::Parameter", "management"],
    ["AWS::Cognito::UserPool", "security"],
    ["AWS::SecretsManager::Secret", "security"],
    ["AWS::CertificateManager::Certificate", "security"],
    ["AWS::Route53::RecordSet", "network"],
    ["AWS::CodeCommit::Repository", "devtools"],
    ["AWS::CodeDeploy::DeploymentGroup", "devtools"],
    ["AWS::AppSync::GraphQLApi", "api"],
    ["AWS::AppSync::Resolver", "api"],
    ["AWS::AppSync::FunctionConfiguration", "api"],
    ["AWS::EKS::Cluster", "instance"],
    ["AWS::EKS::Nodegroup", "instance"],
    ["AWS::EKS::Addon", "instance"],
    ["AWS::Batch::JobQueue", "instance"],
    ["AWS::Backup::BackupVault", "management"],
    ["AWS::OpenSearchService::Domain", "analytics"],
    ["AWS::Kinesis::Stream", "analytics"],
    ["AWS::KinesisFirehose::DeliveryStream", "analytics"],
    ["AWS::MSK::Cluster", "analytics"],
    ["AWS::OpenSearchServerless::Collection", "analytics"],
    ["AWS::OpenSearchServerless::VpcEndpoint", "resource"],
    ["AWS::Bedrock::Agent", "ai"],
    ["AWS::BedrockAgentCore::Runtime", "ai"],
    ["AWS::Kendra::Index", "ai"],
    ["AWS::SageMaker::Endpoint", "ai"],
    ["AWS::Route53Resolver::FirewallRuleGroup", "network"],
    ["AWS::Events::Archive", "rule"],
    ["AWS::DynamoDB::GlobalTable", "database"],
    ["AWS::DynamoDB::ResourcePolicy", "resource"],
    ["AWS::KMS::Alias", "resource"],
    ["AWS::KMS::ReplicaKey", "resource"],
    ["AWS::ECS::CapacityProvider", "ecs"],
    ["AWS::RDS::DBClusterParameterGroup", "resource"],
    ["AWS::S3::AccessPoint", "resource"],
    ["AWS::SQS::QueuePolicy", "resource"],
    ["AWS::EC2::LaunchTemplate", "resource"],
    ["AWS::EC2::KeyPair", "resource"],
    ["AWS::ElastiCache::CacheCluster", "resource"],
    ["AWS::S3::BucketPolicy", "resource"],
    ["AWS::RDS", "resource"],
    ["XAWS::Lambda::Function", "resource"],
  ])("%s is %s", (type, kind) => {
    expect(kindOf(type)).toBe(kind);
  });
  it("reaches every type row before the service row that would shadow it", () => {
    const typeRows = KIND_RULES.filter(([pattern]) => !pattern.endsWith("*"));
    expect(typeRows.filter(([type, kind]) => kindOf(type) !== kind)).toEqual([]);
  });
  it("gives every service with an icon a kind, but those whose parts would look like data", () => {
    const kindedByTypeOnly = [
      "AWS::DynamoDB::",
      "AWS::RDS::",
      "AWS::S3::",
      "AWS::SQS::",
      "AWS::KMS::",
      "AWS::AutoScaling::",
    ];
    const noKind = [
      "AWS::ApplicationAutoScaling::",
      "AWS::ElastiCache::",
      "AWS::DocDB::",
      "AWS::Neptune::",
      "AWS::Redshift::",
      "AWS::AmazonMQ::",
      "AWS::SES::",
    ];
    const services = ICON_RULES.map(([pattern]) => pattern)
      .filter((pattern) => pattern.endsWith("::*"))
      .map((pattern) => pattern.slice(0, -1));
    expect(
      services.filter(
        (service) =>
          (kindOf(`${service}Example`) === "resource") !==
          [...kindedByTypeOnly, ...noKind].includes(service),
      ),
    ).toEqual([]);
  });
  it.each([
    ["AWS::IAM::Role", true],
    ["AWS::IAM::Policy", true],
    ["AWS::Logs::LogGroup", true],
    ["AWS::Lambda::Permission", true],
    ["AWS::CDK::Metadata", true],
    ["Custom::S3AutoDeleteObjects", true],
    ["AWS::CloudFormation::CustomResource", true],
    ["AWS::LakeFormation::PrincipalPermissions", true],
    ["AWS::LakeFormation::Permissions", true],
    ["AWS::LakeFormation::TagAssociation", true],
    ["AWS::LakeFormation::Resource", false],
    ["AWS::LakeFormation::DataLakeSettings", false],
    ["AWS::OpenSearchServerless::AccessPolicy", true],
    ["AWS::OpenSearchServerless::SecurityPolicy", true],
    ["AWS::OpenSearchServerless::LifecyclePolicy", true],
    ["AWS::OpenSearchServerless::VpcEndpoint", false],
    ["AWS::OpenSearchServerless::SecurityConfig", false],
    ["AWS::CloudFormation::WaitCondition", false],
    ["AWS::Logs::SubscriptionFilter", false],
    ["AWS::Lambda::Function", false],
    ["AWS::IAMX::Role", false],
  ])("%s auxiliary: %s", (type, auxiliary) => {
    expect(isAuxiliary(type)).toBe(auxiliary);
  });
});

function iconsOf(resources: Record<string, TestResource>) {
  const { folded: result } = foldOnly(assembly(resources));
  return Object.fromEntries(result.elements.map((e) => [e.path, e.icon]));
}

describe("icon registry", () => {
  it.each([
    ["AWS::Lambda::Example", "aws:lambda"],
    ["AWS::DynamoDB::Example", "aws:dynamo-db"],
    ["AWS::RDS::Example", "aws:rds"],
    ["AWS::S3::Example", "aws:simple-storage-service"],
    ["AWS::SQS::Example", "aws:simple-queue-service"],
    ["AWS::SNS::Example", "aws:simple-notification-service"],
    ["AWS::Events::Example", "aws:event-bridge"],
    ["AWS::ApiGateway::Example", "aws:api-gateway"],
    ["AWS::ApiGatewayV2::Example", "aws:api-gateway"],
    ["AWS::AppSync::Example", "aws:app-sync"],
    ["AWS::ECS::Example", "aws:elastic-container-service"],
    ["AWS::ECR::Example", "aws:elastic-container-registry"],
    ["AWS::EKS::Example", "aws:elastic-kubernetes-service"],
    ["AWS::StepFunctions::Example", "aws:step-functions"],
    ["AWS::CloudFront::Example", "aws:cloud-front"],
    ["AWS::ElasticLoadBalancing::Example", "aws:elastic-load-balancing"],
    ["AWS::ElasticLoadBalancingV2::Example", "aws:elastic-load-balancing"],
    ["AWS::AutoScaling::Example", "aws:ec2-auto-scaling"],
    ["AWS::ApplicationAutoScaling::Example", "aws:application-auto-scaling"],
    ["AWS::EC2::Instance", "aws:ec2"],
    ["AWS::EC2::LaunchTemplate", "aws:ec2"],
    ["AWS::EC2::KeyPair", "aws:ec2"],
    ["AWS::EC2::VPC", "aws:virtual-private-cloud"],
    ["AWS::EC2::Subnet", "aws:virtual-private-cloud"],
    ["AWS::EC2::NatGateway", "aws:virtual-private-cloud"],
    ["AWS::EC2::InternetGateway", "aws:virtual-private-cloud"],
    ["AWS::EC2::VPCEndpoint", "aws:private-link"],
    ["AWS::EFS::Example", "aws:efs"],
    ["AWS::ElastiCache::Example", "aws:elasti-cache"],
    ["AWS::OpenSearchService::Example", "aws:open-search-service"],
    ["AWS::OpenSearchServerless::Collection", "aws:open-search-service"],
    ["AWS::DocDB::Example", "aws:document-db"],
    ["AWS::Neptune::Example", "aws:neptune"],
    ["AWS::Redshift::Example", "aws:redshift"],
    ["AWS::Kinesis::Example", "aws:kinesis-data-streams"],
    ["AWS::KinesisFirehose::Example", "aws:kinesis-firehose"],
    ["AWS::MSK::Example", "aws:managed-streaming-for-apache-kafka"],
    ["AWS::AmazonMQ::Example", "aws:mq"],
    ["AWS::Glue::Example", "aws:glue"],
    ["AWS::Athena::Example", "aws:athena"],
    ["AWS::SES::Example", "aws:simple-email-service"],
    ["AWS::Cognito::Example", "aws:cognito"],
    ["AWS::KMS::Example", "aws:key-management-service"],
    ["AWS::SecretsManager::Example", "aws:secrets-manager"],
    ["AWS::SSM::Example", "aws:systems-manager"],
    ["AWS::ServiceCatalog::Portfolio", "aws:service-catalog"],
    ["AWS::ServiceCatalog::CloudFormationProduct", "aws:service-catalog"],
    ["AWS::CertificateManager::Example", "aws:certificate-manager"],
    ["AWS::WAFv2::Example", "aws:waf"],
    ["AWS::Route53::Example", "aws:route-53"],
    ["AWS::Route53Resolver::Example", "aws:route-53"],
    ["AWS::CloudWatch::Example", "aws:cloud-watch"],
    ["AWS::Logs::Example", "aws:cloud-watch"],
    ["AWS::Synthetics::Example", "aws:cloud-watch"],
    ["AWS::CloudTrail::Example", "aws:cloud-trail"],
    ["AWS::Chatbot::Example", "aws:chatbot"],
    ["AWS::Config::Example", "aws:config"],
    ["AWS::GuardDuty::Example", "aws:guard-duty"],
    ["AWS::SecurityHub::Example", "aws:security-hub"],
    ["AWS::LakeFormation::Example", "aws:lake-formation"],
    ["AWS::FSx::Example", "aws:fsx"],
    ["AWS::Backup::Example", "aws:backup"],
    ["AWS::Batch::Example", "aws:batch"],
    ["AWS::CodeBuild::Example", "aws:code-build"],
    ["AWS::CodePipeline::Example", "aws:code-pipeline"],
    ["AWS::CodeCommit::Example", "aws:code-commit"],
    ["AWS::CodeDeploy::Example", "aws:code-deploy"],
    ["AWS::SageMaker::Example", "aws:sage-maker"],
    ["AWS::Kendra::Example", "aws:kendra"],
    ["AWS::Lambda::Url", "aws:lambda"],
    ["AWS::EC2::SecurityGroup", "bootstrap:shield-lock"],
  ])("%s has icon %s", (type, icon) => {
    expect(iconOf(type)).toBe(icon);
  });
  it.each([
    "AWS::EC2::SecurityGroupIngress",
    "AWS::EC2::VPCX",
    "AWS::Bedrock::Agent",
    "AWS::BedrockAgentCore::Runtime",
    "AWS::OpenSearchServerless::VpcEndpoint",
    "Custom::Thing",
    "XAWS::Lambda::Function",
  ])("%s has no icon", (type) => {
    expect(iconOf(type)).toBeUndefined();
  });
  it("names only icons that the installed @likec4/icons package bundles", () => {
    const aws = dirname(createRequire(import.meta.url).resolve("@likec4/icons/aws/lambda"));
    const bundled = new Set(
      ["aws", "bootstrap"].flatMap((set) =>
        readdirSync(join(aws, "..", set)).map((file) => `${set}:${file.replace(/\.js$/, "")}`),
      ),
    );
    expect(ICON_RULES.map(([, icon]) => icon).filter((icon) => !bundled.has(icon))).toEqual([]);
  });
});

describe("fold icons", () => {
  it("takes the icon from the resource that decides the kind", () => {
    expect(
      iconsOf({
        Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
        Role: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
        Queue: { type: "AWS::SQS::Queue", path: "Fn/Dlq/Resource" },
        Sg: { type: "AWS::EC2::SecurityGroup", path: "Sg" },
      }),
    ).toEqual({ Fn: "aws:lambda", Sg: "bootstrap:shield-lock" });
  });
});

describe("fold rule 1: a construct with a Resource/Default child is a leaf element", () => {
  it("absorbs everything below the construct", () => {
    expect(
      folded({
        Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
        Role: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
        Policy: { type: "AWS::IAM::Policy", path: "Fn/ServiceRole/DefaultPolicy/Resource" },
        Perm: { type: "AWS::Lambda::Permission", path: "Fn/Invoke/Perm" },
        Url: { type: "AWS::Lambda::Url", path: "Fn/Url/Resource" },
      }),
    ).toEqual({
      stackPath: "S",
      elements: [
        {
          path: "Fn",
          kind: "function",
          cfnTypes: [
            "AWS::IAM::Policy",
            "AWS::IAM::Role",
            "AWS::Lambda::Function",
            "AWS::Lambda::Permission",
            "AWS::Lambda::Url",
          ],
        },
      ],
      absorbedBy: { Fn: "Fn", Perm: "Fn", Policy: "Fn", Role: "Fn", Url: "Fn" },
    });
  });
  it("uses the outermost construct with a primary resource", () => {
    expect(
      folded({
        Api: { type: "AWS::ApiGateway::RestApi", path: "App/Api/Resource" },
        Dep: { type: "AWS::ApiGateway::Deployment", path: "App/Api/Deployment/Resource" },
        Res: { type: "AWS::ApiGateway::Resource", path: "App/Api/Default/items/Resource" },
      }).elements,
    ).toEqual([
      {
        path: "App/Api",
        kind: "api",
        cfnTypes: [
          "AWS::ApiGateway::Deployment",
          "AWS::ApiGateway::Resource",
          "AWS::ApiGateway::RestApi",
        ],
      },
    ]);
  });
  it("accepts Default as the primary child id and prefers Resource for the kind", () => {
    expect(
      folded({
        Group: { type: "AWS::RDS::DBSubnetGroup", path: "Group/Default" },
        B: { type: "AWS::S3::Bucket", path: "Both/Resource" },
        Q: { type: "AWS::SQS::Queue", path: "Both/Default" },
      }).elements,
    ).toEqual([
      { path: "Both", kind: "bucket", cfnTypes: ["AWS::S3::Bucket", "AWS::SQS::Queue"] },
      { path: "Group", kind: "resource", cfnTypes: ["AWS::RDS::DBSubnetGroup"] },
    ]);
  });
  it("takes the kind from a non-auxiliary Default when Resource is auxiliary", () => {
    expect(
      folded({
        R: { type: "AWS::IAM::Role", path: "X/Resource" },
        Q: { type: "AWS::SQS::Queue", path: "X/Default" },
      }),
    ).toEqual({
      stackPath: "S",
      elements: [{ path: "X", kind: "queue", cfnTypes: ["AWS::IAM::Role", "AWS::SQS::Queue"] }],
      absorbedBy: { Q: "X", R: "X" },
    });
  });
  it("does not treat other child ids as primary", () => {
    expect(
      folded({
        Svc: { type: "AWS::ECS::Service", path: "Web/Service/Service" },
        Sg: { type: "AWS::EC2::SecurityGroup", path: "Web/Service/SecurityGroup/Resource" },
      }).elements,
    ).toEqual([
      {
        path: "Web/Service/SecurityGroup",
        kind: "security",
        cfnTypes: ["AWS::EC2::SecurityGroup"],
      },
      { path: "Web/Service/Service", kind: "service", cfnTypes: ["AWS::ECS::Service"] },
    ]);
  });
  it("merges a resource whose own path is also an owner construct", () => {
    expect(
      folded({
        Outer: { type: "AWS::SQS::Queue", path: "X" },
        Inner: { type: "AWS::S3::Bucket", path: "X/Resource" },
      }),
    ).toEqual({
      stackPath: "S",
      elements: [{ path: "X", kind: "bucket", cfnTypes: ["AWS::S3::Bucket", "AWS::SQS::Queue"] }],
      absorbedBy: { Inner: "X", Outer: "X" },
    });
  });
});

describe("fold element order", () => {
  it("lists elements by construct path in code unit order", () => {
    const paths = (resources: Record<string, TestResource>) =>
      folded(resources).elements.map(({ path }) => path);
    expect(
      paths({
        A: { type: "AWS::SQS::Queue", path: "A/Resource" },
        B: { type: "AWS::SQS::Queue", path: "A-x/Resource" },
      }),
    ).toEqual(["A", "A-x"]);
  });
});

describe("fold rule 3: auxiliary resources never become elements on their own", () => {
  it("drops auxiliary resources outside any element", () => {
    expect(
      folded({
        Role: { type: "AWS::IAM::Role", path: "Role/Resource" },
        Policy: { type: "AWS::IAM::Policy", path: "Role/DefaultPolicy/Resource" },
        Meta: { type: "AWS::CDK::Metadata", path: "CDKMetadata/Default" },
        Custom: { type: "Custom::S3AutoDeleteObjects", path: "Auto/Default" },
        Logs: { type: "AWS::Logs::LogGroup", path: "Logs" },
      }),
    ).toEqual({ stackPath: "S", elements: [], absorbedBy: {} });
  });
  it.each(["AWS::CloudFormation::CustomResource", "Custom::Seed"])(
    "drops a %s the same way, whether or not it names a resourceType",
    (type) => {
      expect(
        folded({
          Seed: { type, path: "Seed/Default" },
          Handler: { type: "AWS::Lambda::Function", path: "Handler/Resource" },
        }),
      ).toEqual({
        stackPath: "S",
        elements: [{ path: "Handler", kind: "function", cfnTypes: ["AWS::Lambda::Function"] }],
        absorbedBy: { Handler: "Handler" },
      });
    },
  );
  it("keeps non-auxiliary resources below an auxiliary construct as their own leaves", () => {
    expect(
      folded({
        Role: { type: "AWS::IAM::Role", path: "Svc/Role/Resource" },
        Q: { type: "AWS::SQS::Queue", path: "Svc/Role/Thing" },
        Raw: { type: "AWS::SNS::Topic", path: "RawTopic" },
      }),
    ).toEqual({
      stackPath: "S",
      elements: [
        { path: "RawTopic", kind: "topic", cfnTypes: ["AWS::SNS::Topic"] },
        { path: "Svc/Role/Thing", kind: "queue", cfnTypes: ["AWS::SQS::Queue"] },
      ],
      absorbedBy: { Q: "Svc/Role/Thing", Raw: "RawTopic" },
    });
  });
});

describe("fold: standalone leaves", () => {
  it("absorb resources and elements below them, so leaves never nest", () => {
    expect(
      folded({
        Outer: { type: "AWS::SQS::Queue", path: "Raw" },
        Inner: { type: "AWS::SNS::Topic", path: "Raw/Child" },
        Nested: { type: "AWS::S3::Bucket", path: "Raw/B/Resource" },
        Aux: { type: "AWS::IAM::Role", path: "Raw/Role/Resource" },
      }),
    ).toEqual({
      stackPath: "S",
      elements: [
        {
          path: "Raw",
          kind: "queue",
          cfnTypes: ["AWS::IAM::Role", "AWS::S3::Bucket", "AWS::SNS::Topic", "AWS::SQS::Queue"],
        },
      ],
      absorbedBy: { Aux: "Raw", Inner: "Raw", Nested: "Raw", Outer: "Raw" },
    });
  });
});

describe("fold: custom_resources.Provider", () => {
  const PROVIDER = "aws-cdk-lib.custom_resources.Provider";
  const framework = {
    OnEvent: { type: "AWS::Lambda::Function", path: "Prov/framework-onEvent/Resource" },
    OnEventRole: { type: "AWS::IAM::Role", path: "Prov/framework-onEvent/ServiceRole/Resource" },
    IsComplete: { type: "AWS::Lambda::Function", path: "Prov/framework-isComplete/Resource" },
    Waiter: {
      type: "AWS::StepFunctions::StateMachine",
      path: "Prov/waiter-state-machine/Resource",
    },
    Handler: { type: "AWS::Lambda::Function", path: "Handler/Resource" },
  } satisfies Record<string, TestResource>;

  it("folds the framework into one element whose kind comes from its first non-auxiliary resource by path", () => {
    expect(folded(framework, { Prov: PROVIDER })).toEqual({
      stackPath: "S",
      elements: [
        { path: "Handler", kind: "function", cfnTypes: ["AWS::Lambda::Function"] },
        {
          path: "Prov",
          kind: "function",
          cfnTypes: ["AWS::IAM::Role", "AWS::Lambda::Function", "AWS::StepFunctions::StateMachine"],
        },
      ],
      absorbedBy: {
        Handler: "Handler",
        IsComplete: "Prov",
        OnEvent: "Prov",
        OnEventRole: "Prov",
        Waiter: "Prov",
      },
    });
  });

  it("leaves a user's provider construct with another fqn split into its Lambdas", () => {
    const paths = folded(framework, { Prov: "constructs.Construct" }).elements.map((e) => e.path);
    expect(paths).toEqual([
      "Handler",
      "Prov/framework-isComplete",
      "Prov/framework-onEvent",
      "Prov/waiter-state-machine",
    ]);
  });

  it("is no element when only auxiliary resources are below it, and yields to an outer element", () => {
    expect(
      folded({ Role: { type: "AWS::IAM::Role", path: "Prov/Role/Resource" } }, { Prov: PROVIDER }),
    ).toEqual({ stackPath: "S", elements: [], absorbedBy: {} });
    const outer = folded(
      { ...framework, Main: { type: "AWS::SQS::Queue", path: "Prov/Resource" } },
      { "Prov/framework-onEvent": PROVIDER },
    );
    const prefixOnly = folded(
      {
        Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
        Queue: { type: "AWS::SQS::Queue", path: "Fn2" },
      },
      { Fn: PROVIDER },
    );
    expect(prefixOnly.elements.map((e) => e.path)).toEqual(["Fn2"]);
    expect(outer.elements.map((e) => [e.path, e.kind])).toEqual([
      ["Handler", "function"],
      ["Prov", "queue"],
    ]);
  });
});

describe("fold: the Assets of CDK Pipelines", () => {
  const PIPELINES = "aws-cdk-lib.pipelines.CodePipeline";
  const project = (path: string): TestResource => ({ type: "AWS::CodeBuild::Project", path });
  const pipeline = {
    Pipeline: { type: "AWS::CodePipeline::Pipeline", path: "P/Pipeline/Resource" },
    SelfMutation: project("P/UpdatePipeline/SelfMutation/Resource"),
    Docker: project("P/Assets/DockerAsset1/Resource"),
    File1: project("P/Assets/FileAsset1/Resource"),
    File2: project("P/Assets/FileAsset2/Resource"),
    FileRole: { type: "AWS::IAM::Role", path: "P/Assets/FileRole/Resource" },
  } satisfies Record<string, TestResource>;

  it("folds every asset project into one element and leaves SelfMutation its own", () => {
    expect(folded(pipeline, { P: PIPELINES })).toEqual({
      stackPath: "S",
      elements: [
        {
          path: "P/Assets",
          kind: "devtools",
          cfnTypes: ["AWS::CodeBuild::Project", "AWS::IAM::Role"],
        },
        { path: "P/Pipeline", kind: "devtools", cfnTypes: ["AWS::CodePipeline::Pipeline"] },
        {
          path: "P/UpdatePipeline/SelfMutation",
          kind: "devtools",
          cfnTypes: ["AWS::CodeBuild::Project"],
        },
      ],
      absorbedBy: {
        Docker: "P/Assets",
        File1: "P/Assets",
        File2: "P/Assets",
        FileRole: "P/Assets",
        Pipeline: "P/Pipeline",
        SelfMutation: "P/UpdatePipeline/SelfMutation",
      },
    });
  });

  it("splits an Assets construct below a construct of another fqn, and the pipeline's other constructs", () => {
    const paths = (fqns: Record<string, string>) =>
      folded(pipeline, fqns).elements.map((element) => element.path);
    const split = [
      "P/Assets/DockerAsset1",
      "P/Assets/FileAsset1",
      "P/Assets/FileAsset2",
      "P/Pipeline",
      "P/UpdatePipeline/SelfMutation",
    ];
    expect(paths({ P: "constructs.Construct" })).toEqual(split);
    expect(paths({ "P/Assets": PIPELINES })).toEqual(split);
  });

  it("is no element when only auxiliary resources are below it, and yields to an outer element", () => {
    expect(
      folded(
        { Role: { type: "AWS::IAM::Role", path: "P/Assets/FileRole/Resource" } },
        { P: PIPELINES },
      ),
    ).toEqual({ stackPath: "S", elements: [], absorbedBy: {} });
    const outer = folded(
      { ...pipeline, Main: { type: "AWS::SQS::Queue", path: "P/Resource" } },
      { P: PIPELINES },
    );
    expect(outer.elements.map((element) => [element.path, element.kind])).toEqual([["P", "queue"]]);
  });
});
