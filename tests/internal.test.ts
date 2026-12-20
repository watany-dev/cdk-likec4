import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, NestedStack, Stack } from "aws-cdk-lib";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { BUILD_THE_ARN } from "../src/core/infer-iam.js";
import type { TreeNode } from "../src/core/assembly.js";
import { generate as generateAll, InputError } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import { hideInternal } from "../src/core/internal.js";
import type { Json } from "../src/core/ir.js";
import { CDK_PROVIDER_FQN, isInternalConstruct } from "../src/core/registry.js";
import {
  assembly,
  multiStackAssembly,
  onlyStack,
  stagedAssembly,
  withoutInternals,
} from "./helpers.js";
import type { TestNestedStack, TestResource } from "./helpers.js";

const HEX = "aae0aa3c5b4d4f87b02d85b201efdd8a";
const DEPLOY = "Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C";
const FUNCTION = "aws-cdk-lib.aws_lambda.Function";
const AUTO_DELETE = "Custom::S3AutoDeleteObjectsCustomResourceProvider";
const CONSTRUCT = "constructs.Construct";
const NESTED_STACK = "aws-cdk-lib.NestedStack";
const KUBECTL_PROVIDER = "aws-cdk-lib.aws_eks.KubectlProvider";
const EKS_CLUSTER_PROVIDER = "@aws-cdk--aws-eks.ClusterResourceProvider";
const EKS_KUBECTL_PROVIDER = "@aws-cdk--aws-eks.KubectlProvider";
const getAtt = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const FQNS = {
  [`LogRetention${HEX}`]: CONSTRUCT,
  [AUTO_DELETE]: CDK_PROVIDER_FQN,
};
// Hiding leaves the other views as if the handlers were absent; the internals view draws them (INV-42).
const generate = (input: GenerateInput) => {
  const result = generateAll(input);
  return { ...result, model: withoutInternals(result.model) };
};
const asm = (resources: Record<string, TestResource>, fqns: Record<string, string> = {}) =>
  assembly(resources, "S", { ...FQNS, ...fqns });

describe("internal construct ids", () => {
  it.each([
    [`LogRetention${HEX}`, CONSTRUCT],
    [`BucketNotificationsHandler${HEX}`, CONSTRUCT],
    ["AWS679f53fac002430cb0da5b7982bd2287", "aws-cdk-lib.aws_lambda.Function"],
    [AUTO_DELETE, CDK_PROVIDER_FQN],
    ["AWSCDKCfnUtilsProviderCustomResourceProvider", CDK_PROVIDER_FQN],
    ["AWSCDK.TriggerCustomResourceProviderCustomResourceProvider", CDK_PROVIDER_FQN],
    [DEPLOY, FUNCTION],
    [`${DEPLOY}512MiB`, FUNCTION],
    [`${DEPLOY}1024MiB2048MiBc8f00e3b5f4c4b9a1c8d02cf2e7a3c1d5b6e7f8a9b`, FUNCTION],
    [EKS_CLUSTER_PROVIDER, NESTED_STACK],
    [EKS_KUBECTL_PROVIDER, KUBECTL_PROVIDER],
  ])("hides %s (%s)", (id, fqn) => expect(isInternalConstruct(id, fqn)).toBe(true));

  it.each([
    ["LogRetention", CONSTRUCT],
    [`LogRetention${HEX}`, "aws-cdk-lib.aws_lambda.Function"],
    [`BucketNotificationsHandler${HEX}`, undefined],
    [`LogRetention${HEX.slice(1)}`, CONSTRUCT],
    [`LogRetention${HEX}0`, CONSTRUCT],
    [`LogRetention${HEX.toUpperCase()}`, CONSTRUCT],
    [`LogRetention${HEX.slice(1)}g`, CONSTRUCT],
    [`XLogRetention${HEX}`, CONSTRUCT],
    [`BucketNotificationsHandler${HEX.slice(1)}`, CONSTRUCT],
    [`BucketNotificationsHandler${HEX}0`, CONSTRUCT],
    [`BucketNotificationsHandler${HEX.slice(1)}g`, CONSTRUCT],
    [`XBucketNotificationsHandler${HEX}`, CONSTRUCT],
    ["AWS679f53fac002430cb0da5b7982bd2287X", undefined],
    ["XAWS679f53fac002430cb0da5b7982bd2287", undefined],
    ["Custom::MineCustomResourceProvider", "aws-cdk-lib.CustomResourceProvider"],
    [AUTO_DELETE, undefined],
    [`${AUTO_DELETE}X`, CDK_PROVIDER_FQN],
    ["Handler", CDK_PROVIDER_FQN],
    [DEPLOY, "constructs.Construct"],
    [DEPLOY, undefined],
    [DEPLOY.toLowerCase(), FUNCTION],
    [`X${DEPLOY}`, FUNCTION],
    [`${DEPLOY}-512MiB`, FUNCTION],
    ["Custom::CDKBucketDeployment0123456789abcdef0123456789abcdef", FUNCTION],
    [EKS_CLUSTER_PROVIDER, KUBECTL_PROVIDER],
    [EKS_KUBECTL_PROVIDER, NESTED_STACK],
    [`${EKS_KUBECTL_PROVIDER}2`, KUBECTL_PROVIDER],
    [`X${EKS_CLUSTER_PROVIDER}`, NESTED_STACK],
    [`${EKS_CLUSTER_PROVIDER}2`, NESTED_STACK],
    [`X${EKS_KUBECTL_PROVIDER}`, KUBECTL_PROVIDER],
    ["@aws-cdk--aws-eksXClusterResourceProvider", NESTED_STACK],
  ])("keeps %s (%s)", (id, fqn) => expect(isInternalConstruct(id, fqn)).toBe(false));
});

