import { describe, expect, it } from "vite-plus/test";
import { parseManifest, parseTemplate, parseTree } from "../src/core/assembly.js";
import { InputError } from "../src/core/errors.js";
import type { InputErrorCode } from "../src/core/errors.js";

const stack = (displayName?: string) => ({
  type: "aws:cloudformation:stack",
  ...(displayName === undefined ? {} : { displayName }),
  properties: { templateFile: "Stack.template.json" },
});
const tree = { type: "cdk:tree", properties: { file: "tree.json" } };
const assets = { type: "cdk:asset-manifest", properties: { file: "Stack.assets.json" } };

function code(run: () => unknown): InputErrorCode {
  try {
    run();
  } catch (error) {
    if (error instanceof InputError) {
      expect(error.name).toBe("InputError");
      return error.code;
    }
    throw error;
  }
  throw new Error("expected an InputError");
}

describe("parseManifest", () => {
  it("finds the stack template and the tree file", () => {
    expect(
      parseManifest({
        version: "55.0.0",
        artifacts: { "Stack.assets": assets, Stack: stack("Stack"), Tree: tree },
      }),
    ).toEqual({ stackPath: "Stack", templateFile: "Stack.template.json", treeFile: "tree.json" });
  });
  it("uses displayName as the stack construct path and falls back to the artifact id", () => {
    expect(
      parseManifest({ artifacts: { MyStackName: stack("App/Stack"), Tree: tree } }).stackPath,
    ).toBe("App/Stack");
    expect(parseManifest({ artifacts: { Stack: stack(), Tree: tree } }).stackPath).toBe("Stack");
  });
  it("rejects more than one stack and names them", () => {
    const run = () => parseManifest({ artifacts: { B: stack(), A: stack(), Tree: tree } });
    expect(code(run)).toBe("multiple-stacks");
    expect(run).toThrow("A, B");
  });
  it("rejects nested assemblies (Stages) and names them", () => {
    const run = () =>
      parseManifest({
        artifacts: {
          Stack: stack(),
          Tree: tree,
          "assembly-Prod": { type: "cdk:cloud-assembly" },
          "assembly-Dev": { type: "cdk:cloud-assembly" },
        },
      });
    expect(code(run)).toBe("nested-assembly");
    expect(run).toThrow("(Stages) are not supported yet: assembly-Dev, assembly-Prod");
  });
  it.each([
    ["no stack", { artifacts: { Tree: tree } }, /^manifest.json: no aws:cloudformation:stack/],
    ["no tree", { artifacts: { Stack: stack() } }, /no cdk:tree/],
    ["not an object", [], /manifest must be an object/],
    ["no artifacts", {}, /artifacts must be an object/],
    ["artifact not an object", { artifacts: { Stack: 1 } }, /artifacts.Stack must be an object/],
    [
      "no properties",
      { artifacts: { Stack: { type: "aws:cloudformation:stack" }, Tree: tree } },
      /Stack.properties/,
    ],
    [
      "bad templateFile",
      { artifacts: { Stack: { ...stack(), properties: {} }, Tree: tree } },
      /templateFile must be a string/,
    ],
    [
      "bad displayName",
      { artifacts: { Stack: { ...stack(), displayName: 1 }, Tree: tree } },
      /displayName must be a string/,
    ],
    [
      "no tree properties",
      { artifacts: { Stack: stack(), Tree: { type: "cdk:tree" } } },
      /artifacts.Tree.properties must be an object/,
    ],
    [
      "bad tree file",
      { artifacts: { Stack: stack(), Tree: { type: "cdk:tree", properties: {} } } },
      /Tree.properties.file/,
    ],
  ])("rejects a manifest with %s", (_, json, message) => {
    expect(code(() => parseManifest(json))).toBe("invalid-input");
    expect(() => parseManifest(json)).toThrow(message);
  });
});

describe("parseTree", () => {
  it("keeps ids, paths, fqns and children", () => {
    expect(
      parseTree(
        {
          tree: {
            id: "App",
            path: "",
            children: {
              S: { id: "S", path: "S", constructInfo: { fqn: "aws-cdk-lib.Stack", version: "2" } },
            },
          },
        },
        "tree.json",
      ),
    ).toEqual({
      id: "App",
      path: "",
      children: { S: { id: "S", path: "S", fqn: "aws-cdk-lib.Stack", children: {} } },
    });
  });
  it.each([
    ["x", /tree.json: tree file must be an object/],
    [{}, /tree.json: tree must be an object/],
    [{ tree: { id: 1, path: "" } }, /tree.id must be a string/],
    [{ tree: { id: "App" } }, /tree.path must be a string/],
    [{ tree: { id: "App", path: "", children: [] } }, /tree.children must be an object/],
    [
      { tree: { id: "App", path: "", children: { S: { id: "S" } } } },
      /tree.S.path must be a string/,
    ],
    [{ tree: { id: "App", path: "", constructInfo: "x" } }, /constructInfo must be an object/],
    [
      { tree: { id: "App", path: "", constructInfo: { fqn: 1 } } },
      /constructInfo.fqn must be a string/,
    ],
  ])("rejects malformed tree %#", (json, message) => {
    expect(code(() => parseTree(json, "tree.json"))).toBe("invalid-input");
    expect(() => parseTree(json, "tree.json")).toThrow(message);
  });
});

describe("parseTemplate", () => {
  it("keeps each resource type and aws:cdk:path; a template without Resources is empty", () => {
    expect(
      parseTemplate(
        {
          Resources: {
            A: {
              Type: "AWS::S3::Bucket",
              Properties: {},
              Metadata: { "aws:cdk:path": "S/A/Resource" },
            },
            B: { Type: "AWS::SNS::Topic" },
          },
          Parameters: { BootstrapVersion: { Type: "AWS::SSM::Parameter::Value<String>" } },
        },
        "S.template.json",
      ),
    ).toEqual({
      resources: {
        A: { type: "AWS::S3::Bucket", path: "S/A/Resource" },
        B: { type: "AWS::SNS::Topic" },
      },
    });
    expect(parseTemplate({}, "S.template.json")).toEqual({ resources: {} });
  });
  it.each([
    ["x", /S.template.json: template must be an object/],
    [{ Resources: [] }, /Resources must be an object/],
    [{ Resources: { A: null } }, /Resources.A must be an object/],
    [{ Resources: { A: {} } }, /Resources.A.Type must be a string/],
    [{ Resources: { A: { Type: "T", Metadata: 1 } } }, /Resources.A.Metadata must be an object/],
    [
      { Resources: { A: { Type: "T", Metadata: { "aws:cdk:path": 1 } } } },
      /aws:cdk:path must be a string/,
    ],
  ])("rejects malformed template %#", (json, message) => {
    expect(code(() => parseTemplate(json, "S.template.json"))).toBe("invalid-input");
    expect(() => parseTemplate(json, "S.template.json")).toThrow(message);
  });
});
