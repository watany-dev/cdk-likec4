import { BUILD_THE_ARN } from "../src/core/infer-iam.js";
import { describe, expect, it } from "vite-plus/test";
import { missingFiles } from "../src/core/assembly.js";
import { parseConfig } from "../src/core/config.js";
import { InputError } from "../src/core/errors.js";
import { explainAssembly, generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, nestedStackId, stagedAssembly, logicalPart } from "./helpers.js";
import type { TestNestedStack, TestResource, TestStack } from "./helpers.js";
import { att, out, ref, res } from "./drawn.js";
import { relations } from "./relations.js";

const queue = (path = "Q/Resource"): TestStack["resources"] => ({
  Q: { type: "AWS::SQS::Queue", path },
});

describe("Stages", () => {
  it("merges a stack across Stages into one module without the Stage in ids and cdkPath", () => {
    const { model } = generate(
      stagedAssembly({
        Dev: { Api: { resources: queue() } },
        Prod: {
          Api: {
            resources: { ...queue(), T: { type: "AWS::DynamoDB::Table", path: "T/Resource" } },
          },
        },
      }),
    );
    expect(model).toContain("  api = module 'Api' {");
    expect(model).toContain("        cdkPath 'Api/Q'");
    expect(model).toContain("        cdkPath 'Api/T'");
    expect(logicalPart(model)).not.toContain("Dev");
    expect(logicalPart(model)).not.toContain("Prod");
  });
  it("names two constructs that normalize to one id in path order whichever Stage adds them", () => {
    const dash = { type: "AWS::SNS::Topic", path: "A-b/Resource" };
    const slash = { type: "AWS::SQS::Queue", path: "A/b/Resource" };
    const both = { Slash: slash, Dash: dash };
    for (const [dev, prod] of [
      [{ Slash: slash }, both],
      [{ Dash: dash }, both],
    ] as const) {
      expect(() =>
        generate(
          stagedAssembly({ Dev: { Api: { resources: dev } }, Prod: { Api: { resources: prod } } }),
        ),
      ).toThrow(/^Constructs Api\/A-b and Api\/A\/b both normalize to the LikeC4 id aB\./);
    }
  });
  it("stops when Stages make one logical element different kinds or icons", () => {
    // SQS queue and SNS topic differ in both; an event bus is a topic with the EventBridge icon,
    // which an event rule shares.
    for (const [dev, prod] of [
      ["AWS::SQS::Queue", "AWS::SNS::Topic"],
      ["AWS::Events::EventBus", "AWS::SNS::Topic"],
      ["AWS::Events::EventBus", "AWS::Events::Rule"],
    ] as const) {
      const run = () =>
        generate(
          stagedAssembly({
            Dev: { Api: { resources: { X: { type: dev, path: "X/Resource" } } } },
            Prod: { Api: { resources: { X: { type: prod, path: "X/Resource" } } } },
          }),
        );
      expect(run).toThrow(InputError);
      expect(run).toThrow(
        /^Constructs Dev\/Api\/X and Prod\/Api\/X are one element of the logical model, but their primary resources give different kinds or icons\.\nFix: Give the construct the same primary resource type/,
      );
    }
  });
  it("names the first Stage's construct when a later Stage changes a logical element's kind", () => {
    const api = (type: string) => ({ Api: { resources: { X: { type, path: "X/Resource" } } } });
    expect(() =>
      generate(
        stagedAssembly({
          Dev: api("AWS::SQS::Queue"),
          Prod: api("AWS::SQS::Queue"),
          Test: api("AWS::SNS::Topic"),
        }),
      ),
    ).toThrow(/^Constructs Dev\/Api\/X and Test\/Api\/X are one element of the logical model/);
  });
  it("lists a logical element's CloudFormation types over every Stage, sorted", () => {
    const alarm = { type: "AWS::CloudWatch::Alarm", path: "Q/Alarm/Resource" };
    const { model } = generate(
      stagedAssembly({
        Dev: { Api: { resources: queue() } },
        Prod: { Api: { resources: { ...queue(), A: alarm } } },
      }),
    );
    expect(model).toContain("        cfnTypes 'AWS::CloudWatch::Alarm, AWS::SQS::Queue'\n");
  });
  it("orders modules by logical stack path, whichever Stage holds the stack", () => {
    const { model } = generate(
      stagedAssembly({ "": { Beta: { resources: queue() } }, A: { Zeta: { resources: queue() } } }),
    );
    expect(model.indexOf("  beta = module 'Beta' {")).toBeGreaterThan(-1);
    expect(model.indexOf("  beta = module 'Beta' {")).toBeLessThan(
      model.indexOf("  zeta = module 'Zeta' {"),
    );
  });
  it("drops a relation that only links one logical element to itself across Stages", () => {
    const { files } = stagedAssembly({
      Dev: {
        Api: {
          resources: queue(),
          outputs: { O: { Value: { Ref: "Q" }, Export: { Name: "dev-q" } } },
        },
      },
      Prod: {
        Api: {
          resources: {
            ...queue(),
            S: {
              type: "AWS::SNS::Subscription",
              path: "Q/Sub/Resource",
              properties: { TopicArn: { "Fn::ImportValue": "dev-q" }, Endpoint: { Ref: "Q" } },
            },
          },
        },
      },
    });
    const { model } = generate({ files });
    expect(model).not.toContain("-[");
  });
  it("resolves an export name that every Stage defines within the importing Stage", () => {
    const stage = {
      Data: {
        resources: queue(),
        outputs: { O: { Value: { "Fn::GetAtt": ["Q", "Arn"] }, Export: { Name: "QueueArn" } } },
      },
      Api: {
        resources: {
          Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
          M: {
            type: "AWS::Lambda::EventSourceMapping",
            path: "Fn/M/Resource",
            properties: {
              FunctionName: { Ref: "Fn" },
              EventSourceArn: { "Fn::ImportValue": "QueueArn" },
            },
          },
        },
      },
    };
    const result = generate(stagedAssembly({ Dev: stage, Prod: stage }));
    expect(result.warnings).toEqual([]);
    expect(result.model).toContain("  data.q -[trigger]-> api.fn {");
  });
  describe("an export name that the importing Stage does not define", () => {
    const data: TestStack = {
      resources: queue(),
      outputs: { O: { Value: { "Fn::GetAtt": ["Q", "Arn"] }, Export: { Name: "QueueArn" } } },
    };
    const api: TestStack = {
      resources: {
        Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
        M: {
          type: "AWS::Lambda::EventSourceMapping",
          path: "Fn/M/Resource",
          properties: {
            FunctionName: { Ref: "Fn" },
            EventSourceArn: { "Fn::ImportValue": "QueueArn" },
          },
        },
      },
    };
    const unresolved =
      "Event source M (AWS::Lambda::EventSourceMapping): EventSourceArn is not in this stack; no relation inferred.";
    it("resolves to the one export of that name in the assembly", () => {
      const result = generate(stagedAssembly({ Shared: { Data: data }, Dev: { Api: api } }));
      expect(result.warnings).toEqual([]);
      expect(result.model).toContain("  data.q -[trigger]-> api.fn {");
    });
    it("stays unresolved when two Stages in the assembly define it", () => {
      const result = generate(
        stagedAssembly({ Dev: { Data: data }, Prod: { Data: data }, Ops: { Api: api } }),
      );
      expect(result.warnings).toEqual([unresolved]);
      expect(result.model).not.toContain("-[trigger]->");
    });
  });
  it("resolves a logical id in its own template even when an export's name is part of it", () => {
    const handler = "OrderProcessorFunction1A2B3C4D";
    const api: TestStack = {
      resources: {
        [handler]: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
        Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
        M: {
          type: "AWS::Lambda::EventSourceMapping",
          path: "Fn/M/Resource",
          properties: {
            FunctionName: { Ref: handler },
            EventSourceArn: { "Fn::GetAtt": ["Q", "Arn"] },
          },
        },
      },
    };
    const exported = (names: readonly string[]): TestStack => ({
      resources: queue(),
      outputs: Object.fromEntries(
        names.map((name, index) => [
          `O${index}`,
          { Value: { "Fn::GetAtt": ["Q", "Arn"] }, Export: { Name: name } },
        ]),
      ),
    });
    const suffixes = Array.from({ length: handler.length - 1 }, (_, index) =>
      handler.slice(index + 1),
    );
    const result = generate(multiStackAssembly({ Api: api, Data: exported(suffixes) }));
    expect(result).toEqual(generate(multiStackAssembly({ Api: api, Data: exported([]) })));
    expect(result.model).toContain("    q -[trigger]-> fn {");
  });
  it("asks for nothing but manifest.json before it has it", () => {
    expect(missingFiles({})).toEqual(["manifest.json"]);
  });
});

