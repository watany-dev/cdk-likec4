import { describe, expect, it } from "vite-plus/test";
import { parseTemplate, parseTree, stackLayout } from "../src/core/assembly.js";
import { extract } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";
import { kindOf, isAuxiliary } from "../src/core/registry.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

function folded(resources: Record<string, TestResource>) {
  const input = assembly(resources);
  const layout = stackLayout(input.manifest);
  const result = fold(extract(layout, parseTree(input.tree), parseTemplate(input.template, "t")));
  return {
    elements: result.elements.map((e) => ({ path: e.path, kind: e.kind, cfnTypes: e.cfnTypes })),
    absorbedBy: Object.fromEntries([...result.absorbedBy].sort(([a], [b]) => (a < b ? -1 : 1))),
    stackPath: result.stackPath,
  };
}

describe("kind and auxiliary registry", () => {
  it.each([
    ["AWS::Lambda::Function", "function"],
    ["AWS::DynamoDB::Table", "database"],
    ["AWS::RDS::DBCluster", "database"],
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
    ["AWS::CloudWatch::Dashboard", "resource"],
    ["AWS::SSM::Parameter", "resource"],
    ["AWS::S3::BucketPolicy", "resource"],
    ["AWS::RDS", "resource"],
    ["XAWS::Lambda::Function", "resource"],
  ])("%s is %s", (type, kind) => {
    expect(kindOf(type)).toBe(kind);
  });
  it.each([
    ["AWS::IAM::Role", true],
    ["AWS::IAM::Policy", true],
    ["AWS::Logs::LogGroup", true],
    ["AWS::Lambda::Permission", true],
    ["AWS::CDK::Metadata", true],
    ["Custom::S3AutoDeleteObjects", true],
    ["AWS::Logs::SubscriptionFilter", false],
    ["AWS::Lambda::Function", false],
    ["AWS::IAMX::Role", false],
  ])("%s auxiliary: %s", (type, auxiliary) => {
    expect(isAuxiliary(type)).toBe(auxiliary);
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
      { path: "Group", kind: "database", cfnTypes: ["AWS::RDS::DBSubnetGroup"] },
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
        kind: "resource",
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
