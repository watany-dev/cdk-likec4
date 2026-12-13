import { describe, expect, it } from "vite-plus/test";
import { missingFiles } from "../src/core/assembly.js";
import { InputError } from "../src/core/errors.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, nestedStackId, stagedAssembly, logicalPart } from "./helpers.js";
import type { TestNestedStack, TestStack } from "./helpers.js";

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
  it("stops when Stages make one logical element different kinds", () => {
    const run = () =>
      generate(
        stagedAssembly({
          Dev: { Api: { resources: queue("X/Resource") } },
          Prod: { Api: { resources: { X: { type: "AWS::SNS::Topic", path: "X/Resource" } } } },
        }),
      );
    expect(run).toThrow(InputError);
    expect(run).toThrow(
      /^Constructs Dev\/Api\/X and Prod\/Api\/X are one element of the logical model, but their primary resources give different kinds or icons\.\nFix: /,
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
        /^Parameters, Outputs or exports reference each other in a cycle\.\nFix: /,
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
  it("stops on a NestedStack subclass whose template no stack names", () => {
    const input = multiStackAssembly({ S: { resources: queue() } });
    const tree = input.files["tree.json"] as unknown as {
      tree: { children: { S: { children: Record<string, Json> } } };
    };
    const holder = (type: string): Json => ({
      id: "Inner.NestedStack",
      path: "S/Inner.NestedStack",
      children: {
        "Inner.NestedStackResource": {
          id: "Inner.NestedStackResource",
          path: "S/Inner.NestedStack/Inner.NestedStackResource",
          attributes: { "aws:cdk:cloudformation:type": type },
        },
      },
    });
    tree.tree.children.S.children.Inner = { id: "Inner", path: "S/Inner", children: {} };
    tree.tree.children.S.children["Inner.NestedStack"] = holder("AWS::SQS::Queue");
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

  it("keeps only the first relation's evidence when the kind or the via differs", () => {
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
    expect(byKind).toContain("    fn -[read]-> bucket {");
    expect(byKind).not.toContain("s3:PutObject");
  });
});
