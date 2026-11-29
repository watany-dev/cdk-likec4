import { describe, expect, it } from "vite-plus/test";
import { extract } from "../src/core/extract.js";
import { fold, isAuxiliary, kindOf, toElementName } from "../src/core/fold.js";
import type { Element } from "../src/core/fold.js";
import type { CfnType, ConstructPath, LogicalId, Model } from "../src/core/ir.js";
import { parsed, rawAssembly } from "./support.js";
import type { Spec } from "./support.js";

function foldSpec(spec: Spec): Element {
  const [module, ...rest] = fold(extract(parsed(rawAssembly("Stack", spec))));
  expect(rest).toEqual([]);
  return module!;
}

/** name, kind, absorbed cfnTypes or children: the observable shape of the element tree. */
type Shape = string | { [name: string]: Shape[] };
function shape(element: Element): Shape {
  return "resources" in element
    ? `${element.name}:${element.kind}[${element.resources.map((r) => r.cfnType).join(",")}]`
    : { [`${element.name}:${element.kind}`]: element.children.map(shape) };
}

describe("kind table (spec section 5)", () => {
  it.each([
    ["AWS::Lambda::Function", "function"],
    ["AWS::DynamoDB::Table", "database"],
    ["AWS::RDS::DBCluster", "database"],
    ["AWS::RDS::DBInstance", "database"],
    ["AWS::S3::Bucket", "bucket"],
    ["AWS::SQS::Queue", "queue"],
    ["AWS::SNS::Topic", "topic"],
    ["AWS::Events::EventBus", "topic"],
    ["AWS::ApiGateway::RestApi", "api"],
    ["AWS::ApiGatewayV2::Api", "api"],
    ["AWS::ECS::Service", "service"],
    ["AWS::StepFunctions::StateMachine", "workflow"],
    ["AWS::SSM::Parameter", "resource"],
    ["AWS::Lambda::Url", "resource"],
    ["AWS::RDSX::Thing", "resource"],
    ["AWS::S3::BucketPolicy", "resource"],
  ])("%s -> %s", (type, kind) => {
    expect(kindOf(type as CfnType)).toBe(kind);
  });
});

describe("auxiliary types (fold rule 3)", () => {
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
    ["MyCustom::Thing", false],
  ])("%s -> %s", (type, auxiliary) => {
    expect(isAuxiliary(type as CfnType)).toBe(auxiliary);
  });
});

describe("toElementName (spec section 7)", () => {
  it.each([
    ["Bucket", "bucket"],
    ["CdkLikec4Sample", "cdkLikec4Sample"],
    ["APIGateway", "apiGateway"],
    ["API", "api"],
    ["ABC1", "abc1"],
    ["ABC1d", "abc1d"],
    ["aBC", "aBC"],
    ["S3Bucket", "s3Bucket"],
    ["ABc", "aBc"],
    ["my-bucket", "myBucket"],
    ["my bucket.v2", "myBucketV2"],
    ["Bucket--", "bucket"],
    ["--Bucket", "bucket"],
    ["snake_case", "snake_case"],
    ["_Private", "_Private"],
    ["3Tier", "_3Tier"],
    ["Title", "_title"],
    ["views", "_views"],
    ["Views2", "views2"],
    ["Model", "model"],
    ["---", ""],
  ])("%j -> %j", (id, name) => {
    expect(toElementName(id)).toBe(name);
  });
});

