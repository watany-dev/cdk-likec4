import { describe, expect, it } from "vite-plus/test";
import { importKey, literalText, outputKey, referencedIds } from "../src/core/cfn-values.js";

describe("referencedIds", () => {
  it("names a stack output read with either Fn::GetAtt form by its outputKey alone", () => {
    expect(referencedIds({ "Fn::GetAtt": ["N", "Outputs.QArn"] })).toEqual([
      outputKey("N", "QArn"),
    ]);
    expect(referencedIds({ "Fn::GetAtt": "N.Outputs.QArn" })).toEqual([outputKey("N", "QArn")]);
    expect(referencedIds({ "Fn::GetAtt": ["N", "OutputsX"] })).toEqual(["N"]);
  });
  it("reads Ref, both Fn::GetAtt forms, Fn::Join and Fn::Sub", () => {
    expect(referencedIds({ Ref: "A" })).toEqual(["A"]);
    expect(referencedIds({ "Fn::GetAtt": ["B", "Arn"] })).toEqual(["B"]);
    expect(referencedIds({ "Fn::GetAtt": "C.Arn" })).toEqual(["C"]);
    expect(referencedIds({ "Fn::GetAtt": "C" })).toEqual(["C"]);
    // A crossRegionReferences reader attribute is its SSM path, read as an import of that name.
    expect(referencedIds({ "Fn::GetAtt": ["Reader", "/cdk/exports/E/x"] })).toEqual([
      importKey("/cdk/exports/E/x"),
    ]);
    expect(referencedIds({ "Fn::GetAtt": ["R", "cdk/exports/E/x"] })).toEqual(["R"]);
    expect(referencedIds({ "Fn::GetAtt": ["R", 1] })).toEqual(["R"]);
    expect(referencedIds({ "Fn::Join": ["", [{ "Fn::GetAtt": ["D", "Arn"] }, "/*"]] })).toEqual([
      "D",
    ]);
    expect(
      referencedIds({ "Fn::Sub": "arn:${AWS::Partition}:x:${E}/${F.Arn}/${!Literal}" }),
    ).toEqual(["E", "F"]);
    expect(referencedIds({ "Fn::Sub": ["${G}/${Local}", { Local: { Ref: "H" } }] })).toEqual([
      "G",
      "H",
    ]);
    expect(referencedIds({ "Fn::Sub": [1, []] })).toEqual([]);
    expect(referencedIds({ "Fn::Select": [0, [{ Ref: "I" }]], Ref: 3, "Fn::GetAtt": [1] })).toEqual(
      ["I"],
    );
    expect(referencedIds(["*", 1, null, true])).toEqual([]);
    // A pseudo parameter is not a logical id.
    expect(
      referencedIds({
        "Fn::Join": ["", [{ Ref: "AWS::Region" }, { "Fn::Sub": "${AWS::AccountId}" }]],
      }),
    ).toEqual([]);
    expect(referencedIds(undefined)).toEqual([]);
  });
  it("names a literal Fn::ImportValue by a key no logical id can equal, and reads inside a computed one", () => {
    expect(referencedIds({ "Fn::ImportValue": "Data:Arn" })).toEqual([importKey("Data:Arn")]);
    expect(importKey("Data:Arn")).not.toMatch(/^[A-Za-z0-9]+$/);
    expect(importKey("A")).not.toBe(importKey("B"));
    expect(referencedIds({ "Fn::ImportValue": { "Fn::Sub": "${Env}-arn" } })).toEqual(["Env"]);
  });
});

describe("literalText", () => {
  it("joins literals and pseudo parameters, and gives up on anything else", () => {
    const region = (name: string) => (name === "AWS::Region" ? "us-east-1" : "?");
    expect(literalText("arn:aws:s3:::b")).toBe("arn:aws:s3:::b");
    expect(literalText({ Ref: "AWS::Region" })).toBe("*");
    expect(literalText({ Ref: "AWS::Region" }, region)).toBe("us-east-1");
    expect(literalText({ "Fn::Sub": "arn:${AWS::Partition}:sqs:${AWS::Region}:1:q" }, region)).toBe(
      "arn:?:sqs:us-east-1:1:q",
    );
    expect(
      literalText({
        "Fn::Join": [":", ["arn", { Ref: "AWS::Partition" }, { "Fn::Join": ["", ["s", "3"]] }]],
      }),
    ).toBe("arn:*:s3");
    expect(literalText({ Ref: "Bucket" })).toBeUndefined();
    expect(literalText({ "Fn::Sub": "arn:${Bucket}" })).toBeUndefined();
    expect(literalText({ "Fn::Sub": ["${X}:${AWS::Region}", { X: "arn" }] }, region)).toBe(
      "arn:us-east-1",
    );
    expect(literalText({ "Fn::Sub": ["arn:${X}", { X: { Ref: "Bucket" } }] })).toBeUndefined();
    expect(literalText({ "Fn::Join": [":", ["a", { Ref: "Bucket" }]] })).toBeUndefined();
    expect(literalText({ "Fn::Join": [1, ["a"]] })).toBeUndefined();
    expect(literalText({ "Fn::Sub": "key/${!aws:username}/*" })).toBe("key/${aws:username}/*");
    expect(literalText({ "Fn::Join": [":", "a"] })).toBeUndefined();
    expect(literalText({ "Fn::Join": ":" })).toBeUndefined();
    expect(literalText({ Ref: "AWS::Region", Other: "x" })).toBeUndefined();
    expect(literalText({ "Fn::GetAtt": ["B", "Arn"] })).toBeUndefined();
    expect(literalText(1)).toBeUndefined();
    expect(literalText(["a"])).toBeUndefined();
  });
});
