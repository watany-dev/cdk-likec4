import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import { isJsonObject } from "../src/core/ir.js";
import type { Json } from "../src/core/ir.js";
import { must } from "../src/core/must.js";
import { allow, att, out, ref, res } from "./drawn.js";
import { logicalPart, multiStackAssembly, stagedAssembly } from "./helpers.js";
import type { TestResource, TestStack } from "./helpers.js";

/** One stack with resources of every inference that follows references across templates. */
const APP: Record<string, TestResource> = {
  Bucket: res("AWS::S3::Bucket", "Bucket/Resource", { BucketName: "named-bucket" }),
  Queue: res("AWS::SQS::Queue", "Queue/Resource"),
  Topic: res("AWS::SNS::Topic", "Topic/Resource"),
  Sub: res("AWS::SNS::Subscription", "Sub/Resource", {
    TopicArn: ref("Topic"),
    Protocol: "sqs",
    Endpoint: att("Queue"),
  }),
  Role: res("AWS::IAM::Role", "Role/Resource", {
    ManagedPolicyArns: [ref("Managed")],
    Policies: [
      {
        PolicyName: "in",
        PolicyDocument: allow(["sqs:ReceiveMessage", "sqs:DeleteMessage"], att("Queue")),
      },
    ],
  }),
  Managed: res("AWS::IAM::ManagedPolicy", "Managed/Resource", {
    PolicyDocument: allow("s3:GetObject", {
      "Fn::Join": ["", [att("Bucket"), "/", ref("Topic"), "/*"]],
    }),
  }),
  Policy: res("AWS::IAM::Policy", "Policy/Resource", {
    Roles: [ref("Role"), ref("Unused")],
    PolicyDocument: allow("s3:PutObject", { "Fn::Sub": "${Store.Arn}/*" }),
  }),
  ByName: res("AWS::IAM::Policy", "ByName/Resource", {
    Roles: [ref("Role")],
    PolicyDocument: allow("s3:DeleteObject", {
      "Fn::Sub": "arn:${AWS::Partition}:s3:::named-bucket/*",
    }),
  }),
  Unused: res("AWS::IAM::Role", "Unused/Resource"),
  UnusedPolicy: res("AWS::IAM::Policy", "UnusedPolicy/Resource", {
    Roles: [ref("Unused")],
    PolicyDocument: allow("sqs:SendMessage", att("Queue")),
  }),
  Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
  Mapping: res("AWS::Lambda::EventSourceMapping", "Mapping/Resource", {
    EventSourceArn: att("Queue"),
    FunctionName: ref("Fn"),
  }),
  Pipe: res("AWS::CodePipeline::Pipeline", "Pipe/Resource", {
    ArtifactStore: { Type: "S3", Location: ref("Store") },
    Stages: [
      {
        Actions: [
          {
            ActionTypeId: { Category: "Deploy", Provider: "CodeDeployToECS" },
            Configuration: { DeploymentGroupName: ref("Group") },
          },
        ],
      },
    ],
  }),
  Store: res("AWS::S3::Bucket", "Pipe/ArtifactsBucket/Resource"),
  Group: res("AWS::CodeDeploy::DeploymentGroup", "Group/Resource", {
    ECSServices: [{ ServiceName: att("Service", "Name") }],
  }),
  Service: res("AWS::ECS::Service", "Service/Resource", { TaskDefinition: ref("Task") }),
  Task: res("AWS::ECS::TaskDefinition", "Task/Resource", { TaskRoleArn: att("Role") }),
  Rule: res("AWS::Events::Rule", "Rule/Resource", {
    Targets: [
      {
        Arn: "arn:aws:ecs:us-east-1:111111111111:cluster/c",
        EcsParameters: {
          TaskDefinitionArn: ref("Task"),
          NetworkConfiguration: { AwsVpcConfiguration: { SecurityGroups: [att("Sg", "GroupId")] } },
        },
      },
    ],
  }),
  Sg: res("AWS::EC2::SecurityGroup", "Sg/Resource", { VpcId: ref("Vpc") }),
  Vpc: res("AWS::EC2::VPC", "Vpc/Resource"),
  Subnet: res("AWS::EC2::Subnet", "Vpc/Subnet/Subnet", { VpcId: ref("Vpc") }),
  Table: res("AWS::EC2::RouteTable", "Vpc/Subnet/RouteTable", { VpcId: ref("Vpc") }),
  Association: res("AWS::EC2::SubnetRouteTableAssociation", "Vpc/Subnet/Association", {
    RouteTableId: ref("Table"),
    SubnetId: ref("Subnet"),
  }),
  Route: res("AWS::EC2::Route", "Vpc/Subnet/DefaultRoute", {
    RouteTableId: ref("Table"),
    DestinationCidrBlock: "0.0.0.0/0",
    TransitGatewayId: "tgw-1",
  }),
  Balancer: res("AWS::ElasticLoadBalancingV2::LoadBalancer", "Balancer/Resource", {
    Subnets: [ref("Subnet")],
    SecurityGroups: [att("Sg", "GroupId")],
  }),
  Edge: res("AWS::CloudFront::Function", "Edge/Resource"),
  Cdn: res("AWS::CloudFront::Distribution", "Cdn/Resource", {
    DistributionConfig: {
      DefaultCacheBehavior: {
        FunctionAssociations: [{ FunctionARN: att("Edge", "FunctionARN") }],
      },
    },
  }),
};

