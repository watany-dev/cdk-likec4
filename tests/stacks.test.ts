import { describe, expect, it } from "vite-plus/test";
import { BUILD_THE_ARN } from "../src/core/infer-iam.js";
import { InputError } from "../src/core/errors.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, logicalPart } from "./helpers.js";
import type { TestResource, TestStack } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const imported = (name: string): Json => ({ "Fn::ImportValue": name });
const exported = (name: string, value: Json): Json => ({ Value: value, Export: { Name: name } });
const table = (path: string): TestResource => ({ type: "AWS::DynamoDB::Table", path });
const queue = (path: string): TestResource => ({ type: "AWS::SQS::Queue", path });
const fn = (path: string, role?: string): TestResource => ({
  type: "AWS::Lambda::Function",
  path,
  ...(role === undefined ? {} : { properties: { Role: arn(role) } }),
});

/** Function `Handler` whose role may write to `resources`. */
function handler(...resources: Json[]): Record<string, TestResource> {
  return {
    Handler: fn("Handler/Resource", "HandlerRole"),
    HandlerRole: { type: "AWS::IAM::Role", path: "Handler/ServiceRole/Resource" },
    HandlerPolicy: {
      type: "AWS::IAM::Policy",
      path: "Handler/ServiceRole/DefaultPolicy/Resource",
      properties: {
        Roles: [{ Ref: "HandlerRole" }],
        PolicyDocument: {
          Statement: [{ Effect: "Allow", Action: "dynamodb:PutItem", Resource: resources }],
        },
      },
    },
  };
}

const data: TestStack = {
  resources: { Orders: table("Orders/Resource"), Jobs: queue("Jobs/Resource") },
  outputs: {
    OrdersArn: exported("Data:OrdersArn", arn("Orders")),
    OrdersName: exported("Data:OrdersName", { Ref: "Orders" }),
    JobsArn: exported("Data:JobsArn", arn("Jobs")),
  },
};