describe("hiding CDK internal handlers", () => {
  const user: Record<string, TestResource> = {
    Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
    Fn: {
      type: "AWS::Lambda::Function",
      path: "Fn/Resource",
      properties: { Role: getAtt("FnRole") },
    },
    FnRole: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
  };
  const statement = (to: Json) => ({
    Statement: [{ Effect: "Allow", Action: "s3:PutObject", Resource: to }],
  });
  const policy = (path: string, roles: readonly string[], to: Json = getAtt("Bucket")) => ({
    type: "AWS::IAM::Policy",
    path,
    properties: { Roles: roles.map((role) => ({ Ref: role })), PolicyDocument: statement(to) },
  });
  const handler = (
    prefix: string,
    id: string,
    role: Json = getAtt(`${prefix}Role`),
  ): Record<string, TestResource> => ({
    [`${prefix}Fn`]: {
      type: "AWS::Lambda::Function",
      path: `${id}/Handler`,
      properties: { Role: role },
    },
    [`${prefix}Role`]: { type: "AWS::IAM::Role", path: `${id}/Role` },
    [`${prefix}Policy`]: policy(`${id}/Role/DefaultPolicy/Resource`, [`${prefix}Role`], "*"),
  });
  const baseline = () => generate(asm(user));

  it("leaves no element, relation or warning from the handlers and their policies", () => {
    const input = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      ...handler("Prov", AUTO_DELETE),
      BucketPolicyOnProviderRole: policy("Bucket/Notifications/HandlerPolicy/Resource", [
        "ProvRole",
      ]),
    });
    expect(generate(input)).toEqual(baseline());
  });

  it("drops what only a handler uses: a user's role it runs with, and managed policies on its role", () => {
    const input = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`, getAtt("MyRole")),
      MyRole: { type: "AWS::IAM::Role", path: "MyRole/Resource" },
      MyRolePolicy: policy("MyRole/DefaultPolicy/Resource", ["MyRole"]),
      LrRoleExtra: {
        type: "AWS::IAM::ManagedPolicy",
        path: "Extra/Resource",
        properties: { PolicyDocument: statement(getAtt("Bucket")) },
      },
    });
    const template = input.files["S.template.json"] as {
      Resources: Record<string, { Properties?: Record<string, Json> }>;
    };
    (template.Resources.LrRole as { Properties?: Json }).Properties = {
      ManagedPolicyArns: [{ Ref: "LrRoleExtra" }],
    };
    expect(generate(input)).toEqual(baseline());
  });

  it("drops a managed policy on a handler's role that a user's resource names in another property", () => {
    const input = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      LrRoleExtra: {
        type: "AWS::IAM::ManagedPolicy",
        path: "Extra/Resource",
        properties: { PolicyDocument: statement(getAtt("Bucket")) },
      },
      Param: {
        type: "AWS::SSM::Parameter",
        path: "Param/Resource",
        properties: { Value: { Ref: "LrRoleExtra" } },
      },
    });
    const template = input.files["S.template.json"] as {
      Resources: Record<string, { Properties?: Record<string, Json> }>;
    };
    (template.Resources.LrRole as { Properties?: Json }).Properties = {
      ManagedPolicyArns: [{ Ref: "LrRoleExtra" }],
    };
    expect(generate(input).warnings.filter((warning) => warning.includes("LrRoleExtra"))).toEqual(
      [],
    );
  });

  it("keeps the policies of a user's role that a user's resource also runs with", () => {
    const shared = asm({ ...user, ...handler("Lr", `LogRetention${HEX}`, getAtt("FnRole")) });
    expect(generate(shared).model).toBe(baseline().model);
    const withPolicy = (resources: Record<string, TestResource>) =>
      generate(
        asm({
          ...resources,
          FnPolicy: policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"]),
        }),
      );
    expect(
      withPolicy({ ...user, ...handler("Lr", `LogRetention${HEX}`, getAtt("FnRole")) }),
    ).toEqual(withPolicy(user));
  });

  it("keeps the policy of a user's role that only a parameter refers to, so it warns", () => {
    const orphan = {
      ...user,
      Orphan: { type: "AWS::IAM::Role", path: "Orphan/Resource" },
      OrphanArn: {
        type: "AWS::SSM::Parameter",
        path: "OrphanArn/Resource",
        properties: { Value: getAtt("Orphan") },
      },
    };
    const orphanPolicy = { OrphanPolicy: policy("Orphan/DefaultPolicy/Resource", ["Orphan"]) };
    expect(
      generate(asm({ ...orphan, ...orphanPolicy, ...handler("Lr", `LogRetention${HEX}`) }))
        .warnings,
    ).toEqual([
      "IAM policy OrphanPolicy: no element in this stack uses its roles; no relation inferred.",
    ]);
  });

  it("leaves a resource with neither path metadata nor a tree.json id to extract's error", () => {
    const input = asm({ ...user, ...handler("Lr", `LogRetention${HEX}`) });
    const template = input.files["S.template.json"] as {
      Resources: Record<string, { Metadata?: Json }>;
    };
    delete (template.Resources.Bucket as { Metadata?: Json }).Metadata;
    expect(() => generate(input)).toThrow(InputError);
  });

  it("keeps a managed policy that a user's role also lists", () => {
    const input = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      Shared: {
        type: "AWS::IAM::ManagedPolicy",
        path: "Shared/Resource",
        properties: { Roles: [{ Ref: "LrRole" }], PolicyDocument: statement(getAtt("Bucket")) },
      },
    });
    const template = input.files["S.template.json"] as {
      Resources: Record<string, { Properties?: Record<string, Json> }>;
    };
    (template.Resources.FnRole as { Properties?: Json }).Properties = {
      ManagedPolicyArns: [{ Ref: "Shared" }],
    };
    expect(generate(input).model).toContain("fn -[write]-> bucket");
  });

  it("keeps a user's own provider, which has the same id shape but another fqn", () => {
    const input = asm(
      { ...user, ...handler("Mine", "Custom::MineCustomResourceProvider") },
      { "Custom::MineCustomResourceProvider": "aws-cdk-lib.CustomResourceProvider" },
    );
    expect(generate(input).model).toContain("/Custom::MineCustomResourceProvider/Handler'");
  });

  it("keeps a user's singleton function that has a handler's id but a Function fqn", () => {
    const input = asm(handler("Lr", `LogRetention${HEX}`), {
      [`LogRetention${HEX}`]: "aws-cdk-lib.aws_lambda.Function",
    });
    expect(generate(input).model).toContain(`/LogRetention${HEX}/Handler'`);
  });

  it("drops a layer only hidden handlers load, and keeps one a user's function loads too", () => {
    const layered = (users: readonly string[]) => {
      const resources: Record<string, TestResource> = {
        ...user,
        ...handler("Bd", DEPLOY),
        Layer: { type: "AWS::Lambda::LayerVersion", path: "Deploy/AwsCliLayer/Resource" },
      };
      for (const id of users) {
        const fn = resources[id] as TestResource;
        resources[id] = { ...fn, properties: { ...fn.properties, Layers: [{ Ref: "Layer" }] } };
      }
      return asm(resources, { [DEPLOY]: FUNCTION });
    };
    expect(generate(layered(["BdFn"]))).toEqual(baseline());
    expect(generate(layered(["BdFn", "Fn"])).model).toContain("cdkPath 'S/Deploy/AwsCliLayer'");
    expect(generate(layered([])).model).toContain("cdkPath 'S/Deploy/AwsCliLayer'");
    const nearMiss = layered(["BdFn"]);
    const template = nearMiss.files["S.template.json"] as {
      Resources: Record<string, { Properties?: Record<string, Json> }>;
    };
    (template.Resources.Fn as { Properties?: Json }).Properties = {
      ...template.Resources.Fn?.Properties,
      ExtraLayers: [{ Ref: "Layer" }],
      LayersBackup: [{ Ref: "Layer" }],
    };
    expect(generate(nearMiss).model).not.toContain("AwsCliLayer");
  });

  it("drops the AwsCliLayer of a BucketDeployment whose shared handler loads another deployment's layer", () => {
    const layer = (path: string): TestResource => ({ type: "AWS::Lambda::LayerVersion", path });
    const input = (owner: string, users: Record<string, TestResource> = {}) =>
      asm(
        { ...user, ...handler("Bd", DEPLOY), Unused: layer("Docs/AwsCliLayer/Resource"), ...users },
        {
          [DEPLOY]: FUNCTION,
          Docs: owner,
          "Docs/AwsCliLayer": "aws-cdk-lib.lambda_layer_awscli.AwsCliLayer",
        },
      );
    expect(generate(input("aws-cdk-lib.aws_s3_deployment.BucketDeployment"))).toEqual(baseline());
    expect(generate(input("aws-cdk-lib.aws_s3_deployment.DeployTimeSubstitutedFile"))).toEqual(
      baseline(),
    );
    expect(generate(input("constructs.Construct")).model).toContain("cdkPath 'S/Docs/AwsCliLayer'");
    const strays = generate(
      input("aws-cdk-lib.aws_s3_deployment.BucketDeployment", {
        Stray: layer("Stray/Resource"),
        Other: layer("Docs/Other/Resource"),
      }),
    ).model;
    expect(strays).toContain("cdkPath 'S/Stray'");
    expect(strays).toContain("cdkPath 'S/Docs/Other'");
    expect(strays).not.toContain("cdkPath 'S/Docs/AwsCliLayer'");
    const loaded = input("aws-cdk-lib.aws_s3_deployment.BucketDeployment", {
      Fn: {
        ...(user.Fn as TestResource),
        properties: { Role: getAtt("FnRole"), Layers: [{ Ref: "Unused" }] },
      },
    });
    expect(generate(loaded).model).toContain("cdkPath 'S/Docs/AwsCliLayer'");
  });

  it("drops a user's security group that only hidden handlers refer to", () => {
    const withSg = (resources: Record<string, TestResource>) => {
      const input = asm(
        {
          ...user,
          ...handler("Bd", DEPLOY),
          Sg: { type: "AWS::EC2::SecurityGroup", path: "Sg/Resource" },
          ...resources,
        },
        { [DEPLOY]: FUNCTION },
      );
      const template = input.files["S.template.json"] as {
        Resources: Record<string, { Properties?: Record<string, Json> }>;
      };
      (template.Resources.BdFn as { Properties?: Json }).Properties = {
        ...template.Resources.BdFn?.Properties,
        VpcConfig: { SecurityGroupIds: [getAtt("Sg")] },
      };
      return generate(input);
    };
    expect(withSg({})).toEqual(baseline());
    const ingress = {
      Ingress: {
        type: "AWS::EC2::SecurityGroupIngress",
        path: "Ingress",
        properties: { GroupId: getAtt("Sg") },
      },
    };
    expect(withSg(ingress).model).toContain("cdkPath 'S/Sg'");
  });

  it("keeps a user's singleton function with the BucketDeployment purpose but its own uuid", () => {
    const mine = "Custom::CDKBucketDeployment0123456789ABCDEF0123456789ABCDEF";
    const input = asm({ ...user, ...handler("Mine", mine) }, { [mine]: FUNCTION });
    expect(generate(input).model).toContain(`cdkPath 'S/${mine}/Handler'`);
  });

  it("drops the inline policies of a user's role that only a handler runs with, wherever the role sits", () => {
    const inline = (path: string): TestResource => ({
      type: "AWS::IAM::Role",
      path,
      properties: {
        Policies: [{ PolicyName: "seed", PolicyDocument: statement(getAtt("Bucket")) }],
      },
    });
    const loose = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`, getAtt("SeedRole")),
      SeedRole: inline("SeedRole/Resource"),
    });
    expect(generate(loose)).toEqual(baseline());
    const owned = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`, getAtt("SeedRole")),
      SeedRole: inline("Queue/SeedRole/Resource"),
      Queue: { type: "AWS::SQS::Queue", path: "Queue/Resource" },
    });
    expect(generate(owned).model).not.toContain("queue -[");
  });

  it("keeps a user's bucket that a handler names in a Role-like property, and a policy attached to nothing", () => {
    const input = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      LrOther: {
        type: "AWS::Lambda::Function",
        path: `LogRetention${HEX}/Other`,
        properties: { Role: getAtt("LrRole"), LogsRole: { Ref: "Bucket" } },
      },
      Loose: {
        type: "AWS::IAM::ManagedPolicy",
        path: "Loose/Resource",
        properties: { PolicyDocument: statement(getAtt("Bucket")) },
      },
    });
    expect(generate(input).model).toBe(baseline().model);
    expect(generate(input).warnings).toEqual([
      "IAM policy Loose: no element in this stack uses its roles; no relation inferred.",
    ]);
  });

  it("keeps a non-IAM resource whose Roles name only a handler's role", () => {
    const input = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      Attach: {
        type: "AWS::Cognito::IdentityPoolRoleAttachment",
        path: "Attach",
        properties: { Roles: { unauthenticated: getAtt("LrRole") } },
      },
    });
    expect(generate(input).model).toContain("attach = security 'Attach'");
  });

  it("hides a nested stack that is itself an internal construct, and the nested stacks inside it", () => {
    const providerStack = (fqn: string): TestNestedStack => ({
      fqn,
      parameters: { BucketArn: getAtt("Bucket") },
      resources: handler("Kc", "Handler"),
      nested: { Deeper: { resources: handler("Deep", "Handler") } },
    });
    const withProviders = (at: string): GenerateInput =>
      multiStackAssembly({
        S: {
          resources: user,
          fqns: FQNS,
          nested: {
            [`${at}${EKS_KUBECTL_PROVIDER}`]: providerStack(KUBECTL_PROVIDER),
            [`${at}${EKS_CLUSTER_PROVIDER}`]: providerStack(NESTED_STACK),
          },
        },
      });
    expect(generate(withProviders(""))).toEqual(baseline());
    const elsewhere = generate(withProviders("Wrapper/")).model;
    expect(elsewhere).toContain(`cdkPath 'S/Wrapper/${EKS_KUBECTL_PROVIDER}/Handler/Handler'`);
    expect(elsewhere).toContain(
      `cdkPath 'S/Wrapper/${EKS_CLUSTER_PROVIDER}/Deeper/Handler/Handler'`,
    );
  });

  it("drops what only a hidden nested stack's handler uses through Parameters, as if the stack were plain", () => {
    const shared: Record<string, TestResource> = {
      Layer: { type: "AWS::Lambda::LayerVersion", path: "kubectl/Resource" },
      HandlerRole: { type: "AWS::IAM::Role", path: "Cluster/HandlerRole/Resource" },
      HandlerPolicy: policy("Cluster/HandlerRole/DefaultPolicy/Resource", ["HandlerRole"]),
    };
    const handlerFn = (layer: Json, role: Json): TestResource => ({
      type: "AWS::Lambda::Function",
      path: "Handler/Resource",
      properties: { Layers: [layer], Role: role },
    });
    const flat = generate(
      multiStackAssembly({
        S: {
          resources: {
            ...shared,
            Handler: {
              ...handlerFn({ Ref: "Layer" }, getAtt("HandlerRole")),
              path: `${EKS_KUBECTL_PROVIDER}/Handler/Resource`,
            },
          },
          fqns: { [EKS_KUBECTL_PROVIDER]: KUBECTL_PROVIDER },
        },
      }),
    );
    const nested = generate(
      multiStackAssembly({
        S: {
          resources: shared,
          nested: {
            [EKS_KUBECTL_PROVIDER]: {
              fqn: KUBECTL_PROVIDER,
              parameters: { LayerArn: { Ref: "Layer" }, RoleArn: getAtt("HandlerRole") },
              resources: { Handler: handlerFn({ Ref: "LayerArn" }, { Ref: "RoleArn" }) },
            },
          },
        },
      }),
    );
    expect(nested).toEqual(flat);
    expect(nested.model).not.toContain("kubectl");
    expect(nested.warnings).toEqual([]);
  });

  it("drops a user's reference to a hidden handler without a warning", () => {
    const rule: TestResource = {
      type: "AWS::Events::Rule",
      path: "Rule/Resource",
      properties: { Targets: [{ Id: "t", Arn: getAtt("LrFn") }] },
    };
    const grant = policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"], getAtt("LrFn"));
    const input = asm({ ...user, ...handler("Lr", `LogRetention${HEX}`), Rule: rule, grant });
    const { model, warnings } = generate(input);
    expect(warnings).toEqual([]);
    expect(model).not.toContain("LogRetention");
    expect(model).not.toContain(" -[");
  });

  it("drops a user's reference to a hidden handler that is built with pseudo parameters without a warning", () => {
    const values: Json[] = [
      {
        "Fn::Join": [
          "",
          [
            "arn:",
            { Ref: "AWS::Partition" },
            ":lambda:",
            { Ref: "AWS::Region" },
            ":",
            { Ref: "AWS::AccountId" },
            ":function:",
            { Ref: "LrFn" },
          ],
        ],
      },
      {
        "Fn::Sub": "arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${LrFn}",
      },
    ];
    for (const value of values) {
      const rule: TestResource = {
        type: "AWS::Events::Rule",
        path: "Rule/Resource",
        properties: { Targets: [{ Id: "t", Arn: value }] },
      };
      const grant = policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"], value);
      const input = asm({ ...user, ...handler("Lr", `LogRetention${HEX}`), Rule: rule, grant });
      const { model, warnings } = generate(input);
      expect(warnings).toEqual([]);
      expect(model).not.toContain(" -[");
    }
  });

  it("drops an import of a hidden handler from another stack without a warning", () => {
    const outputs = {
      HandlerArn: { Value: getAtt("LrFn"), Export: { Name: "Lr:Arn" } },
    };
    const consumer = {
      resources: {
        ...user,
        grant: policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"], {
          "Fn::ImportValue": "Lr:Arn",
        }),
      },
    };
    const { warnings } = generate(
      multiStackAssembly({
        Prov: {
          resources: { ...handler("Lr", `LogRetention${HEX}`) },
          fqns: FQNS,
          outputs,
        },
        Use: consumer,
      }),
    );
    expect(warnings).toEqual([]);
    const pseudo = {
      HandlerArn: {
        Value: { "Fn::Sub": "${LrFn.Arn}:${AWS::Region}" },
        Export: { Name: "Lr:Arn" },
      },
    };
    expect(
      generate(
        multiStackAssembly({
          Prov: {
            resources: { ...handler("Lr", `LogRetention${HEX}`) },
            fqns: FQNS,
            outputs: pseudo,
          },
          Use: consumer,
        }),
      ).warnings,
    ).toEqual([]);

    const mixed = {
      Value: { "Fn::Join": [",", [getAtt("LrFn"), getAtt("Bucket"), getAtt("Fn")]] },
      Export: { Name: "Lr:Arn" },
    };
    const both = generate(
      multiStackAssembly({
        Prov: {
          resources: { ...user, ...handler("Lr", `LogRetention${HEX}`) },
          fqns: FQNS,
          outputs: { HandlerArn: mixed },
        },
        Use: consumer,
      }),
    );
    expect(both.warnings).toEqual([
      `IAM policy grant: resource {"Fn::ImportValue":"Lr:Arn"} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
  });

  it("hides an import only when the export its Stage, or else the whole assembly, resolves it to names hidden resources", () => {
    const literal = { HandlerArn: { Value: "arn:aws:s3:::literal", Export: { Name: "Lr:Arn" } } };
    const hiddenExport = { HandlerArn: { Value: getAtt("LrFn"), Export: { Name: "Lr:Arn" } } };
    const consumer = {
      resources: {
        ...user,
        grant: policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"], {
          "Fn::ImportValue": "Lr:Arn",
        }),
      },
    };
    const warning = `IAM policy grant: resource {"Fn::ImportValue":"Lr:Arn"} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`;
    const consumerB = {
      resources: {
        ...user,
        grantB: policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"], {
          "Fn::ImportValue": "Lr:Arn",
        }),
      },
    };
    const warningB = warning.replace("policy grant:", "policy grantB:");
    const b = { Prov: { resources: {}, outputs: literal }, Use: consumerB };
    expect(generate(stagedAssembly({ B: b })).warnings).toEqual([warningB]);
    const prov = {
      resources: handler("Lr", `LogRetention${HEX}`),
      fqns: FQNS,
      outputs: hiddenExport,
    };
    expect(generate(stagedAssembly({ A: { Prov: prov, Use: consumer }, B: b })).warnings).toEqual([
      warningB,
    ]);
    expect(generate(stagedAssembly({ A: { Prov: prov }, B: { Use: consumerB } })).warnings).toEqual(
      [],
    );
    const twice = { Prov: prov, Other: { resources: {}, outputs: literal }, Use: consumerB };
    expect(generate(stagedAssembly({ B: twice })).warnings).toEqual([warningB]);
  });

  it("still warns about the other values beside a reference to a hidden handler", () => {
    const rule: TestResource = {
      type: "AWS::Events::Rule",
      path: "Rule/Resource",
      properties: {
        Targets: [
          { Id: "a", Arn: getAtt("LrFn") },
          {
            Id: "b",
            Arn: { "Fn::Join": [",", [getAtt("LrFn"), { "Fn::ImportValue": "Nowhere" }]] },
          },
        ],
      },
    };
    const join = { "Fn::Join": [",", [getAtt("LrFn"), { "Fn::ImportValue": "Nowhere" }]] };
    const grant = policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"], join);
    const input = asm({ ...user, ...handler("Lr", `LogRetention${HEX}`), Rule: rule, grant });
    expect(generate(input).warnings).toEqual([
      "Event source Rule (AWS::Events::Rule): Targets.Arn is not in this stack; no relation inferred.",
      `IAM policy grant: resource ${JSON.stringify(join)} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
  });

  it("finds a handler without path metadata by its logical id in tree.json", () => {
    const input = asm({ ...user, ...handler("Lr", `LogRetention${HEX}`) });
    interface Node {
      children: Record<string, Node>;
      attributes?: Json;
    }
    const template = input.files["S.template.json"] as {
      Resources: Record<string, { Metadata?: Json }>;
    };
    delete (template.Resources.LrFn as { Metadata?: Json }).Metadata;
    delete (template.Resources.Bucket as { Metadata?: Json }).Metadata;
    const stack = (input.files["tree.json"] as unknown as { tree: Node }).tree.children.S as Node;
    ((stack.children[`LogRetention${HEX}`] as Node).children.Handler as Node).attributes = {
      "aws:cdk:cloudformation:logicalId": "LrFn",
    };
    ((stack.children.Bucket as Node).children.Resource as Node).attributes = {
      "aws:cdk:cloudformation:logicalId": "Bucket",
    };
    expect(generate(input).model).toBe(baseline().model);
  });

  it("keeps a construct of the same name below another construct, and policies that also name a user role", () => {
    const nested = asm({ ...user, ...handler("Lr", `Group/LogRetention${HEX}`) });
    expect(generate(nested).model).toContain(`/Group/LogRetention${HEX}/Handler'`);

    const shared = asm({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      Shared: policy("Shared/Resource", ["LrRole", "FnRole"]),
    });
    expect(generate(shared).model).toContain("fn -[write]-> bucket");
  });
});

