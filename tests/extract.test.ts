import { describe, expect, it } from "vite-plus/test";
import { parseTemplate, parseTree } from "../src/core/assembly.js";
import { InputError } from "../src/core/errors.js";
import { extract } from "../src/core/extract.js";
import type { Json } from "../src/core/ir.js";
import { assembly, onlyStack } from "./helpers.js";
import type { TestResource } from "./helpers.js";

function run(resources: Record<string, TestResource>, tree?: Json) {
  const input = assembly(resources);
  const { layout, templates } = onlyStack(input);
  return extract(layout, parseTree(tree ?? input.files["tree.json"] ?? null), templates);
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
    expect(run({ Bucket: { type: "AWS::S3::Bucket", path: "B/Resource" } }, tree)).toStrictEqual({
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
          templateFile: "S.template.json",
        },
      ],
      edges: [],
    });
  });
  it("stops with a fix when aws:cdk:path metadata is missing", () => {
    expect(message(() => run({ Bucket: { type: "AWS::S3::Bucket" } }))).toBe(
      "S.template.json resource Bucket has no aws:cdk:path metadata, and no construct in tree.json has its logical id.\n" +
        "Fix: Synthesize with path metadata enabled: the CDK CLI enables it unless `--no-path-metadata` or " +
        '`"pathMetadata": false` in cdk.json is set; an App created in code needs the context ' +
        '`"aws:cdk:enable-path-metadata": true`.',
    );
  });
  it("finds a resource without aws:cdk:path through the logical id in tree.json", () => {
    const tree = {
      tree: {
        id: "App",
        path: "",
        children: {
          S: {
            id: "S",
            path: "S",
            children: {
              Legacy: {
                id: "Legacy",
                path: "S/Legacy",
                children: {
                  LegacyQueue: {
                    id: "LegacyQueue",
                    path: "S/Legacy/LegacyQueue",
                    attributes: { "aws:cdk:cloudformation:logicalId": "LegacyQueue" },
                  },
                },
              },
            },
          },
        },
      },
    };
    const model = run({ LegacyQueue: { type: "AWS::SQS::Queue" } }, tree);
    expect(model.nodes.find((node) => node.logicalId === "LegacyQueue")).toMatchObject({
      id: "S/Legacy/LegacyQueue",
      level: "resource",
      cfnType: "AWS::SQS::Queue",
    });
  });
  describe("a resource without aws:cdk:path and without its logical id in tree.json", () => {
    const leaf = (path: string, logicalId?: string): Json => ({
      id: path.slice(path.lastIndexOf("/") + 1),
      path,
      ...(logicalId === undefined
        ? {}
        : { attributes: { "aws:cdk:cloudformation:logicalId": logicalId } }),
    });
    const stack = (children: Record<string, Json>) => ({
      tree: { id: "App", path: "", children: { S: { id: "S", path: "S", children } } },
    });
    const topic = { Topic: { type: "AWS::SNS::Topic" } };
    it("is found at the one leaf that CDK gives its logical id by default", () => {
      const tree = stack({ Topic: leaf("S/Topic"), Other: leaf("S/Other") });
      expect(run(topic, tree).nodes.find((node) => node.logicalId === "Topic")?.id).toBe("S/Topic");
    });
    it("is not found at a construct with children", () => {
      const tree = stack({
        Topic: { id: "Topic", path: "S/Topic", children: { Q: leaf("S/Topic/Q", "Q") } },
      });
      expect(() => run(topic, tree)).toThrow(InputError);
    });
    it("is not found when two leaves get its logical id by default", () => {
      const tree = stack({ Topic: leaf("S/Topic"), "To-pic": leaf("S/To-pic") });
      expect(() => run(topic, tree)).toThrow(InputError);
    });
    it("is found at the L1 construct that tree.json gives its logical id, before a leaf", () => {
      const tree = stack({ Topic: leaf("S/Topic"), Renamed: leaf("S/Renamed", "Topic") });
      expect(run(topic, tree).nodes.find((node) => node.logicalId === "Topic")?.id).toBe(
        "S/Renamed",
      );
    });
  });
  it("stops on a nested stack without a template instead of dropping its resources", () => {
    const tree = {
      tree: {
        id: "App",
        path: "",
        children: {
          S: {
            id: "S",
            path: "S",
            children: {
              Wrapper: {
                id: "Wrapper",
                path: "S/Wrapper",
                children: {
                  Backend: {
                    id: "Backend",
                    path: "S/Wrapper/Backend",
                    constructInfo: { fqn: "aws-cdk-lib.NestedStack" },
                  },
                },
              },
            },
          },
        },
      },
    };
    expect(message(() => run({}, tree))).toBe(
      "Stack S contains the nested stack S/Wrapper/Backend, but no template names its template file in aws:asset:path metadata.\n" +
        "Fix: Synthesize with asset metadata enabled: the CDK CLI enables it unless `--no-asset-metadata` or " +
        '`"assetMetadata": false` in cdk.json is set; an App created in code needs the context ' +
        '`"aws:cdk:enable-asset-metadata": true`.',
    );
  });
  it("keeps a construct beside an X.NestedStack construct that holds no AWS::CloudFormation::Stack", () => {
    const tree = {
      tree: {
        id: "App",
        path: "",
        children: {
          S: {
            id: "S",
            path: "S",
            children: {
              Api: {
                id: "Api",
                path: "S/Api",
                children: { Resource: { id: "Resource", path: "S/Api/Resource" } },
              },
              "Api.NestedStack": { id: "Api.NestedStack", path: "S/Api.NestedStack" },
            },
          },
        },
      },
    };
    const model = run({ Bucket: { type: "AWS::S3::Bucket", path: "Api/Resource" } }, tree);
    expect(model.nodes.map(({ id, level }) => [id, level])).toEqual([
      ["S", "stack"],
      ["S/Api", "construct"],
      ["S/Api.NestedStack", "construct"],
      ["S/Api/Resource", "resource"],
    ]);
  });
  it("rejects resources outside the stack or missing from tree.json", () => {
    const input = assembly({ Bucket: { type: "AWS::S3::Bucket", path: "B/Resource" } });
    const { layout, tree } = onlyStack(input);
    const template = (path: string) => [
      {
        file: "t",
        template: parseTemplate(
          { Resources: { X: { Type: "AWS::SNS::Topic", Metadata: { "aws:cdk:path": path } } } },
          "t",
        ),
      },
    ];
    expect(message(() => extract(layout, tree, template("Other/B/Resource")))).toBe(
      "t resource X has aws:cdk:path Other/B/Resource, which is not a construct of stack S in tree.json.\n" +
        "Fix: Re-run `cdk synth` so that the templates and tree.json come from the same synthesis.",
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
  it("lists nodes by construct path in code unit order", () => {
    const { nodes } = run({
      A: { type: "AWS::S3::Bucket", path: "A/B/Resource" },
      D: { type: "AWS::S3::Bucket", path: "A-x/Resource" },
    });
    expect(nodes.map(({ id }) => id)).toEqual([
      "S",
      "S/A",
      "S/A-x",
      "S/A-x/Resource",
      "S/A/B",
      "S/A/B/Resource",
    ]);
  });
  it("rejects two resources with the same path", () => {
    expect(
      message(() =>
        run({
          A: { type: "AWS::S3::Bucket", path: "B/Resource" },
          C: { type: "AWS::S3::Bucket", path: "B/Resource" },
        }),
      ),
    ).toMatch(
      /^S\.template\.json resource A and S\.template\.json resource C share aws:cdk:path S\/B\/Resource\.\nFix: Give each resource its own construct/,
    );
  });
  it("rejects a stack path that tree.json does not have", () => {
    const tree = { tree: { id: "App", path: "", children: { T: { id: "T", path: "T" } } } };
    expect(message(() => run({}, tree))).toMatch(
      /^tree\.json has no construct at the stack path S\.\nFix: Re-run `cdk synth`/,
    );
  });
});
