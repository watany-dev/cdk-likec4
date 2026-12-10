import { describe, expect, it } from "vite-plus/test";
import {
  manifestWarnings,
  parseJson,
  parseTemplate,
  parseTree,
  stackLayouts,
} from "../src/core/assembly.js";
import { InputError } from "../src/core/errors.js";
import type { Json } from "../src/core/ir.js";

const tree = { type: "cdk:tree", properties: { file: "tree.json" } };
const stack = (displayName?: string) => ({
  type: "aws:cloudformation:stack",
  ...(displayName === undefined ? {} : { displayName }),
  properties: { templateFile: "S.template.json" },
});

function inputError(run: () => unknown): InputError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(InputError);
    return error as InputError;
  }
  throw new Error("expected an InputError");
}

describe("parseJson", () => {
  it("returns parsed JSON", () => {
    expect(parseJson('{"a":[1,"b",null]}', "x.json")).toEqual({ a: [1, "b", null] });
  });
  it("names the file and the fix for malformed JSON", () => {
    const error = inputError(() => parseJson("{", "manifest.json"));
    expect(error.name).toBe("InputError");
    expect(error.message).toMatch(
      /^manifest\.json is not valid JSON \(.+\)\.\nFix: Re-run `cdk synth`/,
    );
  });
});

describe("stackLayouts", () => {
  it("finds the single stack, its template and tree", () => {
    const manifest = { version: "55.0.0", artifacts: { Tree: tree, S: stack("Sample") } };
    expect(stackLayouts(manifest)).toEqual([
      {
        artifactId: "S",
        stackPath: "Sample",
        templateFile: "S.template.json",
        treeFile: "tree.json",
      },
    ]);
  });
  it("lists every stack sorted by stack path, all sharing tree.json", () => {
    const manifest = {
      artifacts: {
        A: { ...stack("Zeta"), properties: { templateFile: "A.template.json" } },
        B: { ...stack("Team/Api"), properties: { templateFile: "B.template.json" } },
        C: { ...stack("Data"), properties: { templateFile: "C.template.json" } },
        Tree: tree,
      },
    };
    expect(stackLayouts(manifest)).toEqual([
      {
        artifactId: "C",
        stackPath: "Data",
        templateFile: "C.template.json",
        treeFile: "tree.json",
      },
      {
        artifactId: "B",
        stackPath: "Team/Api",
        templateFile: "B.template.json",
        treeFile: "tree.json",
      },
      {
        artifactId: "A",
        stackPath: "Zeta",
        templateFile: "A.template.json",
        treeFile: "tree.json",
      },
    ]);
  });
  it("falls back to the artifact id when displayName is missing", () => {
    expect(stackLayouts({ artifacts: { S: stack(), Tree: tree } })[0]?.stackPath).toBe("S");
  });
  it("rejects zero stacks and stages with the cause and a fix", () => {
    expect(inputError(() => stackLayouts({ artifacts: { Tree: tree } })).message).toMatch(
      /^manifest\.json has no aws:cloudformation:stack artifact\.\nFix: .*at least one Stack/,
    );
    expect(inputError(() => stackLayouts({})).message).toMatch(/no aws:cloudformation:stack/);
    expect(
      inputError(() =>
        stackLayouts({
          artifacts: { S: stack(), Tree: tree, Dev: { type: "cdk:cloud-assembly" } },
        }),
      ).message,
    ).toMatch(/nested assemblies \(Stages: Dev\)\.\nFix: .*Stages are not supported/);
  });
  it("requires tree.json and a template file", () => {
    expect(inputError(() => stackLayouts({ artifacts: { S: stack() } })).message).toMatch(
      /no cdk:tree artifact.*\nFix: .*treeMetadata/,
    );
    expect(
      inputError(() =>
        stackLayouts({ artifacts: { S: { type: "aws:cloudformation:stack" }, Tree: tree } }),
      ).message,
    ).toMatch(/artifact S properties must be a JSON object/);
    expect(
      inputError(() =>
        stackLayouts({
          artifacts: { S: { type: "aws:cloudformation:stack", properties: {} }, Tree: tree },
        }),
      ).message,
    ).toMatch(/properties\.templateFile must be a non-empty string/);
    expect(
      inputError(() => stackLayouts({ artifacts: { S: stack(), Tree: { type: "cdk:tree" } } }))
        .message,
    ).toMatch(/artifact Tree properties must be a JSON object/);
  });
  it.each(["/etc/passwd", "../x.json", "a/../../x.json", "C:\\x.json", "..\\x.json", "\\x"])(
    "refuses files outside the assembly: %s",
    (file) => {
      const manifest = {
        artifacts: {
          S: { type: "aws:cloudformation:stack", properties: { templateFile: file } },
          Tree: tree,
        },
      };
      expect(inputError(() => stackLayouts(manifest)).message).toMatch(/points outside/);
    },
  );
  it.each(["a..b.json", "sub/x.json", "..x.json"])("accepts inner relative files: %s", (file) => {
    const manifest = {
      artifacts: {
        S: { type: "aws:cloudformation:stack", properties: { templateFile: file } },
        Tree: tree,
      },
    };
    expect(stackLayouts(manifest)[0]?.templateFile).toBe(file);
  });
  it("rejects non-object manifests and artifacts", () => {
    expect(inputError(() => stackLayouts([] as Json)).message).toMatch(
      /^manifest\.json must be a JSON object/,
    );
    expect(inputError(() => stackLayouts({ artifacts: [] })).message).toMatch(/artifacts must be/);
    expect(inputError(() => stackLayouts({ artifacts: { S: 1 } })).message).toMatch(
      /artifact S must be/,
    );
  });
});