describe("nested stacks", () => {
  it("leaves a child Stack's nested stacks to that Stack", () => {
    const { model } = generate(
      multiStackAssembly({
        Parent: { resources: queue(), fqns: { Child: "aws-cdk-lib.Stack" } },
        "Parent/Child": { resources: {}, nested: { N: { resources: queue() } } },
      }),
    );
    expect(model).toContain("        cdkPath 'Parent/Child/N/Q'");
  });
  it("stops with an InputError instead of looping on circular references", () => {
    const join = (...values: Json[]): Json => ({ "Fn::Join": ["", values] });
    const nestedLoop = multiStackAssembly({
      S: {
        resources: { B: { type: "AWS::S3::Bucket", path: "B/Resource" } },
        nested: {
          N: {
            parameters: {
              P: join({ Ref: "B" }, { "Fn::GetAtt": [nestedStackId("N"), "Outputs.O"] }),
            },
            resources: queue(),
            outputs: { O: { Value: join({ Ref: "P" }, { Ref: "Q" }) } },
          },
        },
      },
    });
    const exportLoop = multiStackAssembly({
      A: {
        resources: queue(),
        outputs: {
          X: { Value: join({ Ref: "Q" }, { "Fn::ImportValue": "y" }), Export: { Name: "x" } },
        },
      },
      B: {
        resources: queue(),
        outputs: {
          Y: { Value: join({ Ref: "Q" }, { "Fn::ImportValue": "x" }), Export: { Name: "y" } },
        },
      },
    });
    for (const input of [nestedLoop, exportLoop])
      expect(() => generate(input)).toThrow(
        /^Parameters, Outputs or exports reference each other in a cycle\.\nFix: Re-run `cdk synth`/,
      );
  });
  it("stops on circular references whose values never change, which resolve to nothing", () => {
    // P = N.Outputs.O and O = Ref P; x = ImportValue y and y = ImportValue x.
    const nestedLoop = multiStackAssembly({
      S: {
        resources: { B: { type: "AWS::S3::Bucket", path: "B/Resource" } },
        nested: {
          N: {
            parameters: { P: { "Fn::GetAtt": [nestedStackId("N"), "Outputs.O"] } },
            resources: queue(),
            outputs: { O: { Value: { Ref: "P" } } },
          },
        },
      },
    });
    const exportLoop = multiStackAssembly({
      A: {
        resources: queue(),
        outputs: { X: { Value: { "Fn::ImportValue": "y" }, Export: { Name: "x" } } },
      },
      B: {
        resources: queue(),
        outputs: { Y: { Value: { "Fn::ImportValue": "x" }, Export: { Name: "y" } } },
      },
    });
    for (const input of [nestedLoop, exportLoop])
      expect(() => generate(input)).toThrow(
        /^Parameters, Outputs or exports reference each other in a cycle\.\nFix: Re-run `cdk synth`/,
      );
  });
  const nested = (overrides: Partial<TestNestedStack> = {}): TestStack => ({
    resources: {},
    nested: { Inner: { resources: queue(), ...overrides } },
  });
  it("puts a nested stack's resources in the parent's module and drops its stack resource", () => {
    const { model } = generate(multiStackAssembly({ S: nested() }));
    expect(model).toContain(
      "    innerQ = queue 'Q' {\n      #generated\n      description 'Inner'\n",
    );
    expect(model).not.toContain("AWS::CloudFormation::Stack");
  });
  it("reads a NestedStack subclass, which tree.json gives its own fqn, like a NestedStack", () => {
    const subclass = nested({ fqn: "aws-cdk-lib.aws_eks.KubectlProvider" });
    expect(generate(multiStackAssembly({ S: subclass }))).toEqual(
      generate(multiStackAssembly({ S: nested() })),
    );
  });
  it("draws a custom_resources.Provider in a NestedStack subclass as in its parent's template", () => {
    const PROVIDER = "aws-cdk-lib.custom_resources.Provider";
    const provider = (prefix: string): TestStack["resources"] => ({
      OnEvent: { type: "AWS::Lambda::Function", path: `${prefix}Handler/Resource` },
      Framework: {
        type: "AWS::Lambda::Function",
        path: `${prefix}Provider/framework-onEvent/Resource`,
      },
    });
    const seed = (serviceToken: Json): TestStack["resources"] => ({
      Seed: {
        type: "Custom::Seed",
        path: "Seed/Default",
        properties: { ServiceToken: serviceToken },
      },
    });
    const inNested: TestStack = {
      resources: seed({ "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.Token"] }),
      nested: {
        Inner: {
          fqn: "lib.ProviderStack",
          resources: provider(""),
          fqns: { Provider: PROVIDER },
          outputs: { Token: { Value: { "Fn::GetAtt": ["Framework", "Arn"] } } },
        },
      },
    };
    const flat: TestStack = {
      resources: { ...seed({ "Fn::GetAtt": ["Framework", "Arn"] }), ...provider("Inner/") },
      fqns: { "Inner/Provider": PROVIDER },
    };
    const result = generate(multiStackAssembly({ S: inNested }));
    expect(result).toEqual(generate(multiStackAssembly({ S: flat })));
    expect(result.model).toContain("        cdkPath 'S/Inner/Provider'");
  });
  it("folds an accessory into its owner within each template, even where logical ids repeat", () => {
    const topic = (prefix: string): TestStack["resources"] => ({
      T: { type: "AWS::SNS::Topic", path: `${prefix}Topic/Resource` },
      Sub: {
        type: "AWS::SNS::Subscription",
        path: `${prefix}Sub/Resource`,
        properties: { TopicArn: { Ref: "T" }, Protocol: "email" },
      },
    });
    const stack = { resources: topic(""), nested: { Inner: { resources: topic("") } } };
    const { model } = generate(stagedAssembly({ Dev: { S: stack }, Prod: { S: stack } }));
    expect(model).not.toContain("= resource 'Sub'");
    expect(model.match(/cfnTypes 'AWS::SNS::Subscription, AWS::SNS::Topic'/g)).toHaveLength(2);
    expect(model).toContain("        cdkPath 'S/Inner/Topic'");
  });
  it("resolves each template's references to its own resources where logical ids repeat", () => {
    const alarmed: TestStack["resources"] = {
      T: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
      A: {
        type: "AWS::CloudWatch::Alarm",
        path: "Alarm/Resource",
        properties: { AlarmActions: [{ Ref: "T" }] },
      },
    };
    const { model } = generate(
      multiStackAssembly({ S: { resources: alarmed, nested: { Inner: { resources: alarmed } } } }),
    );
    expect(model).toContain("    alarm -[trigger]-> topic {");
    expect(model).toContain("    innerAlarm -[trigger]-> innerTopic {");
    expect(model.match(/-\[trigger\]->/g)).toHaveLength(2);
  });
  it("counts a hidden nested stack as a user only in its parent's template", () => {
    const kubectl = "@aws-cdk--aws-eks.KubectlProvider";
    const { model } = generate(
      multiStackAssembly({
        S: {
          resources: {},
          nested: {
            [kubectl]: {
              fqn: "aws-cdk-lib.aws_eks.KubectlProvider",
              resources: { Handler: { type: "AWS::Lambda::Function", path: "Handler/Resource" } },
            },
            Svc: {
              resources: {
                Layer: { type: "AWS::Lambda::LayerVersion", path: "Layer/Resource" },
                [nestedStackId(kubectl)]: {
                  type: "AWS::Lambda::Function",
                  path: "Fn/Resource",
                  properties: { Layers: [{ Ref: "Layer" }] },
                },
              },
            },
          },
        },
      }),
    );
    expect(model).toContain("    svcLayer = function 'Layer' {");
  });
  it("draws property references across nested stacks and merges them across Stages", () => {
    const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
    const stack: TestStack = {
      resources: {
        Key: { type: "AWS::KMS::Key", path: "Key/Resource" },
        Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
      },
      nested: {
        Inner: {
          parameters: { KeyArn: arn("Key"), TopicRef: { Ref: "Topic" } },
          resources: {
            Q: {
              type: "AWS::SQS::Queue",
              path: "Q/Resource",
              properties: { KmsMasterKeyId: { Ref: "KeyArn" } },
            },
            A: {
              type: "AWS::CloudWatch::Alarm",
              path: "A/Resource",
              properties: { AlarmActions: [{ Ref: "TopicRef" }] },
            },
          },
        },
      },
    };
    const result = generate(stagedAssembly({ Dev: { S: stack }, Prod: { S: stack } }));
    expect(result.warnings).toEqual([]);
    expect(result.model).toContain("    innerQ -[uses]-> key {");
    expect(result.model).toContain("    innerA -[trigger]-> topic {");
    expect(result.model.match(/-\[uses\]->/g)).toHaveLength(1);
  });
  it("leaves an unresolved parameter as a reference out of the stack", () => {
    const input = multiStackAssembly({
      S: {
        resources: {},
        nested: {
          Inner: {
            parameters: { QueueArn: "arn:aws:sqs:literal" },
            resources: {
              ...queue(),
              Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
              M: {
                type: "AWS::Lambda::EventSourceMapping",
                path: "Fn/M/Resource",
                properties: { FunctionName: { Ref: "Fn" }, EventSourceArn: { Ref: "QueueArn" } },
              },
            },
          },
        },
      },
    });
    expect(generate(input).warnings).toEqual([
      "Event source M (AWS::Lambda::EventSourceMapping): EventSourceArn is not in this stack; no relation inferred.",
    ]);
  });
  it("warns about an IAM grant on a parameter that names no element", () => {
    const input = multiStackAssembly({
      S: {
        resources: {},
        nested: {
          Inner: {
            parameters: { QueueArn: "arn:aws:sqs:literal" },
            resources: {
              Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
              Role: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
              Policy: {
                type: "AWS::IAM::Policy",
                path: "Fn/ServiceRole/DefaultPolicy/Resource",
                properties: {
                  Roles: [{ Ref: "Role" }],
                  PolicyDocument: {
                    Statement: [
                      { Effect: "Allow", Action: "sqs:SendMessage", Resource: { Ref: "QueueArn" } },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(generate(input).warnings).toEqual([
      `IAM policy Policy: resource {"Ref":"QueueArn"} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
  });
  it("draws a security group that the parent passes only to a nested stack that is drawn", () => {
    const instance = (path: string) => ({
      type: "AWS::EC2::Instance",
      path,
      properties: { SecurityGroupIds: [{ Ref: "SgId" }] },
    });
    const { model, warnings } = generate(
      multiStackAssembly({
        S: {
          resources: { Sg: { type: "AWS::EC2::SecurityGroup", path: "AppSg/Resource" } },
          nested: {
            Inner: {
              parameters: { SgId: { "Fn::GetAtt": ["Sg", "GroupId"] } },
              resources: { A: instance("A/Resource"), B: instance("B/Resource") },
            },
          },
        },
      }),
    );
    expect(warnings).toEqual([]);
    expect(model).toContain("    appSg = security 'AppSg' {");
    expect(model).toContain("    innerA -[uses]-> appSg {");
    expect(model).toContain("    innerB -[uses]-> appSg {");
  });
  it("stops on a nested template whose stack resource is not a NestedStack's", () => {
    const input = multiStackAssembly({ S: nested() });
    const files = input.files as Record<string, Json>;
    const template = files["S.template.json"] as {
      Resources: Record<string, { Metadata: Record<string, Json> }>;
    };
    const resource = template.Resources[nestedStackId("Inner")] as {
      Metadata: Record<string, Json>;
    };
    resource.Metadata["aws:cdk:path"] = "S/Inner.NestedStack";
    const tree = files["tree.json"] as {
      tree: { children: { S: { children: Record<string, Json> } } };
    };
    tree.tree.children.S.children["Inner.NestedStack"] = {
      id: "Inner.NestedStack",
      path: "S/Inner.NestedStack",
    };
    expect(() => generate(input)).toThrow(
      /^S\.template\.json resource InnerNestedStackResource names the nested template S\.template\.Inner\.nested\.json, but tree\.json has no NestedStack construct for it\.\nFix: /,
    );
  });
  it("stops on a nested template whose stack resource sits below a NestedStack's or beside a plain construct", () => {
    const stops = (edit: (files: Record<string, Json>, tree: Record<string, Json>) => void) => {
      const input = multiStackAssembly({ S: nested() });
      const files = input.files as Record<string, Json>;
      const tree = files["tree.json"] as {
        tree: { children: { S: { children: Record<string, Json> } } };
      };
      edit(files, tree.tree.children.S.children);
      expect(() => generate(input)).toThrow(
        /^S\.template\.json resource InnerNestedStackResource names the nested template S\.template\.Inner\.nested\.json, but tree\.json has no NestedStack construct for it\.\nFix: /,
      );
    };
    stops((files, children) => {
      const template = files["S.template.json"] as {
        Resources: Record<string, { Metadata: Record<string, Json> }>;
      };
      const below = "S/Inner.NestedStack/Inner.NestedStackResource/Default";
      (template.Resources[nestedStackId("Inner")] as { Metadata: Record<string, Json> }).Metadata[
        "aws:cdk:path"
      ] = below;
      const holder = children["Inner.NestedStack"] as {
        children: Record<string, { children: Record<string, Json> }>;
      };
      (
        holder.children["Inner.NestedStackResource"] as { children: Record<string, Json> }
      ).children = { Default: { id: "Default", path: below } };
    });
    stops((_, children) => {
      const inner = children.Inner as { constructInfo: { fqn: string } };
      inner.constructInfo.fqn = "constructs.Construct";
      const holder = children["Inner.NestedStack"] as {
        children: Record<string, { attributes: Record<string, string> }>;
      };
      (
        holder.children["Inner.NestedStackResource"] as { attributes: Record<string, string> }
      ).attributes["aws:cdk:cloudformation:type"] = "AWS::SQS::Queue";
    });
  });
  it("stops on a NestedStack subclass whose template no stack names", () => {
    const input = multiStackAssembly({ S: { resources: queue() } });
    const tree = input.files["tree.json"] as unknown as {
      tree: { children: { S: { children: Record<string, Json> } } };
    };
    const holder = (type: string, id = "Inner.NestedStackResource"): Json => ({
      id: "Inner.NestedStack",
      path: "S/Inner.NestedStack",
      children: {
        [id]: {
          id,
          path: `S/Inner.NestedStack/${id}`,
          attributes: { "aws:cdk:cloudformation:type": type },
        },
      },
    });
    tree.tree.children.S.children.Inner = { id: "Inner", path: "S/Inner", children: {} };
    tree.tree.children.S.children["Inner.NestedStack"] = holder("AWS::SQS::Queue");
    expect(() => generate(input)).not.toThrow();
    tree.tree.children.S.children["Inner.NestedStack"] = holder(
      "AWS::CloudFormation::Stack",
      "Other.NestedStackResource",
    );
    expect(() => generate(input)).not.toThrow();
    tree.tree.children.S.children["Inner.NestedStack"] = holder("AWS::CloudFormation::Stack");
    expect(() => generate(input)).toThrow(
      /^Stack S contains the nested stack S\/Inner, but no template names its template file in aws:asset:path metadata\.\nFix: /,
    );
  });
  it("stops on a nested resource outside its nested stack", () => {
    const input = multiStackAssembly({
      S: { resources: queue("Q/Resource"), nested: { Inner: { resources: {} } } },
    });
    const files = input.files as Record<string, Json>;
    files["S.template.Inner.nested.json"] = {
      Resources: { X: { Type: "AWS::SNS::Topic", Metadata: { "aws:cdk:path": "S/Q/Resource" } } },
    };
    expect(() => generate(input)).toThrow(
      /^S\.template\.Inner\.nested\.json resource X has aws:cdk:path S\/Q\/Resource, which is not a construct of stack S\/Inner in tree\.json\.\nFix: /,
    );
  });
});

describe("relations of one direction across Stages", () => {
  const role = { type: "AWS::IAM::Role", path: "Fn/Role/Resource" };
  const fn = (properties: Record<string, Json> = {}) => ({
    type: "AWS::Lambda::Function",
    path: "Fn/Resource",
    properties: { Role: { "Fn::GetAtt": ["Role", "Arn"] }, ...properties },
  });
  const policy = (action: string, target: string) => ({
    type: "AWS::IAM::Policy",
    path: "Fn/Role/Policy/Resource",
    properties: {
      Roles: [{ Ref: "Role" }],
      PolicyDocument: {
        Statement: [
          { Effect: "Allow", Action: action, Resource: { "Fn::GetAtt": [target, "Arn"] } },
        ],
      },
    },
  });
  const sgRule = (id: string): TestStack => ({
    resources: {
      AppSg: { type: "AWS::EC2::SecurityGroup", path: "AppSg/Resource" },
      DbSg: { type: "AWS::EC2::SecurityGroup", path: "DbSg/Resource" },
      [id]: {
        type: "AWS::EC2::SecurityGroupIngress",
        path: `DbSg/${id}`,
        properties: {
          GroupId: { "Fn::GetAtt": ["DbSg", "GroupId"] },
          SourceSecurityGroupId: { "Fn::GetAtt": ["AppSg", "GroupId"] },
        },
      },
    },
  });

  it("merges the evidence of the same kind and via into one relation, sorted", () => {
    const { model } = generate(
      stagedAssembly({ Dev: { S: sgRule("ZRule") }, Prod: { S: sgRule("ARule") } }),
    );
    expect(model).toContain(
      "        evidence 'ARule: AWS::EC2::SecurityGroupIngress'\n        evidence 'ZRule: AWS::EC2::SecurityGroupIngress'\n",
    );
  });

  it("keeps only the first relation's evidence when the via differs, and joins the kinds of IAM relations", () => {
    const key = { type: "AWS::KMS::Key", path: "Key/Resource" };
    const bucket = { type: "AWS::S3::Bucket", path: "Bucket/Resource" };
    const byVia = generate(
      stagedAssembly({
        Dev: {
          S: {
            resources: {
              Role: role,
              Key: key,
              Fn: fn({ KmsKeyArn: { "Fn::GetAtt": ["Key", "Arn"] } }),
            },
          },
        },
        Prod: {
          S: { resources: { Role: role, Key: key, Fn: fn(), P: policy("kms:Decrypt", "Key") } },
        },
      }),
    ).model;
    expect(byVia).toContain("    fn -[uses]-> key {");
    expect(byVia).toContain("        evidence 'P: kms:Decrypt'\n      }");
    expect(byVia).not.toContain("evidence 'Fn: AWS::Lambda::Function'");
    const byKind = generate(
      stagedAssembly({
        Dev: {
          S: {
            resources: {
              Role: role,
              Bucket: bucket,
              Fn: fn(),
              P: policy("s3:GetObject", "Bucket"),
            },
          },
        },
        Prod: {
          S: {
            resources: {
              Role: role,
              Bucket: bucket,
              Fn: fn(),
              Q: policy("s3:PutObject", "Bucket"),
            },
          },
        },
      }),
    ).model;
    // As the Stage-free union of both policies draws it (INV-21).
    expect(byKind).toContain("    fn -[readwrite]-> bucket {");
    expect(byKind).toContain(
      "        evidence 'P: s3:GetObject'\n        evidence 'Q: s3:PutObject'\n",
    );
  });
});

describe("joining relations of one direction from Stages", () => {
  const fn = {
    type: "AWS::Lambda::Function",
    path: "Fn/Resource",
    properties: { Role: { "Fn::GetAtt": ["Role", "Arn"] } },
  };
  const role = { type: "AWS::IAM::Role", path: "Fn/Role/Resource" };
  const bucket = {
    type: "AWS::S3::Bucket",
    path: "Bucket/Resource",
    properties: { BucketName: "site-bucket" },
  };
  const grant = (id: string, action: string, resource: Json): Record<string, TestResource> => ({
    [id]: {
      type: "AWS::IAM::Policy",
      path: `Fn/Role/${id}/Resource`,
      properties: {
        Roles: [{ Ref: "Role" }],
        PolicyDocument: { Statement: [{ Effect: "Allow", Action: action, Resource: resource }] },
      },
    },
  });
  const action = (category: string, provider: string, configuration: Json): Json => ({
    Name: `${category}${provider}`,
    ActionTypeId: { Category: category, Owner: "AWS", Provider: provider, Version: "1" },
    Configuration: configuration,
  });
  const pipeline = (stage: Json): Record<string, TestResource> => ({
    SiteBucket: { type: "AWS::S3::Bucket", path: "Site/Resource" },
    SiteTests: { type: "AWS::CodeBuild::Project", path: "Site/Tests/Resource" },
    Pipeline: {
      type: "AWS::CodePipeline::Pipeline",
      path: "Pipeline/Resource",
      properties: { Stages: [stage] },
    },
  });

  it("joins the actions of an IAM relation by name to those of the one by reference in another Stage", () => {
    const prod: TestStack = {
      resources: {
        Fn: fn,
        Role: role,
        Bucket: bucket,
        ...grant("ByName", "s3:PutObject", {
          "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":s3:::site-bucket/*"]],
        }),
      },
    };
    const { model } = generate(
      stagedAssembly({
        Dev: {
          S: {
            resources: {
              Fn: fn,
              Role: role,
              Bucket: bucket,
              ...grant("ByRef", "s3:GetObject", { "Fn::GetAtt": ["Bucket", "Arn"] }),
            },
          },
        },
        Prod: { S: prod },
      }),
    );
    expect(relations(model)).toEqual([
      {
        from: "fn",
        to: "bucket",
        kind: "readwrite",
        via: "iam",
        confidence: "high",
        evidence: [
          "Bucket: AWS::S3::Bucket BucketName site-bucket",
          "ByName: s3:PutObject",
          "ByRef: s3:GetObject",
        ],
      },
    ]);
  });

  it("keeps a pipeline's deploy when another Stage's pipeline only builds the target", () => {
    const { model } = generate(
      stagedAssembly({
        Dev: {
          S: {
            resources: pipeline({
              Name: "Deploy",
              Actions: [action("Deploy", "S3", { BucketName: { Ref: "SiteBucket" } })],
            }),
          },
        },
        Prod: {
          S: {
            resources: pipeline({
              Name: "Test",
              Actions: [action("Test", "CodeBuild", { ProjectName: { Ref: "SiteTests" } })],
            }),
          },
        },
      }),
    );
    expect(model).toContain("    pipeline -[deploy]-> site {");
    expect(model).not.toContain("CodeBuild ProjectName");
  });
});

describe("accessories whose Stages disagree (INV-50)", () => {
  const ref = (id: string): Json => ({ Ref: id });
  const web = (swap: boolean): Record<string, TestResource> => ({
    Lb: { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", path: "Lb/Resource" },
    Http: {
      type: "AWS::ElasticLoadBalancingV2::Listener",
      path: "Lb/Http/Resource",
      properties: {
        LoadBalancerArn: ref("Lb"),
        DefaultActions: [{ Type: "forward", TargetGroupArn: ref("Blue") }],
      },
    },
    Blue: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Blue/Resource" },
    Svc: {
      type: "AWS::ECS::Service",
      path: "Svc/Resource",
      properties: { LoadBalancers: [{ TargetGroupArn: ref("Blue") }] },
    },
    ...(swap
      ? {
          Deploy: {
            type: "AWS::CodeDeploy::DeploymentGroup",
            path: "Deploy/Resource",
            properties: {
              LoadBalancerInfo: {
                TargetGroupPairInfoList: [
                  { TargetGroups: [{ Name: { "Fn::GetAtt": ["Blue", "TargetGroupName"] } }] },
                ],
              },
            },
          },
        }
      : {}),
  });

  it("keeps a target group that only one Stage swaps as its own element in every Stage, the deployment model and explain included", () => {
    const input = stagedAssembly({
      Dev: { App: { resources: web(false) } },
      Prod: { App: { resources: web(true) } },
    });
    const { model } = generate(input);
    expect(model).toContain("    blue = loadbalancer 'Blue' {");
    expect(model).toContain(
      "        cfnTypes 'AWS::ElasticLoadBalancingV2::Listener, AWS::ElasticLoadBalancingV2::LoadBalancer'",
    );
    expect(model).toContain("    lb -[route]-> blue {");
    expect(model).not.toContain("    lb -[route]-> svc {");
    expect(model.match(/^ {6}instanceOf app\.blue$/gmu)).toHaveLength(2);
    for (const stage of ["Dev", "Prod"])
      expect(explainAssembly(input, [`${stage}/App/Blue/Resource`])).toContain(
        "  drawn in: app.blue, the element of the construct App/Blue (INV-7)",
      );
  });

  it("keeps an accessory that each Stage folds into a different element", () => {
    const stage = (key: string): TestStack => ({
      resources: {
        [key]: { type: "AWS::KMS::Key", path: `${key}/Resource` },
        Alias: {
          type: "AWS::KMS::Alias",
          path: "Alias/Resource",
          properties: { TargetKeyId: ref(key) },
        },
      },
    });
    const { model } = generate(
      stagedAssembly({ Dev: { App: stage("DevKey") }, Prod: { App: stage("ProdKey") } }),
    );
    expect(model).toContain("    alias = resource 'Alias' {");
    expect(model).not.toContain("AWS::KMS::Alias, AWS::KMS::Key");
  });

  it("folds a security group into its launch template when only the template's Stages disagree", () => {
    const app = (instances: readonly string[]): Record<string, TestResource> => ({
      Sg: { type: "AWS::EC2::SecurityGroup", path: "Sg/Resource" },
      Lt: {
        type: "AWS::EC2::LaunchTemplate",
        path: "Lt/Resource",
        properties: { LaunchTemplateData: { SecurityGroupIds: [ref("Sg")] } },
      },
      ...Object.fromEntries(
        instances.map((name): [string, TestResource] => [
          name,
          {
            type: "AWS::EC2::Instance",
            path: `${name}/Resource`,
            properties: { LaunchTemplate: { LaunchTemplateId: ref("Lt") } },
          },
        ]),
      ),
    });
    const staged = generate(
      stagedAssembly({
        Dev: { App: { resources: app(["A"]) } },
        Prod: { App: { resources: app(["A", "B"]) } },
      }),
    );
    const plain = generate(multiStackAssembly({ App: { resources: app(["A", "B"]) } }));
    expect(logicalPart(staged.model)).toBe(logicalPart(plain.model));
    expect(staged.model).toContain(
      "        cfnTypes 'AWS::EC2::LaunchTemplate, AWS::EC2::SecurityGroup'",
    );
  });

  it("stops on an id clash with an accessory that each Stage folds into a different element, until rename separates them", () => {
    // Each Stage alone folds Sg into its one instance and draws no sg box; together, Sg stays a box
    // in both, and its id sg is the id of the queue SG that only Dev has (issue #142).
    const app = (user: string, queue: boolean): TestStack => ({
      resources: {
        Sg: { type: "AWS::EC2::SecurityGroup", path: "Sg/Resource" },
        ...Object.fromEntries(
          ["A", "B"].map((name): [string, TestResource] => [
            name,
            {
              type: "AWS::EC2::Instance",
              path: `${name}/Resource`,
              properties:
                name === user ? { SecurityGroupIds: [{ "Fn::GetAtt": ["Sg", "GroupId"] }] } : {},
            },
          ]),
        ),
        ...(queue ? { Q: { type: "AWS::SQS::Queue", path: "SG/Resource" } } : {}),
      },
    });
    const input = stagedAssembly({ Dev: { App: app("A", true) }, Prod: { App: app("B", false) } });
    for (const [stage, alone] of [
      ["Dev", app("A", true)],
      ["Prod", app("B", false)],
    ] as const)
      expect(generate(stagedAssembly({ [stage]: { App: alone } })).model).not.toContain(
        "    sg = security",
      );
    expect(() => generate(input)).toThrow(InputError);
    expect(() => generate(input)).toThrow(
      /^Constructs App\/SG and App\/Sg both normalize to the LikeC4 id sg\./,
    );
    const { model } = generate(input, parseConfig({ rename: { "App/SG": "sgQueue" } }, "config"));
    expect(model).toContain("    sg = security 'Sg' {");
    expect(model).toContain("    sgQueue = queue 'SG' {");
  });

  it("stops on an accessory that one Stage folds where another draws a custom resource of CDK's internals at its path (issue #143)", () => {
    const app = (sg: string): TestStack => ({
      resources: {
        Sg: { type: sg, path: "Sg/Resource" },
        A: {
          type: "AWS::EC2::Instance",
          path: "A/Resource",
          properties: { SecurityGroupIds: [{ "Fn::GetAtt": ["Sg", "GroupId"] }] },
        },
      },
    });
    const input = stagedAssembly({
      "": { App: app("Custom::Thing") },
      Dev: { App: app("AWS::EC2::SecurityGroup") },
    });
    expect(
      generate(stagedAssembly({ Dev: { App: app("AWS::EC2::SecurityGroup") } })).model,
    ).toContain("        cfnTypes 'AWS::EC2::Instance, AWS::EC2::SecurityGroup'");
    expect(() => generate(input)).toThrow(InputError);
    expect(() => generate(input)).toThrow(
      /^Constructs App\/Sg and Dev\/App\/Sg are one element of the logical model, but their primary resources give different kinds or icons\./,
    );
  });

  it("draws Stages that agree as the Stage-less assembly, folding the target group into its load balancer", () => {
    const staged = generate(
      stagedAssembly({
        Dev: { App: { resources: web(false) } },
        Prod: { App: { resources: web(false) } },
      }),
    );
    const plain = generate(multiStackAssembly({ App: { resources: web(false) } }));
    expect(logicalPart(staged.model)).toBe(logicalPart(plain.model));
    expect(staged.model).not.toContain("    blue = ");
  });
});

/** The ids of the security groups that `input` draws as boxes. */
const groupBoxes = (input: Parameters<typeof generate>[0]) =>
  [...generate(input).model.matchAll(/^ {4}(\w+) = security /gm)].map(([, id]) => id);

describe("a parameter that names more than one element", () => {
  it("names no security group for the accessory rules, whatever the nested stack is called (issue #372)", () => {
    const sg = res("AWS::EC2::SecurityGroup", "Sg/Resource");
    const app = (consumer: string) =>
      multiStackAssembly({
        S: {
          resources: { Sg1: sg },
          nested: {
            B: { resources: { Sg2: sg }, outputs: { O: { Value: att("Sg2", "GroupId") } } },
            [consumer]: {
              resources: {
                Fn: res("AWS::Lambda::Function", "Fn/Resource", {
                  VpcConfig: { SecurityGroupIds: { "Fn::Split": [",", ref("P")] } },
                }),
              },
              parameters: { P: { "Fn::Join": [",", [att("Sg1", "GroupId"), out("B", "O")]] } },
            },
          },
        },
      });
    expect(groupBoxes(app("Z"))).toEqual(["bSg", "sg"]);
    expect(groupBoxes(app("A"))).toEqual(["bSg", "sg"]);
  });

  it("names one element when it names two security groups of one construct", () => {
    const groups = {
      One: res("AWS::EC2::SecurityGroup", "Groups/Resource"),
      Two: res("AWS::EC2::SecurityGroup", "Groups/Second"),
    };
    const fn = (ids: Json) => ({
      Fn: res("AWS::Lambda::Function", "Fn/Resource", {
        VpcConfig: { SecurityGroupIds: { "Fn::Split": [",", ids] } },
      }),
    });
    const both = { "Fn::Join": [",", [att("One", "GroupId"), att("Two", "GroupId")]] };
    expect(
      groupBoxes(
        multiStackAssembly({
          S: {
            resources: groups,
            nested: { N: { resources: fn(ref("P")), parameters: { P: both } } },
          },
        }),
      ),
    ).toEqual([]);
  });

  it("names nothing when one of its references names two topics (issue #373)", () => {
    const topic = (path: string) => res("AWS::SNS::Topic", path);
    const alarmOn = (topics: Record<string, TestResource>) =>
      generate(
        multiStackAssembly({
          S: {
            resources: { T1: topic("T1/Resource") },
            nested: {
              A: {
                resources: {
                  Alarm: res("AWS::CloudWatch::Alarm", "Alarm/Resource", {
                    AlarmActions: { "Fn::Split": [",", ref("P")] },
                  }),
                },
                parameters: { P: { "Fn::Join": [",", [ref("T1"), out("B", "O")]] } },
              },
              B: {
                resources: topics,
                outputs: { O: { Value: { "Fn::Join": [",", Object.keys(topics).map(ref)] } } },
              },
            },
          },
        }),
      );
    for (const topics of [
      { T2: topic("T2/Resource") },
      { T2: topic("T2/Resource"), T3: topic("T3/Resource") },
    ]) {
      const { model, warnings } = alarmOn(topics);
      expect(relations(model)).toEqual([]);
      expect(warnings).toEqual([
        "Reference Alarm (AWS::CloudWatch::Alarm): AlarmActions is not in this stack; no relation inferred.",
      ]);
    }
  });
});

describe("Stages whose order or construct names differ", () => {
  it("gives a relation the kind that one stack with both properties gives it (issue #374)", () => {
    const app = (alarm: TestResource["properties"]) => ({
      S: {
        resources: {
          Topic: res("AWS::SNS::Topic", "Topic/Resource"),
          Alarm: res("AWS::CloudWatch::Alarm", "Alarm/Resource", alarm),
        },
      },
    });
    const notify = { AlarmActions: [ref("Topic")] };
    const watch = { Dimensions: [{ Name: "TopicName", Value: att("Topic", "TopicName") }] };
    const kinds = (input: Parameters<typeof generate>[0]) =>
      relations(generate(input).model).map(({ kind }) => kind);
    expect(kinds(multiStackAssembly(app({ ...notify, ...watch })))).toEqual(["trigger"]);
    expect(kinds(stagedAssembly({ Dev: app(notify), Prod: app(watch) }))).toEqual(["trigger"]);
    expect(kinds(stagedAssembly({ Dev: app(watch), Prod: app(notify) }))).toEqual(["trigger"]);
  });

  it("folds each security group that every Stage folds alike, whatever the constructs are called (issue #375)", () => {
    const stage = (
      ids: readonly string[],
      uses: readonly (readonly number[])[],
      byFunction: readonly number[],
    ) => {
      const groups = (used: readonly number[]) => used.map((i) => att(`G${i}`, "GroupId"));
      return {
        S: {
          resources: {
            ...Object.fromEntries(
              ids.flatMap((id, i) => [
                [`G${i}`, res("AWS::EC2::SecurityGroup", `${id}/Resource`)],
                [
                  `E${i}`,
                  res("AWS::EC2::NetworkInterface", `${id}/Eni`, {
                    GroupSet: groups(uses[i] as readonly number[]),
                  }),
                ],
              ]),
            ),
            Fn: res("AWS::Lambda::Function", "Fn/Resource", {
              VpcConfig: { SecurityGroupIds: groups(byFunction) },
            }),
          },
        },
      };
    };
    for (const ids of [
      ["A", "B", "C"],
      ["C", "B", "A"],
    ])
      expect(
        groupBoxes(
          stagedAssembly({
            Dev: stage(ids, [[], [0], [1]], []),
            Prod: stage(ids, [[], [], [0, 1]], [2]),
          }),
        ),
      ).toEqual([ids[2]?.toLowerCase()]);
  });
});
