import { describe, expect, it, vi } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import { internals as computeInternals } from "../src/core/internals.js";
import type { Json } from "../src/core/ir.js";
import { CDK_PROVIDER_FQN } from "../src/core/registry.js";
import { assembly, multiStackAssembly, nestedStackId, stagedAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";
import { relations } from "./relations.js";

vi.mock("../src/core/internals.js", { spy: true });

const HEX = "aae0aa3c5b4d4f87b02d85b201efdd8a";
const LOG_RETENTION = `LogRetention${HEX}`;
const DEPLOY = "Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C";
const AUTO_DELETE = "Custom::S3AutoDeleteObjectsCustomResourceProvider";
const EKS_CLUSTER_PROVIDER = "@aws-cdk--aws-eks.ClusterResourceProvider";
const FQNS = {
  [LOG_RETENTION]: "constructs.Construct",
  [DEPLOY]: "aws-cdk-lib.aws_lambda.Function",
  [AUTO_DELETE]: CDK_PROVIDER_FQN,
};
const getAtt = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });

/** A Lambda handler with its role and the role's policy at `at`, CDK's layout for one. */
const handler = (prefix: string, at: string): Record<string, TestResource> => ({
  [`${prefix}Fn`]: {
    type: "AWS::Lambda::Function",
    path: `${at}/Resource`,
    properties: { Role: getAtt(`${prefix}Role`) },
  },
  [`${prefix}Role`]: { type: "AWS::IAM::Role", path: `${at}/ServiceRole/Resource` },
  [`${prefix}Policy`]: {
    type: "AWS::IAM::Policy",
    path: `${at}/ServiceRole/DefaultPolicy/Resource`,
    properties: { Roles: [{ Ref: `${prefix}Role` }] },
  },
});
const custom = (type: string, path: string, serviceToken?: Json): TestResource => ({
  type,
  path,
  ...(serviceToken === undefined ? {} : { properties: { ServiceToken: serviceToken } }),
});
const bucket: TestResource = { type: "AWS::S3::Bucket", path: "Bucket/Resource" };

/** Each element of kind `internal` as `<module>.<id> <cdkPath> [<cfnTypes>] <icon or ->`. */
function internals(model: string): string[] {
  let module = "";
  return [
    ...model.matchAll(/^ {2}(\w+) = module |^ {4}(\w+) = internal '[^']*' \{\n([^]*?)\n {4}\}/gm),
  ].flatMap(([, moduleId, id, body]) => {
    if (moduleId !== undefined) {
      module = moduleId;
      return [];
    }
    const field = (name: string) => new RegExp(` ${name} '?([^'\\n]*)`).exec(body as string)?.[1];
    return [`${module}.${id} ${field("cdkPath")} [${field("cfnTypes")}] ${field("icon") ?? "-"}`];
  });
}
const serviceTokens = (model: string) =>
  relations(model)
    .filter(({ via }) => via === "service-token")
    .map(({ from, kind, to, confidence, evidence }) =>
      [`${from} -[${kind}]-> ${to}`, confidence, ...evidence].join(" | "),
    );
const run = (input: GenerateInput) => {
  const { model, warnings } = generate(input);
  return { internals: internals(model), serviceTokens: serviceTokens(model), warnings };
};