describe("hideInternal", () => {
  it("hides only resources of internal constructs unless told to hide all", () => {
    const input = asm({
      Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
      Retention: { type: "AWS::Lambda::Function", path: `LogRetention${HEX}/Resource` },
      // No construct path: generate rejects it later, and hideInternal leaves it alone.
      Unplaced: { type: "AWS::SQS::Queue" },
    });
    const { tree, template } = onlyStack(input);
    const scope = {
      root: tree.children.find((child) => child.id === "S") as TreeNode,
      paths: new Map(
        template.resources.flatMap(({ logicalId, path }) => (path ? [[logicalId, path]] : [])),
      ),
    };
    expect([...hideInternal(scope, template).reasons.keys()]).toEqual(["Retention"]);
    expect([...hideInternal(scope, template, { all: true }).reasons.keys()].sort()).toEqual([
      "Q",
      "Retention",
      "Unplaced",
    ]);
  });
});

describe("a handler that a stack and its nested stack both create", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  /** Each stack gets its own AwsCustomResource singleton, under the same logical id. */
  const synth = (pathMetadata: boolean): GenerateInput => {
    const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-internal-nested-"));
    dirs.push(outdir);
    const app = new App({
      outdir,
      analyticsReporting: false,
      context: {
        "aws:cdk:enable-path-metadata": pathMetadata,
        "aws:cdk:enable-asset-metadata": true,
      },
    });
    const call = (scope: Construct) =>
      new AwsCustomResource(scope, "Lookup", {
        onUpdate: {
          service: "SSM",
          action: "getParameter",
          parameters: { Name: "/app/name" },
          physicalResourceId: PhysicalResourceId.of("name"),
        },
        policy: AwsCustomResourcePolicy.fromSdkCalls({
          resources: AwsCustomResourcePolicy.ANY_RESOURCE,
        }),
        installLatestAwsSdk: false,
      });
    const stack = new Stack(app, "S");
    call(stack);
    call(new NestedStack(stack, "N"));
    app.synth();
    return loadAssembly(outdir);
  };
  it("is hidden in both templates, with or without path metadata", () => {
    const withPaths = synth(true);
    const expected = generate(withPaths);
    expect(expected.model).not.toContain("AWS679f53fac002430cb0da5b7982bd2287");
    expect(generate(synth(false))).toEqual(expected);
  });
});
