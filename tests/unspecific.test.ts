import { describe, expect, it } from "vite-plus/test";
import { actionsWithoutResourceTypes, arnResourceFormats } from "../src/core/iam-actions.js";
import {
  hasNoResourceTypes,
  isAwsManagedKey,
  isBootstrapAsset,
  isWildcardArn,
} from "../src/core/unspecific.js";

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

describe("isBootstrapAsset", () => {
  const sub = (text: string) => ({ "Fn::Sub": text }) as never;

  it("is true for the bootstrap bucket, its objects and the container repository, with any qualifier", () => {
    expect(isBootstrapAsset("arn:aws:s3:::cdk-hnb659fds-assets-123456789012-ap-northeast-1")).toBe(
      true,
    );
    expect(isBootstrapAsset("arn:aws:s3:::cdk-custom1-assets-123456789012-us-east-1/*")).toBe(true);
    expect(
      isBootstrapAsset(
        "arn:aws:ecr:us-east-1:123456789012:repository/cdk-hnb659fds-container-assets-123456789012-us-east-1",
      ),
    ).toBe(true);
    expect(
      isBootstrapAsset(
        sub("arn:${AWS::Partition}:s3:::cdk-my_q-1-assets-${AWS::AccountId}-${AWS::Region}/*"),
      ),
    ).toBe(true);
    expect(
      isBootstrapAsset(
        join(
          "arn:",
          pseudo("Partition"),
          ":ecr:",
          pseudo("Region"),
          ":",
          pseudo("AccountId"),
          ":repository/cdk-q-container-assets-",
          pseudo("AccountId"),
          "-",
          pseudo("Region"),
        ),
      ),
    ).toBe(true);
  });

  it("is true in every partition's region names", () => {
    for (const region of ["us-gov-west-1", "cn-north-1", "us-isob-east-1", "eusc-de-east-1"]) {
      const suffix = `123456789012-${region}`;
      expect(isBootstrapAsset(`arn:aws:s3:::cdk-q-assets-${suffix}`)).toBe(true);
      expect(isBootstrapAsset(`arn:aws:s3:::cdk-q-assets-${suffix}/*`)).toBe(true);
      expect(
        isBootstrapAsset(
          `arn:aws:ecr:${region}:123456789012:repository/cdk-q-container-assets-${suffix}`,
        ),
      ).toBe(true);
    }
  });

  it("is false for a name that ends in words shaped like a region but for its first part", () => {
    for (const end of ["prod-copy-1", "eus-de-east-1", "xeusc-de-east-1", "eusc-1"])
      expect(isBootstrapAsset(`arn:aws:s3:::cdk-q-assets-123456789012-${end}`)).toBe(false);
  });

  it("is false for other names, services, and names built from references", () => {
    expect(isBootstrapAsset("arn:aws:s3:::my-assets-123456789012-us-east-1")).toBe(false);
    expect(isBootstrapAsset("arn:aws:s3:::cdk-q-assets-123456789012-us-east-1-copy")).toBe(false);
    expect(isBootstrapAsset("arn:aws:s3:::cdk-q-assets-12345-us-east-1")).toBe(false);
    expect(isBootstrapAsset("arn:aws:s3:::cdk--assets-123456789012-us-east-1")).toBe(false);
    expect(isBootstrapAsset("arn:aws:s3:::xcdk-q-assets-123456789012-us-east-1")).toBe(false);
    expect(isBootstrapAsset("arn:aws:s3:::cdk-q-container-assets-123456789012-us-east-1")).toBe(
      false,
    );
    expect(
      isBootstrapAsset(
        "arn:aws:ecr:us-east-1:123456789012:repository/cdk-q-assets-123456789012-us-east-1",
      ),
    ).toBe(false);
    expect(
      isBootstrapAsset(
        "arn:aws:ecr:us-east-1:123456789012:repository/cdk-q-container-assets-123456789012-us-east-1/x",
      ),
    ).toBe(false);
    expect(isBootstrapAsset("cdk-q-assets-123456789012-us-east-1")).toBe(false);
    expect(isBootstrapAsset(sub("arn:aws:s3:::cdk-q-assets-${Account}-us-east-1"))).toBe(false);
    expect(isBootstrapAsset(join("arn:aws:s3:::cdk-q-assets-", { Ref: "Account" }, "-r"))).toBe(
      false,
    );
    expect(isBootstrapAsset({ Ref: "Bucket" })).toBe(false);
  });
});
