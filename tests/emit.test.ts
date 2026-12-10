import { describe, expect, it } from "vite-plus/test";
import { emit, HEADER, RESERVED_IDS, toId } from "../src/core/emit.js";
import { InputError } from "../src/core/errors.js";
import type { Folded } from "../src/core/fold.js";
import { constructPath } from "../src/core/ir.js";
import type { Edge } from "../src/core/ir.js";

const p = constructPath;

describe("toId", () => {
  it.each([
    ["Artifacts/Bucket", "artifactsBucket"],
    ["CdkLikec4Sample", "cdkLikec4Sample"],
    ["APIHandler", "apiHandler"],
    ["API", "api"],
    ["S3Bucket", "s3Bucket"],
    ["ECSService/Service", "ecsServiceService"],
    ["my-api.v2 handler", "myApiV2Handler"],
    ["Web/service/Task_Def", "webServiceTask_Def"],
    ["Bucket", "bucket"],
    ["MyAPI", "myAPI"],
    ["AB1", "ab1"],
    ["ABc", "aBc"],
    ["1st/Queue", "_1stQueue"],
    ["9", "_9"],
    ["Title", "_title"],
    ["Views", "_views"],
    ["Model", "model"],
    ["-x-", "x"],
    ["_private", "_private"],
  ])("%s → %s", (path, id) => {
    expect(toId(path)).toBe(id);
  });
  it("prefixes every reserved word", () => {
    for (const word of RESERVED_IDS) expect(toId(word)).toBe(`_${word}`);
  });
  it.each(["", "---", "_", "/_/"])("rejects %j, which has no letters or digits", (path) => {
    expect(() => toId(path)).toThrow(InputError);
    expect(() => toId(path)).toThrow(/has no letters or digits.*\nFix: Rename/);
  });
});

const folded = (paths: [string, string][], stackPath = "Stack"): Folded => ({
  stackPath: p(stackPath),
  elements: paths.map(([path, kind]) => ({
    path: p(path),
    kind: kind as Folded["elements"][number]["kind"],
    icon: undefined,
    cfnTypes: [`T::${path}`, "AWS::IAM::Role"],
  })),
  absorbedBy: new Map(),
});

const edge = (from: string, to: string, kind: Edge["kind"], evidence: string[]): Edge => ({
  from: p(from),
  to: p(to),
  kind,
  via: "iam",
  confidence: "high",
  evidence,
});