describe("manifestWarnings", () => {
  it("accepts the checked schema major", () => {
    expect(manifestWarnings({ version: "55.0.0" })).toEqual([]);
    expect(manifestWarnings({ version: "55.12.3" })).toEqual([]);
  });
  it.each(["56.0.0", "5.0.0", "155.0.0", "x", "55"])("warns for %s", (version) => {
    expect(manifestWarnings({ version })).toEqual([
      `manifest.json schema version ${version} is not one this generator was checked against (55.x); output may be incomplete.`,
    ]);
  });
  it("requires a version string", () => {
    expect(inputError(() => manifestWarnings({})).message).toMatch(
      /version must be a non-empty string/,
    );
    expect(inputError(() => manifestWarnings({ version: "" })).message).toMatch(/version/);
  });
});

describe("parseTree", () => {
  it("reads ids, paths, fqns and sorted children", () => {
    const parsed = parseTree({
      version: "tree-0.1",
      tree: {
        id: "App",
        path: "",
        constructInfo: { fqn: "aws-cdk-lib.App" },
        children: {
          S: {
            id: "S",
            path: "S",
            children: {
              B: { id: "B", path: "S/B", constructInfo: { version: "1" } },
              A: { id: "A", path: "S/A", constructInfo: { fqn: "x.A" } },
            },
          },
        },
      },
    });
    expect(parsed).toEqual({
      id: "App",
      path: "",
      fqn: "aws-cdk-lib.App",
      children: [
        {
          id: "S",
          path: "S",
          children: [
            { id: "A", path: "S/A", fqn: "x.A", children: [] },
            { id: "B", path: "S/B", children: [] },
          ],
        },
      ],
    });
  });
  it("rejects malformed nodes", () => {
    expect(inputError(() => parseTree({})).message).toMatch(
      /tree\.json node root must be a JSON object/,
    );
    expect(inputError(() => parseTree({ tree: { id: "App" } })).message).toMatch(
      /node root has no path/,
    );
    expect(inputError(() => parseTree({ tree: { path: "" } })).message).toMatch(
      /node root id must be/,
    );
    expect(
      inputError(() => parseTree({ tree: { id: "App", path: "", children: { S: { id: "S" } } } }))
        .message,
    ).toMatch(/node \/S has no path/);
    expect(
      inputError(() => parseTree({ tree: { id: "A", path: "", children: [] } })).message,
    ).toMatch(/children of  must be/);
  });
});

