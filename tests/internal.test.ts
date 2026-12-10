import { describe, expect, it } from "vite-plus/test";
import { generate, InputError } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { CDK_PROVIDER_FQN, isInternalConstruct } from "../src/core/registry.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const HEX = "aae0aa3c5b4d4f87b02d85b201efdd8a";
const AUTO_DELETE = "Custom::S3AutoDeleteObjectsCustomResourceProvider";
const getAtt = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });

describe("internal construct ids", () => {
  it.each([
    [`LogRetention${HEX}`, undefined],
    [`BucketNotificationsHandler${HEX}`, "constructs.Construct"],
    ["AWS679f53fac002430cb0da5b7982bd2287", "aws-cdk-lib.aws_lambda.Function"],
    [AUTO_DELETE, CDK_PROVIDER_FQN],
    ["AWSCDKCfnUtilsProviderCustomResourceProvider", CDK_PROVIDER_FQN],
    ["AWSCDK.TriggerCustomResourceProviderCustomResourceProvider", CDK_PROVIDER_FQN],
  ])("hides %s (%s)", (id, fqn) => expect(isInternalConstruct(id, fqn)).toBe(true));

  it.each([
    ["LogRetention", undefined],
    [`LogRetention${HEX.slice(1)}`, undefined],
    [`LogRetention${HEX}0`, undefined],
    [`LogRetention${HEX.toUpperCase()}`, undefined],
    [`LogRetention${HEX.slice(1)}g`, undefined],
    [`XLogRetention${HEX}`, undefined],
    [`BucketNotificationsHandler${HEX.slice(1)}`, undefined],
    [`BucketNotificationsHandler${HEX}0`, undefined],
    [`BucketNotificationsHandler${HEX.slice(1)}g`, undefined],
    [`XBucketNotificationsHandler${HEX}`, undefined],
    ["AWS679f53fac002430cb0da5b7982bd2287X", undefined],
    ["XAWS679f53fac002430cb0da5b7982bd2287", undefined],
    ["Custom::MineCustomResourceProvider", "aws-cdk-lib.CustomResourceProvider"],
    [AUTO_DELETE, undefined],
    [`${AUTO_DELETE}X`, CDK_PROVIDER_FQN],
    ["Handler", CDK_PROVIDER_FQN],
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
  const providers = { [AUTO_DELETE]: CDK_PROVIDER_FQN };
  const baseline = generate(assembly(user));

  it("leaves no element, relation or warning from the handlers and their policies", () => {
    const input = assembly(
      {
        ...user,
        ...handler("Lr", `LogRetention${HEX}`),
        ...handler("Prov", AUTO_DELETE),
        BucketPolicyOnProviderRole: policy("Bucket/Notifications/HandlerPolicy/Resource", [
          "ProvRole",
        ]),
      },
      "S",
      providers,
    );
    expect(generate(input)).toEqual(baseline);
  });

  it("drops what only a handler uses: a user's role it runs with, and managed policies on its role", () => {
    const input = assembly({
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
    const template = input.templates["S.template.json"] as {
      Resources: Record<string, { Properties?: Record<string, Json> }>;
    };
    (template.Resources.LrRole as { Properties?: Json }).Properties = {
      ManagedPolicyArns: [{ Ref: "LrRoleExtra" }],
    };
    expect(generate(input)).toEqual(baseline);
  });

  it("keeps the policies of a user's role that a user's resource also runs with, or that nothing runs with", () => {
    const shared = assembly({ ...user, ...handler("Lr", `LogRetention${HEX}`, getAtt("FnRole")) });
    expect(generate(shared).model).toBe(baseline.model);
    const withPolicy = (resources: Record<string, TestResource>) =>
      generate(
        assembly({
          ...resources,
          FnPolicy: policy("Fn/ServiceRole/DefaultPolicy/Resource", ["FnRole"]),
        }),
      );
    expect(
      withPolicy({ ...user, ...handler("Lr", `LogRetention${HEX}`, getAtt("FnRole")) }),
    ).toEqual(withPolicy(user));
    const orphan = { ...user, Orphan: { type: "AWS::IAM::Role", path: "Orphan/Resource" } };
    const orphanPolicy = { OrphanPolicy: policy("Orphan/DefaultPolicy/Resource", ["Orphan"]) };
    expect(
      generate(assembly({ ...orphan, ...orphanPolicy, ...handler("Lr", `LogRetention${HEX}`) }))
        .warnings,
    ).toEqual([
      "IAM policy OrphanPolicy: no element in this stack uses its roles; no relation inferred.",
    ]);
  });

  it("leaves a resource with neither path metadata nor a tree.json id to extract's error", () => {
    const input = assembly({ ...user, ...handler("Lr", `LogRetention${HEX}`) });
    const template = input.templates["S.template.json"] as {
      Resources: Record<string, { Metadata?: Json }>;
    };
    delete (template.Resources.Bucket as { Metadata?: Json }).Metadata;
    expect(() => generate(input)).toThrow(InputError);
  });

  it("keeps a managed policy that a user's role also lists", () => {
    const input = assembly({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      Shared: {
        type: "AWS::IAM::ManagedPolicy",
        path: "Shared/Resource",
        properties: { Roles: [{ Ref: "LrRole" }], PolicyDocument: statement(getAtt("Bucket")) },
      },
    });
    const template = input.templates["S.template.json"] as {
      Resources: Record<string, { Properties?: Record<string, Json> }>;
    };
    (template.Resources.FnRole as { Properties?: Json }).Properties = {
      ManagedPolicyArns: [{ Ref: "Shared" }],
    };
    expect(generate(input).model).toContain("fn -[write]-> bucket");
  });

  it("keeps a user's own provider, which has the same id shape but another fqn", () => {
    const input = assembly(
      { ...user, ...handler("Mine", "Custom::MineCustomResourceProvider") },
      "S",
      { "Custom::MineCustomResourceProvider": "aws-cdk-lib.CustomResourceProvider" },
    );
    expect(generate(input).model).toContain("'Custom::MineCustomResourceProvider/Handler'");
  });

  it("finds a handler without path metadata by its logical id in tree.json", () => {
    const input = assembly({ ...user, ...handler("Lr", `LogRetention${HEX}`) });
    interface Node {
      children: Record<string, Node>;
      attributes?: Json;
    }
    const template = input.templates["S.template.json"] as {
      Resources: Record<string, { Metadata?: Json }>;
    };
    delete (template.Resources.LrFn as { Metadata?: Json }).Metadata;
    delete (template.Resources.Bucket as { Metadata?: Json }).Metadata;
    const stack = (input.tree as unknown as { tree: Node }).tree.children.S as Node;
    ((stack.children[`LogRetention${HEX}`] as Node).children.Handler as Node).attributes = {
      "aws:cdk:cloudformation:logicalId": "LrFn",
    };
    ((stack.children.Bucket as Node).children.Resource as Node).attributes = {
      "aws:cdk:cloudformation:logicalId": "Bucket",
    };
    expect(generate(input).model).toBe(baseline.model);
  });

  it("keeps a construct of the same name below another construct, and policies that also name a user role", () => {
    const nested = assembly({ ...user, ...handler("Lr", `Group/LogRetention${HEX}`) });
    expect(generate(nested).model).toContain(`'Group/LogRetention${HEX}/Handler'`);

    const shared = assembly({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      Shared: policy("Shared/Resource", ["LrRole", "FnRole"]),
    });
    expect(generate(shared).model).toContain("fn -[write]-> bucket");
  });
});
