import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { isInternalConstruct } from "../src/core/registry.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const HEX = "aae0aa3c5b4d4f87b02d85b201efdd8a";
const getAtt = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });

describe("internal construct ids", () => {
  it.each([
    `LogRetention${HEX}`,
    `BucketNotificationsHandler${HEX}`,
    "AWS679f53fac002430cb0da5b7982bd2287",
    "Custom::S3AutoDeleteObjectsCustomResourceProvider",
    "Custom::CrossRegionExportWriterCustomResourceProvider",
    "Custom::XCustomResourceProvider",
  ])("hides %s", (id) => expect(isInternalConstruct(id)).toBe(true));

  it.each([
    "LogRetention",
    `LogRetention${HEX.slice(1)}`,
    `LogRetention${HEX}0`,
    `LogRetention${HEX.toUpperCase()}`,
    `LogRetention${HEX.slice(1)}g`,
    `XLogRetention${HEX}`,
    `BucketNotificationsHandler${HEX.slice(1)}`,
    `BucketNotificationsHandler${HEX}0`,
    `BucketNotificationsHandler${HEX.slice(1)}g`,
    `XBucketNotificationsHandler${HEX}`,
    "AWS679f53fac002430cb0da5b7982bd2287X",
    "XAWS679f53fac002430cb0da5b7982bd2287",
    "Custom::CustomResourceProvider",
    "Custom::XCustomResourceProviderX",
    "XCustom::XCustomResourceProvider",
    "MyCustomResourceProvider",
    "Handler",
  ])("keeps %s", (id) => expect(isInternalConstruct(id)).toBe(false));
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
  const handler = (prefix: string, id: string): Record<string, TestResource> => ({
    [`${prefix}Fn`]: {
      type: "AWS::Lambda::Function",
      path: `${id}/Handler`,
      properties: { Role: getAtt(`${prefix}Role`) },
    },
    [`${prefix}Role`]: { type: "AWS::IAM::Role", path: `${id}/Role` },
    [`${prefix}Policy`]: {
      type: "AWS::IAM::Policy",
      path: `${id}/Role/DefaultPolicy/Resource`,
      properties: {
        Roles: [{ Ref: `${prefix}Role` }],
        PolicyDocument: { Statement: [{ Effect: "Allow", Action: "s3:PutObject", Resource: "*" }] },
      },
    },
  });

  it("leaves no element, relation or warning from the handlers and their policies", () => {
    const input = assembly({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      ...handler("Prov", "Custom::S3AutoDeleteObjectsCustomResourceProvider"),
      // Placed under the user's bucket, attached only to the handler's role.
      HandlerPolicy: {
        type: "AWS::IAM::Policy",
        path: "Bucket/Notifications/HandlerPolicy/Resource",
        properties: {
          Roles: [{ Ref: "ProvRole" }],
          PolicyDocument: {
            Statement: [{ Effect: "Allow", Action: "s3:PutObject", Resource: getAtt("Bucket") }],
          },
        },
      },
    });
    expect(generate(input)).toEqual(generate(assembly(user)));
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
    const stack = (input.tree as unknown as { tree: Node }).tree.children.S as Node;
    const handlerNode = (stack.children[`LogRetention${HEX}`] as Node).children.Handler as Node;
    handlerNode.attributes = { "aws:cdk:cloudformation:logicalId": "LrFn" };
    // A user resource found the same way stays.
    delete (template.Resources.Bucket as { Metadata?: Json }).Metadata;
    ((stack.children.Bucket as Node).children.Resource as Node).attributes = {
      "aws:cdk:cloudformation:logicalId": "Bucket",
    };
    expect(generate(input).model).toBe(generate(assembly(user)).model);
  });

  it("keeps a construct of the same name below another construct, and policies that also name a user role", () => {
    const nested = assembly({ ...user, ...handler("Lr", `Group/LogRetention${HEX}`) });
    expect(generate(nested).model).toContain(`'Group/LogRetention${HEX}/Handler'`);

    const shared = assembly({
      ...user,
      ...handler("Lr", `LogRetention${HEX}`),
      Shared: {
        type: "AWS::IAM::Policy",
        path: "Shared/Resource",
        properties: {
          Roles: [{ Ref: "LrRole" }, { Ref: "FnRole" }],
          PolicyDocument: {
            Statement: [{ Effect: "Allow", Action: "s3:PutObject", Resource: getAtt("Bucket") }],
          },
        },
      },
    });
    expect(generate(shared).model).toContain("fn -[write]-> bucket");
  });
});