describe("parseTemplate", () => {
  it("reads type, path metadata and properties, sorted by logical id", () => {
    const parsed = parseTemplate(
      {
        Resources: {
          B: { Type: "AWS::S3::Bucket", Metadata: { "aws:cdk:path": "S/B/Resource" } },
          A: { Type: "AWS::SNS::Topic", Properties: { X: 1 }, Metadata: { other: 1 } },
          C: { Type: "AWS::SQS::Queue", Metadata: 3, Properties: [] },
        },
      },
      "S.template.json",
    );
    expect(parsed.resources).toEqual([
      { logicalId: "A", type: "AWS::SNS::Topic", properties: { X: 1 } },
      { logicalId: "B", type: "AWS::S3::Bucket", path: "S/B/Resource", properties: {} },
      { logicalId: "C", type: "AWS::SQS::Queue", properties: {} },
    ]);
  });
  it("reads literal export names with their values and ignores other outputs", () => {
    const parsed = parseTemplate(
      {
        Resources: {},
        Outputs: {
          Arn: { Value: { "Fn::GetAtt": ["Q", "Arn"] }, Export: { Name: "S:Arn" } },
          Plain: { Value: { Ref: "Q" } },
          Computed: { Value: "x", Export: { Name: { "Fn::Sub": "${AWS::StackName}-x" } } },
          NoValue: { Export: { Name: "S:NoValue" } },
          Odd: 3,
          Null: null,
          OddExport: { Value: "y", Export: "S:Odd" },
          Name: { Value: "literal", Export: { Name: "S:Name" } },
        },
      },
      "S.template.json",
    );
    expect(parsed.exports).toEqual([
      ["S:Arn", { "Fn::GetAtt": ["Q", "Arn"] }],
      ["S:NoValue", null],
      ["S:Name", "literal"],
    ]);
    expect(parseTemplate({ Resources: {} }, "t.json").exports).toEqual([]);
    expect(parseTemplate({ Resources: {}, Outputs: [] }, "t.json").exports).toEqual([]);
  });
  it("reads each crossRegionReferences writer export by its SSM path after the outputs", () => {
    const writer = (properties: Json) => ({
      Type: "Custom::CrossRegionExportWriter",
      Properties: properties,
    });
    const parsed = parseTemplate(
      {
        Resources: {
          W1: writer({
            WriterProps: { region: "us-east-1", exports: { "/cdk/exports/E/a": { Ref: "Q" } } },
          }),
          W0: writer({
            WriterProps: { region: "eu-west-1", exports: { "/cdk/exports/F/b": "lit" } },
          }),
          NoProps: writer({ ServiceToken: "x" }),
          OddExports: writer({ WriterProps: { exports: ["/cdk/exports/E/c"] } }),
          Reader: {
            Type: "Custom::CrossRegionExportReader",
            Properties: { ReaderProps: { imports: { "/cdk/exports/E/d": "x" } } },
          },
          Other: { Type: "AWS::SQS::Queue", Properties: { WriterProps: { exports: { n: 1 } } } },
        },
        Outputs: { Arn: { Value: { Ref: "Q" }, Export: { Name: "S:Arn" } } },
      },
      "S.template.json",
    );
    expect(parsed.exports).toEqual([
      ["S:Arn", { Ref: "Q" }],
      ["/cdk/exports/F/b", "lit"],
      ["/cdk/exports/E/a", { Ref: "Q" }],
    ]);
  });
  it("rejects templates without resources or types", () => {
    expect(inputError(() => parseTemplate({}, "S.template.json")).message).toMatch(
      /^S\.template\.json Resources must be a JSON object/,
    );
    expect(inputError(() => parseTemplate(null, "t.json")).message).toMatch(/^t\.json must be/);
    expect(inputError(() => parseTemplate({ Resources: { A: {} } }, "t.json")).message).toMatch(
      /resource A Type must be/,
    );
    expect(inputError(() => parseTemplate({ Resources: { A: 1 } }, "t.json")).message).toMatch(
      /resource A must be/,
    );
  });
});
