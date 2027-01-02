import { describe, expect, it } from "vite-plus/test";
import {
  collectFiles,
  manifestWarnings,
  parseJson,
  parseTemplate,
  parseTree,
  readAssembly,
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

/** Adds an empty tree.json and an empty template for every other file the walk asks for. */
function complete(files: Record<string, Json>): Record<string, Json> {
  const read = (file: string): Json => {
    const given = files[file];
    if (given !== undefined) return given;
    if (file.endsWith("manifest.json")) throw new Error(`test lacks ${file}`);
    return file === "tree.json" ? { tree: { id: "App", path: "" } } : { Resources: {} };
  };
  return { ...files, ...collectFiles(read) };
}

const layouts = (manifest: Json, files: Record<string, Json> = {}) =>
  readAssembly(complete({ "manifest.json": manifest, ...files })).stacks.map(
    ({ layout }) => layout,
  );

describe("collectFiles", () => {
  const manifest = { artifacts: { Tree: tree, S: stack("S") } };
  const template = {
    Resources: {
      N: {
        Type: "AWS::CloudFormation::Stack",
        Metadata: { "aws:asset:path": "constructor", "aws:asset:property": "TemplateURL" },
      },
    },
  };
  const files = new Map<string, Json>([
    ["manifest.json", manifest],
    ["tree.json", null],
    ["S.template.json", template],
    ["constructor", {}],
  ]);
  it("reads every file that the walk reaches once, in the order of the walk", () => {
    const read: string[] = [];
    const collected = collectFiles((file) => {
      read.push(file);
      return files.get(file) ?? null;
    });
    expect(read).toEqual([...files.keys()]);
    expect(collected).toStrictEqual(Object.fromEntries(files));
  });
  it("stops at the first file that cannot be read", () => {
    const read: string[] = [];
    const collect = () =>
      collectFiles((file) => {
        read.push(file);
        if (file === "manifest.json") return manifest;
        throw new InputError(`no ${file}`, "fix");
      });
    expect(inputError(collect).message).toMatch(/^no tree\.json/);
    expect(read).toEqual(["manifest.json", "tree.json"]);
  });
});

describe("readAssembly", () => {
  it("finds the single stack and its template", () => {
    const manifest = { version: "55.0.0", artifacts: { Tree: tree, S: stack("Sample") } };
    expect(layouts(manifest)).toStrictEqual([
      { artifactId: "S", stackPath: "Sample", templateFile: "S.template.json" },
    ]);
  });
  it("reports the same problem whatever the order of the artifact keys", () => {
    const outside = (templateFile: string) => ({
      type: "aws:cloudformation:stack",
      properties: { templateFile },
    });
    const problem = (artifacts: Json) => inputError(() => layouts({ artifacts })).message;
    const sorted = problem({ A: outside("../a.json"), B: outside("../b.json"), Tree: tree });
    expect(sorted).toMatch(/points outside the assembly directory/);
    expect(problem({ Tree: tree, B: outside("../b.json"), A: outside("../a.json") })).toBe(sorted);
  });
  it("lists every stack sorted by stack path", () => {
    const manifest = {
      artifacts: {
        A: { ...stack("Zeta"), properties: { templateFile: "A.template.json" } },
        B: { ...stack("Team/Api"), properties: { templateFile: "B.template.json" } },
        C: { ...stack("Data"), properties: { templateFile: "C.template.json" } },
        Tree: tree,
      },
    };
    expect(layouts(manifest).map(({ artifactId }) => artifactId)).toEqual(["C", "B", "A"]);
  });
  it("follows nested assemblies, naming each stack's innermost Stage and its directory", () => {
    const assembly = (directoryName: string, displayName?: string) => ({
      type: "cdk:cloud-assembly",
      properties: { directoryName, ...(displayName === undefined ? {} : { displayName }) },
    });
    const manifest = {
      artifacts: { Tree: tree, Top: stack("Top"), Dev: assembly("assembly-Dev", "Dev") },
    };
    const files = {
      "assembly-Dev/manifest.json": {
        artifacts: { Api: stack("Dev/Api"), Inner: assembly("assembly-Dev-Inner") },
      },
      "assembly-Dev/assembly-Dev-Inner/manifest.json": { artifacts: { Q: stack("Dev/Inner/Q") } },
    };
    expect(layouts(manifest, files)).toEqual([
      {
        artifactId: "Api",
        stackPath: "Dev/Api",
        stagePath: "Dev",
        templateFile: "assembly-Dev/S.template.json",
      },
      {
        artifactId: "Q",
        stackPath: "Dev/Inner/Q",
        stagePath: "Inner",
        templateFile: "assembly-Dev/assembly-Dev-Inner/S.template.json",
      },
      { artifactId: "Top", stackPath: "Top", templateFile: "S.template.json" },
    ]);
  });
  it("follows nested stack templates beside their parent template, parents first", () => {
    const nested = (file: string, path = "aws:asset:path") => ({
      Type: "AWS::CloudFormation::Stack",
      Metadata: { [path]: file, "aws:asset:property": "TemplateURL" },
    });
    const files = complete({
      "manifest.json": {
        artifacts: {
          Tree: tree,
          S: { ...stack("S"), properties: { templateFile: "d/S.template.json" } },
        },
      },
      "d/S.template.json": {
        Resources: { B: nested("B.nested.json"), A: nested("A.nested.json") },
      },
      "d/A.nested.json": {
        Resources: { Deeper: nested("AA.nested.json"), Raw: nested("x", "other") },
      },
    });
    const [only] = readAssembly(files).stacks;
    expect(only?.templates.map(({ file, parent }) => [file, parent])).toEqual([
      ["d/S.template.json", undefined],
      ["d/A.nested.json", { file: "d/S.template.json", logicalId: "A", parameters: {} }],
      ["d/AA.nested.json", { file: "d/A.nested.json", logicalId: "Deeper", parameters: {} }],
      ["d/B.nested.json", { file: "d/S.template.json", logicalId: "B", parameters: {} }],
    ]);
    expect(() =>
      readAssembly({
        ...files,
        "d/AA.nested.json": { Resources: { Loop: nested("A.nested.json") } },
      }),
    ).toThrow(/^d\/A\.nested\.json is used as the template of more than one stack\./);
  });
  it("falls back to the artifact id when displayName is missing", () => {
    expect(layouts({ artifacts: { S: stack(), Tree: tree } })[0]?.stackPath).toBe("S");
  });
  it("rejects zero stacks with the cause and a fix", () => {
    expect(inputError(() => layouts({ artifacts: { Tree: tree } })).message).toMatch(
      /^manifest\.json has no aws:cloudformation:stack artifact\.\nFix: .*at least one Stack/,
    );
    expect(inputError(() => layouts({ artifacts: { Tree: tree } })).message).toMatch(
      /no aws:cloudformation:stack/,
    );
  });
  it("requires every file it reaches", () => {
    expect(inputError(() => readAssembly({})).message).toMatch(
      /^The assembly has no manifest\.json\.\nFix: /,
    );
  });
  it("requires tree.json and a template file", () => {
    expect(inputError(() => layouts({ artifacts: { S: stack() } })).message).toMatch(
      /no cdk:tree artifact.*\nFix: .*treeMetadata/,
    );
    expect(
      inputError(() =>
        layouts({ artifacts: { S: { type: "aws:cloudformation:stack" }, Tree: tree } }),
      ).message,
    ).toMatch(/artifact S properties must be a JSON object/);
    expect(
      inputError(() =>
        layouts({
          artifacts: { S: { type: "aws:cloudformation:stack", properties: {} }, Tree: tree },
        }),
      ).message,
    ).toMatch(/properties\.templateFile must be a non-empty string/);
    expect(
      inputError(() => layouts({ artifacts: { S: stack(), Tree: { type: "cdk:tree" } } })).message,
    ).toMatch(/artifact Tree properties must be a JSON object/);
    expect(
      inputError(() =>
        layouts({
          artifacts: { S: stack(), Tree: { type: "cdk:tree", properties: { file: "../t.json" } } },
        }),
      ).message,
    ).toMatch(
      /^manifest\.json artifact Tree properties\.file \(\.\.\/t\.json\) points outside the assembly directory\./,
    );
    expect(
      inputError(() => layouts({ artifacts: { Tree: tree, Dev: { type: "cdk:cloud-assembly" } } }))
        .message,
    ).toMatch(/artifact Dev properties must be a JSON object/);
  });
  it.each([
    "/etc/passwd",
    "../x.json",
    "a/../../x.json",
    "C:\\x.json",
    "..\\x.json",
    "\\x",
    "..",
    "a/../..",
  ])("refuses files outside the assembly: %s", (file) => {
    const manifest = {
      artifacts: {
        S: { type: "aws:cloudformation:stack", properties: { templateFile: file } },
        Tree: tree,
      },
    };
    expect(inputError(() => layouts(manifest)).message).toMatch(/points outside/);
  });
  it.each([".", "./x.json", "a/./x.json", "a//x.json", "a/"])(
    "refuses paths with empty or . segments: %s",
    (file) => {
      const manifest = {
        artifacts: {
          Tree: tree,
          Dev: { type: "cdk:cloud-assembly", properties: { directoryName: file } },
        },
      };
      expect(inputError(() => layouts(manifest)).message).toContain(
        `manifest.json artifact Dev properties.directoryName (${file}) has an empty or "." path segment.`,
      );
    },
  );
  it.each(["a..b.json", "sub/x.json", "..x.json"])("accepts inner relative files: %s", (file) => {
    const manifest = {
      artifacts: {
        S: { type: "aws:cloudformation:stack", properties: { templateFile: file } },
        Tree: tree,
      },
    };
    expect(layouts(manifest)[0]?.templateFile).toBe(file);
  });
  it("rejects non-object manifests and artifacts", () => {
    expect(inputError(() => layouts([] as Json)).message).toMatch(
      /^manifest\.json must be a JSON object/,
    );
    expect(inputError(() => layouts({ artifacts: [] })).message).toMatch(/artifacts must be/);
    expect(inputError(() => layouts({ artifacts: { S: 1 } })).message).toMatch(
      /artifact S must be/,
    );
  });
});

describe("manifestWarnings", () => {
  it.each(["15.0.0", "21.0.0", "38.0.1", "53.0.0", "54.26.0", "55.0.0", "55.12.3"])(
    "accepts %s",
    (version) => {
      expect(manifestWarnings({ version })).toEqual([]);
    },
  );
  it.each(["14.0.0", "56.0.0", "5.0.0", "155.0.0", "x", "55", "v55.0.0"])(
    "warns for %s",
    (version) => {
      expect(manifestWarnings({ version })).toEqual([
        `manifest.json schema version ${version} is not one this generator was checked against (15.x to 55.x); output may be incomplete.`,
      ]);
    },
  );
  it("requires a version string", () => {
    expect(inputError(() => manifestWarnings({})).message).toMatch(
      /version must be a non-empty string/,
    );
    expect(inputError(() => manifestWarnings({ version: "" })).message).toMatch(/version/);
    expect(inputError(() => manifestWarnings([])).message).toMatch(
      /^manifest\.json must be a JSON object\./,
    );
  });
});

describe("parseTree", () => {
  it("reads ids, paths, fqns, logical ids, types and sorted children, skipping non-string values", () => {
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
              Q: {
                id: "Q",
                path: "S/Q",
                attributes: {
                  "aws:cdk:cloudformation:logicalId": "Queue",
                  "aws:cdk:cloudformation:type": "AWS::SQS::Queue",
                },
              },
              Odd: {
                id: "Odd",
                path: "S/Odd",
                constructInfo: { fqn: 7 },
                attributes: {
                  "aws:cdk:cloudformation:logicalId": 1,
                  "aws:cdk:cloudformation:type": true,
                },
              },
            },
          },
        },
      },
    });
    expect(parsed).toStrictEqual({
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
            { id: "Odd", path: "S/Odd", children: [] },
            {
              id: "Q",
              path: "S/Q",
              logicalId: "Queue",
              cfnType: "AWS::SQS::Queue",
              children: [],
            },
          ],
        },
      ],
    });
  });
  it("sorts children by path whatever the order of their keys", () => {
    const paths = (ids: string[]) =>
      parseTree({
        tree: {
          id: "App",
          path: "",
          children: Object.fromEntries(ids.map((id) => [id, { id, path: id }])),
        },
      }).children.map(({ path }) => path);
    expect(paths(["A", "B", "C"])).toEqual(["A", "B", "C"]);
    expect(paths(["C", "B", "A"])).toEqual(["A", "B", "C"]);
  });
  it("rejects malformed nodes", () => {
    expect(inputError(() => parseTree(null)).message).toMatch(/^tree\.json must be a JSON object/);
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
    expect(parsed.resources).toStrictEqual([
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
  it("reads a nested stack from the TemplateURL asset of an AWS::CloudFormation::Stack, sorted by logical id", () => {
    const stack = (metadata: Json) => ({ Type: "AWS::CloudFormation::Stack", Metadata: metadata });
    const asset = (path: string, property = "TemplateURL") => ({
      "aws:asset:path": path,
      "aws:asset:property": property,
    });
    const parsed = parseTemplate(
      {
        Resources: {
          C: stack(asset("C.nested.json")),
          A: stack(asset("A.nested.json")),
          B: stack(asset("B.nested.json")),
          Body: stack(asset("Body.json", "TemplateBody")),
          NoAsset: stack({ "aws:asset:property": "TemplateURL" }),
          Bucket: { Type: "AWS::S3::Bucket", Metadata: asset("Bucket.json") },
        },
      },
      "S.template.json",
    );
    expect(parsed.nestedStacks).toEqual([
      ["A", "A.nested.json"],
      ["B", "B.nested.json"],
      ["C", "C.nested.json"],
    ]);
    expect(
      inputError(() =>
        parseTemplate({ Resources: { N: stack(asset("../N.nested.json")) } }, "S.template.json"),
      ).message,
    ).toMatch(/^S\.template\.json resource N Metadata aws:asset:path \(\.\.\/N\.nested\.json\) /);
  });
  it("rejects templates without resources or types", () => {
    expect(inputError(() => parseTemplate({ Resources: [] }, "S.template.json")).message).toMatch(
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
