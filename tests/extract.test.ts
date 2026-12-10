import { describe, expect, it } from "vite-plus/test";
import { parseTemplate, parseTree, stackLayout } from "../src/core/assembly.js";
import { InputError } from "../src/core/errors.js";
import { extract } from "../src/core/extract.js";
import type { Json } from "../src/core/ir.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

function run(resources: Record<string, TestResource>, tree?: Json) {
  const input = assembly(resources);
  return extract(
    stackLayout(input.manifest),
    parseTree(tree ?? input.tree),
    parseTemplate(input.template, "S.template.json"),
  );
}

function message(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(InputError);
    return (error as Error).message;
  }
  throw new Error("expected an InputError");
}

describe("extract", () => {
  it("builds IR nodes for the stack subtree with levels, parents and resource data", () => {
    const tree = {
      tree: {
        id: "App",
        path: "",
        children: {
          S: {
            id: "S",
            path: "S",
            constructInfo: { fqn: "aws-cdk-lib.Stack" },
            children: {
              B: {
                id: "B",
                path: "S/B",
                constructInfo: { fqn: "aws-cdk-lib.aws_s3.Bucket" },
                children: { Resource: { id: "Resource", path: "S/B/Resource" } },
              },
            },
          },
          Other: { id: "Other", path: "Other" },
        },
      },
    };
    expect(run({ Bucket: { type: "AWS::S3::Bucket", path: "B/Resource" } }, tree)).toEqual({
      schemaVersion: 1,
      stages: ["default"],
      nodes: [
        { id: "S", level: "stack", fqn: "aws-cdk-lib.Stack" },
        { id: "S/B", parent: "S", level: "construct", fqn: "aws-cdk-lib.aws_s3.Bucket" },
        {
          id: "S/B/Resource",
          parent: "S/B",
          level: "resource",
          cfnType: "AWS::S3::Bucket",
          logicalId: "Bucket",
        },
      ],
      edges: [],
    });
  });
  it("stops with a fix when aws:cdk:path metadata is missing", () => {
    expect(message(() => run({ Bucket: { type: "AWS::S3::Bucket" } }))).toMatch(
      /^S\.template\.json resource Bucket has no aws:cdk:path metadata\.\nFix: .*aws:cdk:enable-path-metadata/,
    );
  });
  it("rejects resources outside the stack or missing from tree.json", () => {
    const input = assembly({ Bucket: { type: "AWS::S3::Bucket", path: "B/Resource" } });
    const layout = stackLayout(input.manifest);
    const tree = parseTree(input.tree);
    const template = (path: string) =>
      parseTemplate(
        { Resources: { X: { Type: "AWS::SNS::Topic", Metadata: { "aws:cdk:path": path } } } },
        "t",
      );
    expect(message(() => extract(layout, tree, template("Other/B/Resource")))).toMatch(
      /resource X has aws:cdk:path Other\/B\/Resource, which is not a construct of stack S in tree\.json\.\nFix: /,
    );
    expect(message(() => extract(layout, tree, template("SB/Resource")))).toMatch(
      /not a construct/,
    );
    expect(message(() => extract(layout, tree, template("S/Missing")))).toMatch(/not a construct/);
    expect(message(() => extract(layout, tree, template("S/B/Resource/Deeper")))).toMatch(
      /not a construct/,
    );
    expect(message(() => extract(layout, tree, template("S")))).toMatch(/not a construct/);
  });
  it("rejects two resources with the same path", () => {
    expect(
      message(() =>
        run({
          A: { type: "AWS::S3::Bucket", path: "B/Resource" },
          C: { type: "AWS::S3::Bucket", path: "B/Resource" },
        }),
      ),
    ).toMatch(/resources A and C share aws:cdk:path S\/B\/Resource\.\nFix: /);
  });
  it("rejects a stack path that tree.json does not have", () => {
    const tree = { tree: { id: "App", path: "", children: { T: { id: "T", path: "T" } } } };
    expect(message(() => run({}, tree))).toMatch(
      /^tree\.json has no construct at the stack path S\.\nFix: /,
    );
  });
});