const crossArrows = (model: string) => model.match(/^ {2}\S+ -\[\w+\]-> \S+ \{$/gm) ?? [];
const innerArrows = (model: string) => model.match(/^ {4}\S+ -\[\w+\]-> \S+ \{$/gm) ?? [];
const notInStack = (resource: Json) =>
  `IAM policy HandlerPolicy: resource ${JSON.stringify(resource)} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`;

describe("generate with several stacks", () => {
  it("writes one module per stack in stack path order with an overview and a view per stack", () => {
    const { model, warnings } = generate(
      multiStackAssembly({ Data: data, Api: { resources: handler() } }),
    );
    expect(warnings).toEqual([]);
    expect(model.match(/^ {2}\S+ = module '.*' \{$/gm)).toEqual([
      "  api = module 'Api' {",
      "  data = module 'Data' {",
    ]);
    expect(logicalPart(model)).toContain(
      "views {\n  view index {\n    include *\n    autoLayout TopBottom 90 50\n  }\n\n" +
        "  view api of api {\n    include *\n    autoLayout TopBottom 90 50\n  }\n\n" +
        "  view data of data {\n    include *\n    autoLayout TopBottom 90 50\n  }\n}\n",
    );
    expect(crossArrows(model)).toEqual([]);
  });

  it("resolves an IAM resource imported from another stack to the exporting element", () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        Data: data,
        Api: { resources: handler(imported("Data:OrdersArn"), imported("Data:JobsArn")) },
      }),
    );
    expect(warnings).toEqual([]);
    expect(crossArrows(model)).toEqual([
      "  api.handler -[write]-> data.jobs {",
      "  api.handler -[write]-> data.orders {",
    ]);
    expect(model).toContain(
      "  api.handler -[write]-> data.orders {\n    metadata {\n      via 'iam'\n" +
        "      confidence 'high'\n      evidence 'HandlerPolicy: dynamodb:PutItem'\n    }\n  }\n",
    );
  });

  it("resolves an export by Ref, and an export whose value also names pseudo parameters", () => {
    const sub = {
      "Fn::Sub": "arn:${AWS::Partition}:sqs:${AWS::Region}:${AWS::AccountId}:${Jobs.QueueName}",
    };
    const { model, warnings } = generate(
      multiStackAssembly({
        Data: { ...data, outputs: { ...data.outputs, JobsSub: exported("Data:JobsSub", sub) } },
        Api: { resources: handler(imported("Data:OrdersName"), imported("Data:JobsSub")) },
      }),
    );
    expect(warnings).toEqual([]);
    expect(crossArrows(model)).toEqual([
      "  api.handler -[write]-> data.jobs {",
      "  api.handler -[write]-> data.orders {",
    ]);
  });

  it("resolves imported event-source and integration ends, and keeps same-stack relations inside the module", () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        Data: data,
        Api: {
          resources: {
            ...handler(),
            Worker: fn("Worker/Resource"),
            Mapping: {
              type: "AWS::Lambda::EventSourceMapping",
              path: "Worker/Jobs/Resource",
              properties: {
                EventSourceArn: imported("Data:JobsArn"),
                FunctionName: { Ref: "Worker" },
              },
            },
            Rule: {
              type: "AWS::Events::Rule",
              path: "Nightly/Resource",
              properties: { Targets: [{ Arn: arn("Worker"), Id: "T" }] },
            },
          },
          outputs: { HandlerArn: exported("Api:HandlerArn", arn("Handler")) },
        },
        Front: {
          resources: {
            Http: { type: "AWS::ApiGatewayV2::Api", path: "Http/Resource" },
            Integration: {
              type: "AWS::ApiGatewayV2::Integration",
              path: "Http/Handler/Resource",
              properties: { ApiId: { Ref: "Http" }, IntegrationUri: imported("Api:HandlerArn") },
            },
          },
        },
      }),
    );
    expect(warnings).toEqual([]);
    expect(crossArrows(model)).toEqual([
      "  data.jobs -[trigger]-> api.worker {",
      "  front.http -[route]-> api.handler {",
    ]);
    expect(innerArrows(model)).toEqual(["    nightly -[trigger]-> worker {"]);
  });

  it("resolves a logical id only within its own stack", () => {
    const { model } = generate(
      multiStackAssembly({
        Api: {
          resources: { ...handler(arn("Orders"), imported("Data:OrdersArn")), Orders: table("T") },
        },
        Data: data,
      }),
    );
    expect(innerArrows(model)).toEqual(["    handler -[write]-> t {"]);
    expect(crossArrows(model)).toEqual(["  api.handler -[write]-> data.orders {"]);
  });

  it("warns and draws nothing for imports that no stack, or more than one export, names", () => {
    const resources = [
      imported("Nope"),
      imported("Twice"),
      imported("Data:Dup"),
      imported("Data:Literal"),
      imported("Data:Both"),
      imported("Data:Role"),
      { "Fn::ImportValue": { "Fn::Sub": "${Env}-orders" } },
    ];
    const { model, warnings } = generate(
      multiStackAssembly({
        Data: {
          resources: { ...data.resources, Loose: { type: "AWS::IAM::Role", path: "Loose" } },
          outputs: {
            Twice: exported("Twice", arn("Orders")),
            Dup1: exported("Data:Dup", arn("Orders")),
            Dup2: exported("Data:Dup", arn("Orders")),
            Literal: exported("Data:Literal", "arn:aws:sqs:us-east-1:123456789012:jobs"),
            Both: exported("Data:Both", { "Fn::Join": [",", [arn("Orders"), arn("Jobs")]] }),
            Role: exported("Data:Role", arn("Loose")),
          },
        },
        Other: {
          resources: { Orders: table("Orders/Resource") },
          outputs: { Twice: exported("Twice", arn("Orders")) },
        },
        Api: {
          resources: {
            ...handler(...resources),
            Mapping: {
              type: "AWS::Lambda::EventSourceMapping",
              path: "Handler/Jobs/Resource",
              properties: { EventSourceArn: imported("Twice"), FunctionName: { Ref: "Handler" } },
            },
          },
        },
      }),
    );
    expect(crossArrows(model)).toEqual([]);
    expect(innerArrows(model)).toEqual([]);
    expect(warnings).toEqual(
      [
        ...resources.map(notInStack),
        "Event source Mapping (AWS::Lambda::EventSourceMapping): EventSourceArn is not in this stack; no relation inferred.",
      ].sort(),
    );
  });

  it("keeps principal roles local: a policy on a role imported from another stack infers nothing", () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        Data: {
          resources: {
            ...data.resources,
            Worker: fn("Worker/Resource", "WorkerRole"),
            WorkerRole: { type: "AWS::IAM::Role", path: "Worker/ServiceRole/Resource" },
          },
          outputs: { ...data.outputs, WorkerRole: exported("Data:WorkerRole", arn("WorkerRole")) },
        },
        Api: {
          resources: {
            Table: table("Table/Resource"),
            Policy: {
              type: "AWS::IAM::Policy",
              path: "Policy/Resource",
              properties: {
                Roles: [{ "Fn::Select": [1, { "Fn::Split": ["/", imported("Data:WorkerRole")] }] }],
                PolicyDocument: {
                  Statement: [
                    { Effect: "Allow", Action: "dynamodb:PutItem", Resource: arn("Table") },
                  ],
                },
              },
            },
          },
        },
      }),
    );
    expect(crossArrows(model)).toEqual([]);
    expect(warnings).toEqual([
      "IAM policy Policy: no element in this stack uses its roles; no relation inferred.",
    ]);
  });

  it("stops on stacks whose module ids collide", () => {
    const run = () =>
      generate(
        multiStackAssembly({ Api: { resources: handler() }, API: { resources: handler() } }),
      );
    expect(run).toThrow(InputError);
    expect(run).toThrow(/^Stacks API and Api both normalize to the LikeC4 module id api\./);
  });

  it("stops on a nested stack whose template no stack names", () => {
    const input = multiStackAssembly({ Api: { resources: handler() }, Data: data });
    const tree = input.files["tree.json"] as unknown as {
      tree: { children: { Data: { children: Record<string, Json> } } };
    };
    tree.tree.children.Data.children.Inner = {
      id: "Inner",
      path: "Data/Inner",
      constructInfo: { fqn: "aws-cdk-lib.NestedStack" },
    };
    expect(() => generate(input)).toThrow(
      /^Stack Data contains the nested stack Data\/Inner, but no template names its template file in aws:asset:path metadata\.\nFix: .*enable-asset-metadata/,
    );
  });

  it("draws a stack without Resources, as cdk synth writes one without analytics, as an empty module", () => {
    const input = multiStackAssembly({ S: { resources: { Q: queue("Q/Resource") } }, Empty: data });
    const template = (content: Json) =>
      generate({ ...input, files: { ...input.files, "Empty.template.json": content } }).model;
    const empty = template({ Parameters: { BootstrapVersion: { Type: "String" } } });
    expect(empty).toContain("q = queue 'Q'");
    expect(empty).toContain("empty = module 'Empty'");
    expect(empty).toBe(template({ Resources: {} }));
  });
});
