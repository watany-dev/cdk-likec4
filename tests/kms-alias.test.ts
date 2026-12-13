import { describe, expect, it } from "vite-plus/test";
import type { CfnResource } from "../src/core/assembly.js";
import type { Json } from "../src/core/ir.js";
import { refAliases } from "../src/core/kms-alias.js";

const alias = (logicalId: string, name: Json): CfnResource => ({
  logicalId,
  type: "AWS::KMS::Alias",
  properties: { AliasName: name, TargetKeyId: { "Fn::GetAtt": ["Key", "Arn"] } },
});
const user = (value: Json): CfnResource => ({
  logicalId: "Q",
  type: "AWS::SQS::Queue",
  properties: { KmsMasterKeyId: value },
});
/** The queue's key value after the rewrite, with the template's one alias `alias/app`. */
const rewritten = (value: Json, aliasName: Json = "alias/app") =>
  refAliases([alias("A", aliasName), user(value)])[1]?.properties.KmsMasterKeyId;

const pseudoJoin = (...parts: Json[]): Json => ({ "Fn::Join": ["", parts] });

describe("refAliases", () => {
  it("reads the alias name alone or at the end of a literal alias ARN", () => {
    expect(rewritten("alias/app")).toEqual({ Ref: "A" });
    expect(rewritten("arn:aws:kms:us-east-1:123456789012:alias/app")).toEqual({ Ref: "A" });
    expect(rewritten("arn:aws:kms:us-east-1:123456789012:alias/app/x")).toBe(
      "arn:aws:kms:us-east-1:123456789012:alias/app/x",
    );
    expect(rewritten("arn:aws:kms:us-east-1:123456789012:key/alias/app")).toBe(
      "arn:aws:kms:us-east-1:123456789012:key/alias/app",
    );
    expect(rewritten("arn:aws:s3:us-east-1:123456789012:alias/app")).toBe(
      "arn:aws:s3:us-east-1:123456789012:alias/app",
    );
    expect(rewritten("xalias/app")).toBe("xalias/app");
    expect(rewritten("alias/other")).toBe("alias/other");
    expect(rewritten("alias/app\nx")).toBe("alias/app\nx");
  });

  it("joins literals and pseudo parameters with the Fn::Join separator", () => {
    const arn = pseudoJoin(
      "arn:",
      { Ref: "AWS::Partition" },
      ":kms:",
      { Ref: "AWS::Region" },
      ":",
      { Ref: "AWS::AccountId" },
      ":alias/app",
    );
    expect(rewritten(arn)).toEqual({ Ref: "A" });
    expect(rewritten({ "Fn::Join": [":", ["arn", "aws", "kms", "r", "1", "alias/app"]] })).toEqual({
      Ref: "A",
    });
    expect(rewritten({ "Fn::Join": ["/", ["alias", "app"]] })).toEqual({ Ref: "A" });
    expect(rewritten({ "Fn::Join": ["-", ["alias", "app"]] })).toEqual({
      "Fn::Join": ["-", ["alias", "app"]],
    });
  });

  it("lets a pseudo parameter stand for something, never for nothing or another resource", () => {
    for (const value of [
      pseudoJoin("arn:aws:kms:", { Ref: "Param" }, ":1:alias/app"),
      pseudoJoin("alias/app", { Ref: "AWS::Region" }),
      { "Fn::Sub": "alias/app${AWS::Region}" },
      { "Fn::Other": ["", ["x", "alias/app"]] },
    ])
      expect(rewritten(value)).not.toEqual({ Ref: "A" });
    expect(
      refAliases([
        { logicalId: "N", type: "AWS::SSM::Parameter", properties: { AliasName: "alias/app" } },
        user("alias/app"),
      ])[1]?.properties.KmsMasterKeyId,
    ).toBe("alias/app");
  });

  it("reads Fn::Sub whose variables are all pseudo parameters", () => {
    expect(
      rewritten({
        "Fn::Sub": "arn:${AWS::Partition}:kms:${AWS::Region}:${AWS::AccountId}:alias/app",
      }),
    ).toEqual({ Ref: "A" });
    expect(rewritten({ "Fn::Sub": "alias/app" })).toEqual({ Ref: "A" });
    for (const sub of [
      "arn:${Partition}:kms:r:1:alias/app",
      "${AWS::Partition}$alias/app",
      "arn:${AWS::Partition}:kms:r:1:alias/${Name}",
    ])
      expect(rewritten({ "Fn::Sub": sub })).toEqual({ "Fn::Sub": sub });
    const withVariables = { "Fn::Sub": ["alias/app", { X: "y" }] };
    expect(rewritten(withVariables)).toEqual(withVariables);
  });

  it("leaves values that need another resource or function to read", () => {
    for (const value of [
      pseudoJoin({ Ref: "Param" }, ":alias/app"),
      pseudoJoin({ "Fn::GetAtt": ["Key", "Arn"] }, "alias/app"),
      pseudoJoin(["alias/app"]),
      pseudoJoin(1, "alias/app"),
      { "Fn::Join": [1, ["alias/app"]] },
      { "Fn::Join": ["", "alias/app"] },
      { "Fn::Join": "alias/app" },
      { Ref: "AWS::NoValue", Other: "x" },
      { Ref: 1 },
      {},
      7,
      null,
    ])
      expect(rewritten(value)).toEqual(value);
    // A branch is a whole value; a piece of a joined string is not.
    expect(rewritten({ "Fn::If": ["C", "alias/app", "alias/other"] })).toEqual({
      "Fn::If": ["C", { Ref: "A" }, "alias/other"],
    });
    expect(rewritten({ "Fn::If": ["C", ["alias/app"], ["alias/other"]] })).toEqual({
      "Fn::If": ["C", [{ Ref: "A" }], ["alias/other"]],
    });
    const piece = pseudoJoin({ Ref: "Param" }, "alias/app");
    expect(rewritten({ "Fn::Join": ["", ["alias/app", { Ref: "Param" }]] })).toEqual({
      "Fn::Join": ["", ["alias/app", { Ref: "Param" }]],
    });
    expect(rewritten({ "Fn::Sub": ["${X}", { X: "alias/app" }] })).toEqual({
      "Fn::Sub": ["${X}", { X: "alias/app" }],
    });
    expect(rewritten([piece, "alias/app"])).toEqual([piece, { Ref: "A" }]);
  });

  it("rewrites anywhere in any resource but the aliases, and only for literal alias names", () => {
    const bucket: CfnResource = {
      logicalId: "B",
      type: "AWS::S3::Bucket",
      properties: {
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              ServerSideEncryptionByDefault: {
                KMSMasterKeyID: "alias/app",
                SSEAlgorithm: "aws:kms",
              },
            },
          ],
        },
      },
    };
    const [a, other, b] = refAliases([alias("A", "alias/app"), alias("A2", "alias/app"), bucket]);
    expect(a).toEqual(alias("A", "alias/app"));
    expect(other).toEqual(alias("A2", "alias/app"));
    expect(b?.properties).toEqual({
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          {
            ServerSideEncryptionByDefault: {
              KMSMasterKeyID: { Ref: "A2" },
              SSEAlgorithm: "aws:kms",
            },
          },
        ],
      },
    });
    expect(rewritten("alias/app", { Ref: "Param" })).toBe("alias/app");
    const plain = [user("alias/app")];
    expect(refAliases(plain)).toEqual(plain);
  });

  it("takes alias names only from AWS::KMS::Alias resources", () => {
    const named: CfnResource = {
      logicalId: "Other",
      type: "AWS::Lambda::Alias",
      properties: { AliasName: "alias/app" },
    };
    const queue = user("alias/app");
    expect(refAliases([named, queue])).toEqual([named, queue]);
  });
});