/** The home of each resource of `APP`: a nested stack, or `""` for the parent stack itself. */
type Homes = Readonly<Record<string, string>>;

/** `APP` in one template, each resource at the construct path that its home gives it. */
const inOneTemplate = (homes: Homes): Record<string, TestResource> =>
  Object.fromEntries(
    Object.entries(APP).map(([id, resource]) => [
      id,
      { ...resource, path: [homes[id], resource.path].filter((part) => part !== "").join("/") },
    ]),
  );

/**
 * `APP` with each resource in the template of its home, and each reference between two templates
 * passed on as CDK does: an output of the nested stack that holds the resource, then a parameter of
 * the nested stack that names it.
 */
function inNestedStacks(homes: Homes): TestStack {
  const parameters: Record<string, Record<string, Json>> = {};
  const outputs: Record<string, Record<string, Json>> = {};
  const resources: Record<string, Record<string, TestResource>> = { "": {} };
  const across = (home: string, id: string, reference: Json): Json => {
    const target = must(homes[id]);
    if (home === target) return reference;
    const name = `${id}${isJsonObject(reference) && "Ref" in reference ? "Ref" : "Att"}`;
    if (target !== "") (outputs[target] ??= {})[name] = { Value: reference };
    const inParent = target === "" ? reference : out(target, name);
    if (home === "") return inParent;
    (parameters[home] ??= {})[name] = inParent;
    return ref(name);
  };
  const rewrite = (home: string, value: Json): Json => {
    if (Array.isArray(value)) return value.map((each) => rewrite(home, each));
    if (!isJsonObject(value)) return value;
    const { Ref, "Fn::GetAtt": attribute, "Fn::Sub": template } = value;
    if (typeof Ref === "string") return across(home, Ref, value);
    if (Array.isArray(attribute) && typeof attribute[0] === "string")
      return across(home, attribute[0], value);
    if (typeof template === "string")
      return {
        "Fn::Sub": [
          template.replaceAll(".Arn}", "}"),
          Object.fromEntries(
            [...template.matchAll(/\$\{(\w+)\.Arn\}/g)].map(([, id]) => [
              id,
              across(home, String(id), att(String(id))),
            ]),
          ),
        ],
      };
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, rewrite(home, inner)]),
    );
  };
  for (const [id, { type, path, properties }] of Object.entries(APP)) {
    const home = must(homes[id]);
    (resources[home] ??= {})[id] = {
      type,
      path: must(path),
      properties: Object.fromEntries(
        Object.entries(properties ?? {}).map(([key, value]) => [key, rewrite(home, value)]),
      ),
    };
  }
  return {
    resources: must(resources[""]),
    nested: Object.fromEntries(
      Object.entries(resources)
        .filter(([home]) => home !== "")
        .map(([home, held]) => [
          home,
          { resources: held, parameters: parameters[home] ?? {}, outputs: outputs[home] ?? {} },
        ]),
    ),
  };
}

const homesArb = fc.record(
  Object.fromEntries(Object.keys(APP).map((id) => [id, fc.constantFrom("", "N1", "N2")])),
);

/** Resources that no other names, and whose absence from a Stage adds no relation or frame to it. */
const LEAVES = ["Policy", "ByName", "UnusedPolicy", "Sub", "Rule"];

describe("resources split at random", () => {
  it("INV-22: a stack draws and warns byte for byte the same however its resources are split into nested stacks", async () => {
    await fc.assert(
      fc.property(homesArb, (homes) => {
        expect(generate(multiStackAssembly({ S: inNestedStacks(homes) }))).toEqual(
          generate(multiStackAssembly({ S: { resources: inOneTemplate(homes) } })),
        );
      }),
    );
  });

  it("INV-21: Stages that each hold some of a stack's resources draw and warn byte for byte as one stack with all of them", async () => {
    const without = (ids: readonly string[]) =>
      Object.fromEntries(Object.entries(APP).filter(([id]) => !ids.includes(id)));
    await fc.assert(
      fc.property(fc.subarray(LEAVES), fc.subarray(LEAVES), (one, other) => {
        const merged = (input: GenerateInput) => {
          const { model, warnings } = generate(input);
          return { model: logicalPart(model), warnings };
        };
        expect(
          merged(
            stagedAssembly({
              Dev: { S: { resources: without(one) } },
              Prod: { S: { resources: without(other.filter((id) => !one.includes(id))) } },
            }),
          ),
        ).toEqual(merged(multiStackAssembly({ S: { resources: APP } })));
      }),
    );
  });
});