describe("CDK internals", () => {
  it("draws each handler CDK adds under a stack as one element, with the types it hid there", () => {
    const result = run(
      assembly(
        {
          ...handler("Lr", LOG_RETENTION),
          ...handler("Ad", AUTO_DELETE),
          // Hidden as a policy attached only to a handler's role, but outside the handler.
          AdUserPolicy: {
            type: "AWS::IAM::Policy",
            path: "Bucket/HandlerPolicy/Resource",
            properties: { Roles: [{ Ref: "AdRole" }] },
          },
          Bucket: bucket,
        },
        "S",
        FQNS,
      ),
    );
    expect(result.internals).toEqual([
      `s.customS3AutoDeleteObjectsCustomResourceProvider S/${AUTO_DELETE} [AWS::IAM::Policy, AWS::IAM::Role, AWS::Lambda::Function] aws:lambda`,
      `s.logRetention${HEX} S/${LOG_RETENTION} [AWS::IAM::Policy, AWS::IAM::Role, AWS::Lambda::Function] aws:lambda`,
    ]);
    expect(result.serviceTokens).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("draws a handler that runs no Lambda function with the icon of its first type, if any", () => {
    const roleOnly = run(
      assembly(
        { R: { type: "AWS::IAM::Role", path: `${LOG_RETENTION}/Role/Resource` } },
        "S",
        FQNS,
      ),
    );
    expect(roleOnly.internals).toEqual([
      `s.logRetention${HEX} S/${LOG_RETENTION} [AWS::IAM::Role] -`,
    ]);
    const group = run(
      assembly(
        {
          A: { type: "AWS::IAM::Role", path: `${LOG_RETENTION}/Role/Resource` },
          B: { type: "AWS::EC2::SecurityGroup", path: `${LOG_RETENTION}/SecurityGroup/Resource` },
        },
        "S",
        FQNS,
      ),
    );
    expect(group.internals).toEqual([
      `s.logRetention${HEX} S/${LOG_RETENTION} [AWS::EC2::SecurityGroup, AWS::IAM::Role] bootstrap:shield-lock`,
    ]);
  });

  it("draws a custom resource no element absorbs at its outermost construct that holds no other element, sharing it with its neighbours", () => {
    const result = run(
      assembly({
        Seed: custom("AWS::CloudFormation::CustomResource", "Seed/Default"),
        Bucket: { type: "AWS::S3::Bucket", path: "App/Store/Bucket/Resource" },
        Copy: custom("Custom::Copy", "App/Store/Copy/Default"),
        Index: custom("Custom::Index", "App/Store/Copy/Index/Default"),
        Clean: custom("Custom::Clean", "App/Store/Copy/Clean"),
        Root: custom("Custom::Root", "Root"),
      }),
    );
    expect(result.internals).toEqual([
      "s.appStoreCopy S/App/Store/Copy [Custom::Clean, Custom::Copy, Custom::Index] -",
      "s.root S/Root [Custom::Root] -",
      "s.seed S/Seed [AWS::CloudFormation::CustomResource] -",
    ]);
  });

  it("leaves a custom resource that an element absorbs, or that holds another element below it, to the other views", () => {
    const result = run(
      assembly(
        {
          ...handler("Lr", LOG_RETENTION),
          Bucket: bucket,
          Notify: custom("Custom::S3BucketNotifications", "Bucket/Notifications/Resource"),
          Odd: custom("Custom::Odd", "Odd", getAtt("LrFn")),
          Queue: { type: "AWS::SQS::Queue", path: "Odd/Queue/Resource" },
        },
        "S",
        FQNS,
      ),
    );
    expect(result.internals).toEqual([
      `s.logRetention${HEX} S/${LOG_RETENTION} [AWS::IAM::Policy, AWS::IAM::Role, AWS::Lambda::Function] aws:lambda`,
    ]);
    expect(result.serviceTokens).toEqual([]);
  });

  it("relates a custom resource to the element its ServiceToken names, when one of the two is internal", () => {
    const result = run(
      assembly(
        {
          ...handler("Lr", LOG_RETENTION),
          ...handler("Dh", DEPLOY),
          ...handler("User", "Provider"),
          Bucket: bucket,
          Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
          Retention: custom("Custom::LogRetention", "Fn/LogRetention/Resource", getAtt("LrFn")),
          Deploy: custom(
            "Custom::CDKBucketDeployment",
            "Deploy/CustomResource/Default",
            getAtt("DhFn"),
          ),
          Docs: custom(
            "Custom::CDKBucketDeployment",
            "Docs/CustomResource/Default",
            getAtt("DhFn"),
          ),
          Seed: custom("AWS::CloudFormation::CustomResource", "Seed/Default", {
            "Fn::Join": ["", [{ Ref: "UserFn" }]],
          }),
          Seed2: custom("Custom::Seed", "Seed/Again/Default", getAtt("UserFn")),
          Seed3: custom("Custom::Seed", "Seed/Sub/Default", { "Fn::Sub": "${UserFn.Arn}" }),
          // Both ends drawn in the other views: no relation is added there.
          Notify: custom("Custom::Notify", "Bucket/Notify/Resource", getAtt("UserFn")),
          // A ServiceToken into its own element, or to nothing drawn.
          Self: custom("Custom::Self", `${LOG_RETENTION}/Self/Default`, getAtt("LrFn")),
          // A role that no element absorbs.
          Loose: { type: "AWS::IAM::Role", path: "Loose/Resource" },
          Stray: custom("Custom::Stray", "Stray/Default", getAtt("Loose")),
          ByParameter: custom("Custom::ByParameter", "ByParameter/Default", {
            "Fn::GetAtt": ["LrFn", { Ref: "AttributeName" }],
          }),
          Lost: custom(
            "Custom::Lost",
            "Lost/Default",
            "arn:aws:lambda:us-east-1:111111111111:function:x",
          ),
        },
        "S",
        FQNS,
      ),
    );
    expect(result.serviceTokens).toEqual([
      `byParameter -[invoke]-> logRetention${HEX} | high | ByParameter: Custom::ByParameter`,
      "deploy -[invoke]-> customCDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C | high | Deploy: Custom::CDKBucketDeployment",
      "docs -[invoke]-> customCDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C | high | Docs: Custom::CDKBucketDeployment",
      `fn -[invoke]-> logRetention${HEX} | high | Retention: Custom::LogRetention`,
      "seed -[invoke]-> provider | high | Seed2: Custom::Seed | Seed3: Custom::Seed | Seed: AWS::CloudFormation::CustomResource",
    ]);
    expect(result.internals).toContain(
      `s.logRetention${HEX} S/${LOG_RETENTION} [AWS::IAM::Policy, AWS::IAM::Role, AWS::Lambda::Function, Custom::Self] aws:lambda`,
    );
    expect(result.internals).toContain("s.lost S/Lost [Custom::Lost] -");
    expect(result.internals).toContain("s.stray S/Stray [Custom::Stray] -");
    expect(result.internals).toContain("s.byParameter S/ByParameter [Custom::ByParameter] -");
    expect(result.warnings).toEqual([]);
  });

  it("draws an internal nested stack as one element and follows a ServiceToken through its Outputs", () => {
    const result = run(
      multiStackAssembly({
        S: {
          resources: {
            Cluster: custom("Custom::AWSCDK-EKS-Cluster", "Cluster/Resource/Default", {
              "Fn::GetAtt": [nestedStackId(EKS_CLUSTER_PROVIDER), "Outputs.OnEventArn"],
            }),
            Nodegroup: {
              type: "AWS::EKS::Nodegroup",
              path: "Nodegroup/Resource",
              properties: { ClusterName: { Ref: "Cluster" } },
            },
          },
          nested: {
            [EKS_CLUSTER_PROVIDER]: {
              resources: {
                ...handler("OnEvent", "Provider/framework-onEvent"),
                // An internal construct inside the internal nested stack joins the stack's element.
                ...handler("Lr", LOG_RETENTION),
                Retention: custom("Custom::LogRetention", "Provider/LogRetention/Resource"),
              },
              outputs: { OnEventArn: { Value: getAtt("OnEventFn") } },
              fqns: { [LOG_RETENTION]: "constructs.Construct" },
              nested: { Deeper: { resources: handler("Deep", "Handler") } },
            },
          },
        },
      }),
    );
    expect(result.internals).toEqual([
      `s.awsCdkAwsEksClusterResourceProvider S/${EKS_CLUSTER_PROVIDER} [AWS::IAM::Policy, AWS::IAM::Role, AWS::Lambda::Function, Custom::LogRetention] aws:lambda`,
    ]);
    expect(result.serviceTokens).toEqual([
      "clusterResource -[invoke]-> awsCdkAwsEksClusterResourceProvider | high | Cluster: Custom::AWSCDK-EKS-Cluster",
    ]);
  });

  it("follows a ServiceToken to the output it names of a user's nested stack, and to nothing for a missing one", () => {
    const result = run(
      multiStackAssembly({
        S: {
          resources: {
            Bucket: bucket,
            ...Object.fromEntries(
              ["Second", "Missing"].map((output) => [
                output,
                custom("Custom::Thing", `${output}/Default`, {
                  "Fn::GetAtt": [nestedStackId("Tools"), `Outputs.${output}`],
                }),
              ]),
            ),
            NotAStack: custom("Custom::Thing", "NotAStack/Default", {
              "Fn::GetAtt": ["Bucket", "Outputs.Second"],
            }),
          },
          nested: {
            Tools: {
              resources: {
                A: { type: "AWS::Lambda::Function", path: "A/Resource" },
                B: { type: "AWS::Lambda::Function", path: "B/Resource" },
              },
              outputs: { First: { Value: getAtt("A") }, Second: { Value: getAtt("B") } },
            },
          },
        },
      }),
    );
    expect(result.serviceTokens).toEqual([
      "second -[invoke]-> toolsB | high | Second: Custom::Thing",
    ]);
  });

  it("merges the internals of a stack's Stages into one element and one relation each", () => {
    const stack = (more: Record<string, TestResource>) => ({
      S: {
        resources: {
          ...handler("Lr", LOG_RETENTION),
          Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
          Retention: custom("Custom::LogRetention", "Fn/LogRetention/Resource", getAtt("LrFn")),
          ...more,
        },
        fqns: FQNS,
      },
    });
    const result = run(
      stagedAssembly({
        Dev: stack({}),
        Prod: stack({ Again: custom("Custom::LogRetention", "Fn/Again/Resource", getAtt("LrFn")) }),
      }),
    );
    expect(result.internals).toEqual([
      `s.logRetention${HEX} S/${LOG_RETENTION} [AWS::IAM::Policy, AWS::IAM::Role, AWS::Lambda::Function] aws:lambda`,
    ]);
    expect(result.serviceTokens).toEqual([
      `fn -[invoke]-> logRetention${HEX} | high | Again: Custom::LogRetention | Retention: Custom::LogRetention`,
    ]);
  });

  it("computes the internals of a stack once when no accessory has to be folded again", () => {
    vi.mocked(computeInternals).mockClear();
    const result = run(assembly({ ...handler("Lr", LOG_RETENTION), Bucket: bucket }, "S", FQNS));
    expect(result.internals).toHaveLength(1);
    expect(computeInternals).toHaveBeenCalledTimes(1);
  });
});
