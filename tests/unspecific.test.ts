import { describe, expect, it } from "vite-plus/test";
import { actionsWithoutResourceTypes, arnResourceFormats } from "../src/core/iam-actions.js";
import { hasNoResourceTypes, isAwsManagedKey, isWildcardArn } from "../src/core/unspecific.js";

const pseudo = (name: string) => ({ Ref: `AWS::${name}` });
const join = (...parts: unknown[]) => ({ "Fn::Join": ["", parts] }) as never;
const prefix = ["arn:", pseudo("Partition"), ":kms:", pseudo("Region"), ":", pseudo("AccountId")];

describe("the generated Service Authorization Reference tables", () => {
  it("hold one sorted line per service, with sorted names and no blanks", () => {
    for (const table of [actionsWithoutResourceTypes(), arnResourceFormats()]) {
      const lines = table.split("\n").filter((line) => line !== "");
      expect(lines.length).toBeGreaterThan(300);
      expect([...lines].sort()).toEqual(lines);
      for (const line of lines) expect(line).toMatch(/^[\w-]+[: ]\S+( \S+)*$/);
    }
  });
});

describe("hasNoResourceTypes", () => {
  it("is true for actions that list no resource type, in any case", () => {
    for (const action of [
      "xray:PutTraceSegments",
      "xray:puttelemetryrecords",
      "ecr:GetAuthorizationToken",
      "logs:CreateLogDelivery",
      "dynamodb:ListStreams",
      "s3:ListAllMyBuckets",
      "sts:GetCallerIdentity",
    ])
      expect(hasNoResourceTypes(action)).toBe(true);
  });

  it("is false for actions with resource types, wildcards and unknown names", () => {
    for (const action of [
      "iam:PassRole",
      "ecs:RegisterTaskDefinition",
      "s3:GetObject",
      "xray:*",
      "xray:Put*",
      "*",
      "nosuch:Action",
      "xray",
    ])
      expect(hasNoResourceTypes(action)).toBe(false);
  });
});

describe("isWildcardArn", () => {
  it("is true when the first name of the resource holds a wildcard", () => {
    expect(isWildcardArn(join(...prefix, ":key/*"))).toBe(true);
    expect(isWildcardArn(join(...prefix, ":alias/?"))).toBe(true);
    expect(
      isWildcardArn({
        "Fn::Sub":
          "arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/*",
      }),
    ).toBe(true);
    expect(isWildcardArn("arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/cwsyn-*")).toBe(
      true,
    );
    expect(isWildcardArn("arn:aws:s3:::*")).toBe(true);
    expect(isWildcardArn("arn:aws:logs:us-east-1:123456789012:log-group:/aws/codebuild/*:*")).toBe(
      true,
    );
    expect(isWildcardArn("arn:aws:secretsmanager:us-east-1:123456789012:secret:db-*")).toBe(true);
    // The `+` of `/domainnames/{}+{}` is text: `api-*` matches only `/domainnames/{}`.
    expect(isWildcardArn("arn:aws:apigateway:us-east-1::/domainnames/api-*")).toBe(true);
  });

  it("is false for a named resource, even with a wildcard below it", () => {
    expect(isWildcardArn("arn:aws:s3:::my-bucket/*")).toBe(false);
    expect(isWildcardArn("arn:aws:lambda:us-east-1:123456789012:function:ping:*")).toBe(false);
    expect(isWildcardArn(join(...prefix, ":key/1234"))).toBe(false);
    expect(isWildcardArn("arn:aws:logs:us-east-1:123456789012:log-group:app:log-stream:*")).toBe(
      false,
    );
    // `:*` after a log group name grants its streams; the name itself is specific.
    expect(isWildcardArn("arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/fn:*")).toBe(
      false,
    );
    // A pseudo parameter names one resource too, whole or as part of a name.
    expect(
      isWildcardArn({
        "Fn::Sub":
          "arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:${AWS::StackName}:*",
      }),
    ).toBe(false);
    // Secrets Manager adds six random characters to a secret's name; `-??????` stands for them.
    expect(
      isWildcardArn("arn:aws:secretsmanager:us-east-1:123456789012:secret:db-password-??????"),
    ).toBe(false);
  });

  it("is false for anything but an ARN of text and pseudo parameters", () => {
    expect(isWildcardArn("*")).toBe(false);
    expect(isWildcardArn("key/*")).toBe(false);
    expect(isWildcardArn("urn:aws:kms:us-east-1:123456789012:key/*")).toBe(false);
    expect(isWildcardArn("arn:aws:nosuch:us-east-1:123456789012:thing/*")).toBe(false);
    expect(isWildcardArn("arn:aws:kms:us-east-1:123456789012:nosuch/*")).toBe(false);
    expect(isWildcardArn(join(...prefix, ":key/", { Ref: "KeyId" }, "*"))).toBe(false);
    expect(isWildcardArn(join(...prefix, ":key/", { "Fn::GetAtt": ["Key", "Arn"] }))).toBe(false);
    expect(isWildcardArn({ "Fn::Sub": "arn:aws:kms:${Region}:123456789012:key/*" })).toBe(false);
    expect(isWildcardArn({ "Fn::Sub": ["arn:aws:kms:x:1:key/*", {}] } as never)).toBe(false);
    expect(isWildcardArn({ "Fn::Join": [":", "arn"] } as never)).toBe(false);
    expect(isWildcardArn({ "Fn::Join": [1, ["arn:aws:kms:x:1:key/*"]] } as never)).toBe(false);
    expect(isWildcardArn({ Ref: "AWS::Region", Extra: 1 } as never)).toBe(false);
    expect(isWildcardArn(1)).toBe(false);
    expect(isWildcardArn(["arn:aws:kms:x:1:key/*"])).toBe(false);
  });
});

describe("isAwsManagedKey", () => {
  it("is true for an alias under the reserved aws/ prefix, bare or as an ARN", () => {
    expect(isAwsManagedKey("alias/aws/sns")).toBe(true);
    expect(isAwsManagedKey(join(...prefix, ":alias/aws/s3"))).toBe(true);
    expect(isAwsManagedKey("arn:aws:kms:us-east-1:123456789012:alias/aws/sqs")).toBe(true);
  });

  it("is false for customer aliases, key ids and references", () => {
    expect(isAwsManagedKey("alias/awsome")).toBe(false);
    expect(isAwsManagedKey("alias/app/aws/x")).toBe(false);
    expect(isAwsManagedKey("x-alias/aws/sns")).toBe(false);
    expect(isAwsManagedKey("arn:aws:kms:us-east-1:123456789012:key/alias/aws/x")).toBe(false);
    expect(isAwsManagedKey("arn:aws:s3:us-east-1:123456789012:alias/aws/x")).toBe(false);
    expect(isAwsManagedKey({ Ref: "Key" })).toBe(false);
  });
});