describe("fold", () => {
  it("turns a stack into a module and a construct with a Resource or Default L1 into a leaf", () => {
    expect(
      shape(
        foldSpec({
          Fn: {
            Resource: "AWS::Lambda::Function",
            ServiceRole: { Resource: "AWS::IAM::Role", Policy: { Resource: "AWS::IAM::Policy" } },
          },
          Topic: { Default: "AWS::SNS::Topic" },
        }),
      ),
    ).toEqual({
      "stack:module": [
        "fn:function[AWS::Lambda::Function,AWS::IAM::Policy,AWS::IAM::Role]",
        "topic:topic[AWS::SNS::Topic]",
      ],
    });
  });
  it("absorbs nested leaves and keeps the outermost one", () => {
    expect(
      shape(
        foldSpec({
          Bucket: { Policy: { Resource: "AWS::S3::BucketPolicy" }, Resource: "AWS::S3::Bucket" },
        }),
      ),
    ).toEqual({ "stack:module": ["bucket:bucket[AWS::S3::Bucket,AWS::S3::BucketPolicy]"] });
  });
  it("keeps constructs that contain elements as containers, sorted by name", () => {
    expect(
      shape(
        foldSpec({
          Api: {
            Orders: { Resource: "AWS::DynamoDB::Table" },
            Handler: { Resource: "AWS::Lambda::Function" },
          },
        }),
      ),
    ).toEqual({
      "stack:module": [
        {
          "api:construct": [
            "handler:function[AWS::Lambda::Function]",
            "orders:database[AWS::DynamoDB::Table]",
          ],
        },
      ],
    });
  });
  it("never makes an auxiliary resource an element on its own", () => {
    expect(
      shape(
        foldSpec({
          Role: { Resource: "AWS::IAM::Role" },
          CDKMetadata: { Default: "AWS::CDK::Metadata" },
          Logs: "AWS::Logs::LogGroup",
          Custom: { Default: "Custom::Thing" },
          BootstrapVersion: {},
        }),
      ),
    ).toEqual({ "stack:module": [] });
  });
  it("makes a non-auxiliary resource outside any leaf its own leaf", () => {
    expect(
      shape(
        foldSpec({
          Service: { Service: "AWS::ECS::Service", Role: { Resource: "AWS::IAM::Role" } },
          Raw: "AWS::SQS::Queue",
        }),
      ),
    ).toEqual({
      "stack:module": [
        "raw:queue[AWS::SQS::Queue]",
        { "service:construct": ["service:service[AWS::ECS::Service]"] },
      ],
    });
  });
  it("prefers a non-auxiliary primary even when an auxiliary sibling is called Default", () => {
    expect(
      shape(foldSpec({ X: { Default: "AWS::IAM::Role", Resource: "AWS::SQS::Queue" } })),
    ).toEqual({
      "stack:module": ["x:queue[AWS::SQS::Queue,AWS::IAM::Role]"],
    });
  });
  it("records title and cdkPath from the construct path", () => {
    const module = foldSpec({ "my-queue": { Resource: "AWS::SQS::Queue" } });
    expect(module).toMatchObject({ name: "stack", title: "Stack", cdkPath: "Stack" });
    expect("children" in module && module.children[0]).toMatchObject({
      name: "myQueue",
      title: "my-queue",
      cdkPath: "Stack/my-queue",
    });
  });
  it("rejects ids that collide after normalization instead of adding a suffix", () => {
    const run = () =>
      foldSpec({
        Queue: { Resource: "AWS::SQS::Queue" },
        "queue-": { Resource: "AWS::SQS::Queue" },
      });
    expect(run).toThrow(expect.objectContaining({ code: "id-collision" }));
    expect(run).toThrow('Stack/Queue and Stack/queue- both normalize to "queue" under Stack');
  });
  it("orders siblings by normalized name, not by construct path, and finds collisions that are not adjacent by path", () => {
    expect(
      shape(
        foldSpec({ Zeta: { Resource: "AWS::SQS::Queue" }, alpha: { Resource: "AWS::SQS::Queue" } }),
      ),
    ).toEqual({ "stack:module": ["alpha:queue[AWS::SQS::Queue]", "zeta:queue[AWS::SQS::Queue]"] });
    expect(() =>
      foldSpec({
        A: { Resource: "AWS::SQS::Queue" },
        B: { Resource: "AWS::SQS::Queue" },
        "a-": { Resource: "AWS::SQS::Queue" },
      }),
    ).toThrow(expect.objectContaining({ code: "id-collision" }));
  });
  it("rejects stacks that collide after normalization", () => {
    const stack = (id: string) => ({ level: "stack" as const, id: id as ConstructPath });
    const queue = (parent: string) => ({
      level: "resource" as const,
      id: `${parent}/Q` as ConstructPath,
      parent: parent as ConstructPath,
      cfnType: "AWS::SQS::Queue" as CfnType,
      logicalId: `${parent}Q` as LogicalId,
    });
    const model: Model = {
      schemaVersion: 1,
      stages: ["default"],
      nodes: [stack("A"), queue("A"), stack("a-"), queue("a-")],
      edges: [],
    };
    expect(() => fold(model)).toThrow('A and a- both normalize to "a" under the app');
  });
  it("ignores collisions between constructs that are not elements", () => {
    expect(
      shape(
        foldSpec({ Role: { Resource: "AWS::IAM::Role" }, "role-": { Resource: "AWS::IAM::Role" } }),
      ),
    ).toEqual({
      "stack:module": [],
    });
  });
  it("rejects a construct id with no letters or digits", () => {
    const run = () => foldSpec({ "--": { Resource: "AWS::SQS::Queue" } });
    expect(run).toThrow(expect.objectContaining({ code: "empty-id" }));
    expect(run).toThrow('construct id "--" at Stack/-- has no letters or digits');
  });
});