describe("emit", () => {
  it("writes a module with sorted elements, used kinds, and no relationships when there are none", () => {
    expect(
      emit(
        folded(
          [
            ["Zeta/Resource", "bucket"],
            ["Alpha", "resource"],
          ],
          "Sample",
        ),
        [],
      ),
    ).toBe(
      [
        HEADER,
        "specification {",
        "  element bucket",
        "  element module",
        "  element resource",
        "  tag generated",
        "}",
        "",
        "model {",
        "  sample = module 'Sample' {",
        "    #generated",
        "    metadata {",
        "      cdkPath 'Sample'",
        "    }",
        "",
        "    alpha = resource 'Alpha' {",
        "      #generated",
        "      metadata {",
        "        cdkPath 'Sample/Alpha'",
        "        cfnTypes 'T::Alpha, AWS::IAM::Role'",
        "      }",
        "    }",
        "",
        "    zetaResource = bucket 'Zeta/Resource' {",
        "      #generated",
        "      metadata {",
        "        cdkPath 'Sample/Zeta/Resource'",
        "        cfnTypes 'T::Zeta/Resource, AWS::IAM::Role'",
        "      }",
        "    }",
        "  }",
        "}",
        "",
        "views {",
        "  view index of sample {",
        "    include *",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("writes relationships sorted by (from, to, kind) with via, confidence and every evidence", () => {
    const text = emit(
      folded([
        ["B", "function"],
        ["A", "function"],
        ["C", "database"],
      ]),
      [
        edge("B", "C", "write", ["P2: s3:PutObject"]),
        edge("A", "C", "read", ["P1: s3:GetObject", "P3: s3:ListBucket"]),
        edge("A", "B", "invoke", ["P1: lambda:InvokeFunction"]),
        edge("A", "C", "publish", ["P4: sns:Publish"]),
      ],
    );
    expect(text).toContain(
      [
        "  element database",
        "  element function",
        "  element module",
        "  relationship invoke",
        "  relationship publish",
        "  relationship read",
        "  relationship write",
        "  tag generated",
      ].join("\n"),
    );
    expect(text).toContain(
      [
        "    }",
        "",
        "    a -[invoke]-> b {",
        "      metadata {",
        "        via 'iam'",
        "        confidence 'high'",
        "        evidence 'P1: lambda:InvokeFunction'",
        "      }",
        "    }",
        "    a -[publish]-> c {",
        "      metadata {",
        "        via 'iam'",
        "        confidence 'high'",
        "        evidence 'P4: sns:Publish'",
        "      }",
        "    }",
        "    a -[read]-> c {",
        "      metadata {",
        "        via 'iam'",
        "        confidence 'high'",
        "        evidence 'P1: s3:GetObject'",
        "        evidence 'P3: s3:ListBucket'",
        "      }",
        "    }",
        "    b -[write]-> c {",
        "      metadata {",
        "        via 'iam'",
        "        confidence 'high'",
        "        evidence 'P2: s3:PutObject'",
        "      }",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
  });
  it("writes the icon after the tag, and no icon line for an element without one", () => {
    const base = folded([
      ["Fn", "function"],
      ["Other", "resource"],
    ]);
    const text = emit(
      {
        ...base,
        elements: base.elements.map((e) => (e.path === "Fn" ? { ...e, icon: "aws:lambda" } : e)),
      },
      [],
    );
    expect(text).toContain(
      [
        "    fn = function 'Fn' {",
        "      #generated",
        "      icon aws:lambda",
        "      metadata {",
      ].join("\n"),
    );
    expect(text).toContain(
      ["    other = resource 'Other' {", "      #generated", "      metadata {"].join("\n"),
    );
    expect(text.match(/icon /g)).toHaveLength(1);
  });
  it("leaves alarms out of the index view and gives them a view of their own", () => {
    const text = emit(
      folded([
        ["Fn", "function"],
        ["Errors", "alarm"],
      ]),
      [],
    );
    expect(text).toContain("  element alarm\n");
    expect(text.slice(text.indexOf("views {"))).toBe(
      [
        "views {",
        "  view index of stack {",
        "    include *",
        "    exclude stack.* where kind is alarm",
        "  }",
        "",
        "  view alarms of stack {",
        "    title 'Alarms'",
        "    include stack.* where kind is alarm",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("quotes backslashes and single quotes, and takes the module id from the last stack path segment", () => {
    const text = emit(folded([["It's\\x", "resource"]], "Stage/My-Stack"), []);
    expect(text).toContain("  myStack = module 'My-Stack' {");
    expect(text).toContain("      cdkPath 'Stage/My-Stack'");
    expect(text).toContain("    itSX = resource 'It\\'s\\\\x' {");
    expect(text).toContain("        cdkPath 'Stage/My-Stack/It\\'s\\\\x'");
  });
  it("masks account ids in ids, titles, paths and evidence", () => {
    const text = emit(
      folded(
        [
          ["Logs-123456789012", "bucket"],
          ["Fn", "function"],
        ],
        "Prod-123456789012",
      ),
      [edge("Fn", "Logs-123456789012", "read", ["P: arn:aws:s3:::logs-123456789012"])],
    );
    expect(text).not.toMatch(/[0-9]{12}/);
    expect(text).toContain("  prod = module 'Prod-************' {");
    expect(text).toContain("    logs = bucket 'Logs-************' {");
    expect(text).toContain("    fn -[read]-> logs {");
    expect(text).toContain("        evidence 'P: arn:aws:s3:::logs-************'");
  });
  it("uses LF only, ends with one newline, and has no timestamps", () => {
    const text = emit(folded([["A", "resource"]]), []);
    expect(text).not.toContain("\r");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text.startsWith(`${HEADER}\n`)).toBe(true);
  });
  it("stops on ids that collide after normalization instead of numbering them", () => {
    const run = () =>
      emit(
        folded([
          ["My-Bucket", "bucket"],
          ["MyBucket", "bucket"],
        ]),
        [],
      );
    expect(run).toThrow(InputError);
    expect(run).toThrow(
      /^Constructs Stack\/My-Bucket and Stack\/MyBucket both normalize to the LikeC4 id myBucket\.\nFix: Rename one/,
    );
  });
});
