import { describe, expect, it } from "vite-plus/test";
import { InputError } from "../src/core/errors.js";
import { extract } from "../src/core/extract.js";
import { parsed, rawAssembly } from "./support.js";

describe("extract", () => {
  it("joins template resources to construct tree nodes by aws:cdk:path", () => {
    const model = extract(
      parsed(
        rawAssembly("Stack", { Queue: { Resource: "AWS::SQS::Queue" }, Raw: "AWS::SNS::Topic" }),
      ),
    );
    expect(model).toEqual({
      schemaVersion: 1,
      stages: ["default"],
      nodes: [
        { level: "stack", id: "Stack", fqn: "constructs.Construct" },
        { level: "construct", id: "Stack/Queue", parent: "Stack", fqn: "constructs.Construct" },
        {
          level: "resource",
          id: "Stack/Queue/Resource",
          parent: "Stack/Queue",
          fqn: "aws-cdk-lib.CfnResource",
          cfnType: "AWS::SQS::Queue",
          logicalId: "L0",
        },
        {
          level: "resource",
          id: "Stack/Raw",
          parent: "Stack",
          fqn: "aws-cdk-lib.CfnResource",
          cfnType: "AWS::SNS::Topic",
          logicalId: "L1",
        },
      ],
      edges: [],
    });
  });
  it("sorts nodes by id and omits a missing fqn", () => {
    const input = parsed(rawAssembly("S", { b: {}, B: {}, a: {} }));
    const tree = {
      ...input.tree,
      children: { S: { id: "S", path: "S", children: input.tree.children.S!.children } },
    };
    const model = extract({ ...input, tree });
    expect(model.nodes.map((node) => node.id)).toEqual(["S", "S/B", "S/a", "S/b"]);
    expect(model.nodes[0]).toEqual({ level: "stack", id: "S" });
  });
  it("stops with a hint when a resource has no aws:cdk:path", () => {
    const input = parsed(rawAssembly("S", { A: { Resource: "AWS::S3::Bucket" } }));
    const run = () =>
      extract({ ...input, template: { resources: { Bucket1: { type: "AWS::S3::Bucket" } } } });
    expect(run).toThrow(InputError);
    expect(run).toThrow(expect.objectContaining({ code: "missing-path-metadata" }));
    expect(run).toThrow(/Bucket1.*aws:cdk:enable-path-metadata/);
  });
  it("rejects a resource whose path is not under the stack", () => {
    const input = parsed(rawAssembly("S", {}));
    const run = () =>
      extract({
        ...input,
        template: {
          resources: { Z: { type: "T", path: "Other/Z" }, Y: { type: "T", path: "Tree" } },
        },
      });
    expect(run).toThrow(expect.objectContaining({ code: "unknown-resource-path" }));
    expect(run).toThrow(/resource Y .*stack S/);
  });
  it("rejects a stack missing from the construct tree", () => {
    const run = () => extract({ ...parsed(rawAssembly("S", {})), stackPath: "Missing" });
    expect(run).toThrow(expect.objectContaining({ code: "invalid-input" }));
    expect(run).toThrow(/stack Missing/);
  });
});
