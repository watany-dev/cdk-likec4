import * as fc from "fast-check";
import { emitText, withoutInternals } from "./helpers.js";
import { describe, expect, it } from "vite-plus/test";
import { HEADER } from "../src/core/emit.js";
import { RESERVED_IDS, toId } from "../src/core/naming.js";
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
    ["SQS2Lambda", "sqs2Lambda"],
    ["KMS_key", "kms_key"],
    ["ABc", "aBc"],
    ["ABC1def", "abc1def"],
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
  it("gives no reserved word, and prefixes each one that it can produce", () => {
    for (const word of RESERVED_IDS) {
      expect(RESERVED_IDS.has(toId(word))).toBe(false);
      if (/^[a-z]/.test(word)) expect(toId(word)).toBe(`_${word}`);
    }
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
    primaryType: "T",
    kind: kind as Folded["elements"][number]["kind"],
    icon: undefined,
    cfnTypes: [`T::${path}`, "AWS::IAM::Role"],
  })),
  absorbedBy: new Map(),
});

const declarations = (text: string) =>
  [...text.matchAll(/^ {2}((?:element|relationship) \w+)/gm)].map((match) => match[1] as string);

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
      emitText(
        [
          folded(
            [
              ["Zeta/Resource", "bucket"],
              ["Alpha", "resource"],
            ],
            "Sample",
          ),
        ],
        [],
      ),
    ).toBe(
      [
        HEADER,
        "specification {",
        "  element bucket {",
        "    style {",
        "      color green",
        "      shape bucket",
        "    }",
        "  }",
        "  element module",
        "  element resource {",
        "    style {",
        "      color gray",
        "      shape rectangle",
        "    }",
        "  }",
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
        "    zetaResource = bucket 'Resource' {",
        "      #generated",
        "      description 'Zeta'",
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
        "    autoLayout TopBottom 90 50",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("writes relationships sorted by (from, to, kind) with via, confidence and every evidence", () => {
    const text = emitText(
      [
        folded([
          ["B", "function"],
          ["A", "function"],
          ["C", "database"],
        ]),
      ],
      [
        edge("Stack/B", "Stack/C", "write", ["P2: s3:PutObject"]),
        edge("Stack/A", "Stack/C", "read", ["P1: s3:GetObject", "P3: s3:ListBucket"]),
        edge("Stack/A", "Stack/B", "invoke", ["P1: lambda:InvokeFunction"]),
        edge("Stack/A", "Stack/C", "publish", ["P4: sns:Publish"]),
      ],
    );
    expect(declarations(text)).toEqual([
      "element database",
      "element function",
      "element module",
      "relationship invoke",
      "relationship publish",
      "relationship read",
      "relationship write",
    ]);
    expect(text).toContain(
      [
        "  relationship read {",
        "    technology 'reads'",
        "    color green",
        "    line solid",
        "  }",
        "  relationship write {",
        "    technology 'writes'",
        "    color amber",
        "    line solid",
        "  }",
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
    const text = emitText(
      [
        {
          ...base,
          elements: base.elements.map((e) => (e.path === "Fn" ? { ...e, icon: "aws:lambda" } : e)),
        },
      ],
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
    const text = emitText(
      [
        folded([
          ["Fn", "function"],
          ["Errors", "alarm"],
        ]),
      ],
      [],
    );
    expect(declarations(text)).toContain("element alarm");
    expect(text.slice(text.indexOf("views {"))).toBe(
      [
        "views {",
        "  view index of stack {",
        "    include *",
        "    exclude stack.* where kind is alarm",
        "    autoLayout TopBottom 90 50",
        "  }",
        "",
        "  view alarms of stack {",
        "    title 'Alarms'",
        "    include stack.* where kind is alarm",
        "    include stack.* -> * where source.kind is alarm",
        "    include * -> stack.* where target.kind is alarm",
        "    autoLayout TopBottom 90 50",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("draws in the alarms view the relations into what feeds an alarm, one line per feeder and source module", () => {
    const text = emitText(
      [
        folded([
          ["Aa", "function"],
          ["Trail", "management"],
          ["RootFilter", "management"],
          ["KeysFilter", "management"],
          ["Bucket", "bucket"],
          ["Errors", "alarm"],
          ["Root", "alarm"],
          ["Topic", "topic"],
        ]),
      ],
      [
        edge("Stack/Aa", "Stack/RootFilter", "write", ["P: logs:PutLogEvents"]),
        edge("Stack/Trail", "Stack/RootFilter", "write", ["F: AWS::Logs::MetricFilter"]),
        edge("Stack/Trail", "Stack/KeysFilter", "write", ["G: AWS::Logs::MetricFilter"]),
        edge("Stack/Trail", "Stack/Bucket", "write", ["T: AWS::CloudTrail::Trail"]),
        edge("Stack/RootFilter", "Stack/Root", "publish", ["A: AWS::CloudWatch::Alarm"]),
        edge("Stack/KeysFilter", "Stack/Root", "publish", ["A: AWS::CloudWatch::Alarm"]),
        edge("Stack/Errors", "Stack/Root", "depends", ["C: AWS::CloudWatch::CompositeAlarm"]),
        edge("Stack/Root", "Stack/Topic", "trigger", ["A: AWS::CloudWatch::Alarm"]),
      ],
    );
    expect(text.slice(text.indexOf("  view alarms"))).toBe(
      [
        "  view alarms of stack {",
        "    title 'Alarms'",
        "    include stack.* where kind is alarm",
        "    include stack.* -> * where source.kind is alarm",
        "    include * -> stack.* where target.kind is alarm",
        "    include stack.* -> stack.keysFilter",
        "    include stack.* -> stack.rootFilter",
        "    autoLayout TopBottom 90 50",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("names no feeder in the alarms view for a relation that only an earlier view claims", () => {
    const text = emitText(
      [
        folded([
          ["Fn", "function"],
          ["Root", "alarm"],
          ["Seed", "internal"],
        ]),
      ],
      [
        edge("Stack/Fn", "Stack/Root", "publish", ["A: AWS::CloudWatch::Alarm"]),
        {
          ...edge("Stack/Seed", "Stack/Fn", "invoke", ["Seed: Custom::Seed"]),
          via: "service-token",
        },
      ],
    );
    expect(text.slice(text.indexOf("  view alarms"))).toBe(
      [
        "  view alarms of stack {",
        "    title 'Alarms'",
        "    include stack.* where kind is alarm",
        "    include stack.* -> * where source.kind is alarm",
        "    include * -> stack.* where target.kind is alarm",
        "    exclude * -> * where source.kind is internal",
        "    exclude * -> * where target.kind is internal",
        "    autoLayout TopBottom 90 50",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("names a feeder in the alarms view for a relation that only a later view claims", () => {
    const text = emitText(
      [
        folded([
          ["Filter", "management"],
          ["Root", "alarm"],
          ["Key", "key"],
        ]),
      ],
      [
        edge("Stack/Filter", "Stack/Root", "publish", ["A: AWS::CloudWatch::Alarm"]),
        edge("Stack/Key", "Stack/Filter", "uses", ["F: AWS::Logs::MetricFilter"]),
      ],
    );
    expect(text).toContain(
      "    include * -> stack.* where target.kind is alarm\n    include stack.* -> stack.filter\n",
    );
  });
  it("leaves KMS keys out of the index view and gives them and the relations into them a view of their own", () => {
    const text = emitText(
      [
        folded([
          ["Fn", "function"],
          ["Errors", "alarm"],
          ["Key", "key"],
        ]),
      ],
      [edge("Stack/Fn", "Stack/Key", "uses", ["P: kms:Decrypt"])],
    );
    expect(text).toContain("    fn -[uses]-> key {");
    expect(text.slice(text.indexOf("views {"))).toBe(
      [
        "views {",
        "  view index of stack {",
        "    include *",
        "    exclude stack.* where kind is alarm",
        "    exclude stack.* where kind is key",
        "    autoLayout TopBottom 90 50",
        "  }",
        "",
        "  view alarms of stack {",
        "    title 'Alarms'",
        "    include stack.* where kind is alarm",
        "    include stack.* -> * where source.kind is alarm",
        "    include * -> stack.* where target.kind is alarm",
        "    autoLayout TopBottom 90 50",
        "  }",
        "",
        "  view encryption of stack {",
        "    title 'Encryption'",
        "    include stack.* where kind is key",
        "    include * -> stack.* where target.kind is key",
        "    include stack.* -> * where source.kind is key",
        "    exclude * -> * where source.kind is alarm",
        "    exclude * -> * where target.kind is alarm",
        "    autoLayout TopBottom 90 50",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("leaves CDK internals out of every other view and gives them a view of their own, framed by the stack", () => {
    const text = emitText(
      [
        folded([
          ["Fn", "function"],
          ["Errors", "alarm"],
          ["Key", "key"],
          ["Seed", "internal"],
          ["LogRetention", "internal"],
        ]),
      ],
      [
        edge("Stack/Fn", "Stack/Key", "uses", ["P: kms:Decrypt"]),
        {
          ...edge("Stack/Seed", "Stack/Fn", "invoke", ["Seed: Custom::Seed"]),
          via: "service-token",
        },
        {
          ...edge("Stack/Fn", "Stack/LogRetention", "invoke", ["R: Custom::LogRetention"]),
          via: "service-token",
        },
      ],
    );
    expect(declarations(text)).toContain("element internal");
    expect(text).toContain("        via 'service-token'\n");
    expect(text.slice(text.indexOf("views {"))).toBe(
      [
        "views {",
        "  view index of stack {",
        "    include * where kind is not internal",
        "    exclude stack.* where kind is alarm",
        "    exclude stack.* where kind is key",
        "    autoLayout TopBottom 90 50",
        "  }",
        "",
        "  view internals of stack {",
        "    title 'Internals'",
        "    group 'Stack' {",
        "      include stack.* where kind is internal",
        "      include stack.* -> * where source.kind is internal",
        "      include * -> stack.* where target.kind is internal",
        "    }",
        "    autoLayout TopBottom 90 50",
        "  }",
        "",
        "  view alarms of stack {",
        "    title 'Alarms'",
        "    include stack.* where kind is alarm",
        "    include stack.* -> * where source.kind is alarm",
        "    include * -> stack.* where target.kind is alarm",
        "    exclude * -> * where source.kind is internal",
        "    exclude * -> * where target.kind is internal",
        "    autoLayout TopBottom 90 50",
        "  }",
        "",
        "  view encryption of stack {",
        "    title 'Encryption'",
        "    include stack.* where kind is key",
        "    include * -> stack.* where target.kind is key",
        "    include stack.* -> * where source.kind is key",
        "    exclude * -> * where source.kind is internal",
        "    exclude * -> * where target.kind is internal",
        "    exclude * -> * where source.kind is alarm",
        "    exclude * -> * where target.kind is alarm",
        "    autoLayout TopBottom 90 50",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  describe("frames in the default view", () => {
    const indexView = (text: string) => {
      const start = text.indexOf("  view index of");
      return text.slice(start, text.indexOf("\n  }\n", start) + 5);
    };
    it("frames each construct that holds two or more shown elements, inside a frame for the stack", () => {
      const text = emitText(
        [
          folded([
            ["Api/Node/Get", "function"],
            ["Api/Node/Put", "function"],
            ["Api/Py/Get", "function"],
            ["Api/Py/Put", "function"],
            ["Api/RestApi", "api"],
            ["Cmk", "key"],
            ["Data/Table", "database"],
            ["Mon/Chat", "resource"],
            ["Mon/Errors", "alarm"],
            ["Mon/Topic", "topic"],
            ["Root", "function"],
          ]),
        ],
        [],
      );
      expect(indexView(text)).toBe(
        [
          "  view index of stack {",
          "    group 'Stack' {",
          "      include",
          "        stack.dataTable,",
          "        stack.root",
          "      group 'Api' {",
          "        include",
          "          stack.apiRestApi",
          "        group 'Node' {",
          "          include",
          "            stack.apiNodeGet,",
          "            stack.apiNodePut",
          "        }",
          "        group 'Py' {",
          "          include",
          "            stack.apiPyGet,",
          "            stack.apiPyPut",
          "        }",
          "      }",
          "      group 'Mon' {",
          "        include",
          "          stack.monChat,",
          "          stack.monTopic",
          "      }",
          "    }",
          "    include *",
          "    exclude stack",
          "    exclude stack.* where kind is alarm",
          "    exclude stack.* where kind is key",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
        ].join("\n"),
      );
    });
    it("keeps a construct's own elements in its frame when it holds one frame besides them", () => {
      const text = emitText(
        [
          folded([
            ["Api/Node/Get", "function"],
            ["Api/Node/Put", "function"],
            ["Api/RestApi", "api"],
            ["Data/Table", "database"],
            ["Data/Stream", "queue"],
          ]),
        ],
        [],
      );
      expect(indexView(text)).toContain(
        [
          "      group 'Api' {",
          "        include",
          "          stack.apiRestApi",
          "        group 'Node' {",
          "          include",
          "            stack.apiNodeGet,",
          "            stack.apiNodePut",
          "        }",
          "      }",
        ].join("\n"),
      );
    });
    it("puts an element only in the frames of its construct path's ancestors, not in its own construct's frame", () => {
      const text = emitText(
        [
          folded([
            ["Api", "api"],
            ["Api/Get", "function"],
            ["Api/Put", "function"],
            ["Root", "function"],
          ]),
        ],
        [],
      );
      expect(indexView(text)).toContain(
        [
          "    group 'Stack' {",
          "      include",
          "        stack.api,",
          "        stack.root",
          "      group 'Api' {",
          "        include",
          "          stack.apiGet,",
          "          stack.apiPut",
          "      }",
          "    }",
        ].join("\n"),
      );
    });
    it("orders frames by construct name in code unit order, not by element id", () => {
      const text = emitText(
        [
          folded([
            ["B/X", "function"],
            ["B/Y", "function"],
            ["a/W", "function"],
            ["a/Z", "function"],
          ]),
        ],
        [],
      );
      expect(text.indexOf("group 'B'")).toBeGreaterThan(-1);
      expect(text.indexOf("group 'B'")).toBeLessThan(text.indexOf("group 'a'"));
    });
    it("draws no frame when every shown element sits at the stack root or alone under its construct", () => {
      const text = emitText(
        [
          folded([
            ["A/Fn", "function"],
            ["B/Queue", "queue"],
            ["B/Errors", "alarm"],
            ["C/Key", "key"],
            ["C/Table", "database"],
            ["Root", "function"],
          ]),
        ],
        [],
      );
      expect(indexView(text)).toBe(
        [
          "  view index of stack {",
          "    include *",
          "    exclude stack.* where kind is alarm",
          "    exclude stack.* where kind is key",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
        ].join("\n"),
      );
    });
    it("draws no frame when a frame would include an id that starts with _ and a digit, which LikeC4 cannot resolve after a dot", () => {
      const view = [
        "  view index of stack {",
        "    include *",
        "    autoLayout TopBottom 90 50",
        "  }",
        "",
      ].join("\n");
      const api: [string, string][] = [
        ["Api/Get", "function"],
        ["Api/Put", "function"],
      ];
      expect(indexView(emitText([folded([["2nd/Bucket", "bucket"], ...api])], []))).toBe(view);
      expect(indexView(emitText([folded([["Task_1", "bucket"], ...api])], []))).not.toBe(view);
    });
    it("lets a frame give way to the stack's frame or to its only frame when they hold the same elements", () => {
      const text = emitText(
        [
          folded([
            ["Web/Lib/Deep/C", "function"],
            ["Web/Lib/Deep/D", "function"],
            ["Web/Svc/A", "function"],
            ["Web/Svc/B", "function"],
          ]),
        ],
        [],
      );
      expect(indexView(text)).toBe(
        [
          "  view index of stack {",
          "    group 'Stack' {",
          "      group 'Web/Lib/Deep' {",
          "        include",
          "          stack.webLibDeepC,",
          "          stack.webLibDeepD",
          "      }",
          "      group 'Web/Svc' {",
          "        include",
          "          stack.webSvcA,",
          "          stack.webSvcB",
          "      }",
          "    }",
          "    include *",
          "    exclude stack",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
        ].join("\n"),
      );
    });
  });
  it("quotes backslashes and single quotes, and takes the module id from the last stack path segment", () => {
    const text = emitText([folded([["It's\\x", "resource"]], "Stage/My-Stack")], []);
    expect(text).toContain("  myStack = module 'My-Stack' {");
    expect(text).toContain("      cdkPath 'Stage/My-Stack'");
    expect(text).toContain("    itSX = resource 'It\\'s\\\\x' {");
    expect(text).toContain("        cdkPath 'Stage/My-Stack/It\\'s\\\\x'");
  });
  it("writes each control character as one space and escapes quotes and backslashes, code point by code point", async () => {
    const pieces: [string, string][] = [
      ...Array.from({ length: 32 }, (_, code): [string, string] => [
        String.fromCharCode(code),
        " ",
      ]),
      ["\u007f", " "],
      ["'", "\\'"],
      ["\\", "\\\\"],
      ["a", "a"],
      [" ", " "],
      ["~", "~"],
      ["\u0080", " "],
      ["\u0085", " "],
      ["\u009f", " "],
      ["\u00a0", "\u00a0"],
      ["\u2028", "\u2028"],
      ["\ud83d\ude00", "\ud83d\ude00"],
      ["\ud800", "\ud800"],
      ["\udc00", "\udc00"],
    ];
    await fc.assert(
      fc.property(fc.array(fc.constantFrom(...pieces)), (chosen) => {
        const text = emitText(
          [
            folded([
              ["A", "function"],
              ["B", "function"],
            ]),
          ],
          [edge("Stack/A", "Stack/B", "invoke", [chosen.map(([raw]) => raw).join("")])],
        );
        expect(text).toContain(
          `\n        evidence '${chosen.map(([, quoted]) => quoted).join("")}'\n`,
        );
      }),
    );
  });
  it("masks account ids in ids, titles, descriptions, paths and evidence", () => {
    const text = emitText(
      [
        folded(
          [
            ["Logs-123456789012", "bucket"],
            ["Env-123456789012/Queue", "queue"],
            ["Fn", "function"],
          ],
          "Prod-123456789012",
        ),
      ],
      [
        edge("Prod-123456789012/Fn", "Prod-123456789012/Logs-123456789012", "read", [
          "P: arn:aws:s3:::logs-123456789012",
        ]),
      ],
    );
    expect(text).not.toMatch(/[0-9]{12}/);
    expect(text).toContain("  prod = module 'Prod-************' {");
    expect(text).toContain("    logs = bucket 'Logs-************' {");
    expect(text).toContain("      description 'Env-************'");
    expect(text).toContain("    fn -[read]-> logs {");
    expect(text).toContain("        evidence 'P: arn:aws:s3:::logs-************'");
  });
  it("uses LF only, ends with one newline, and has no timestamps", () => {
    const text = emitText([folded([["A", "resource"]])], []);
    expect(text).not.toContain("\r");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text.startsWith(`${HEADER}\n`)).toBe(true);
  });
  it("stops on ids that collide after normalization instead of numbering them", () => {
    const run = () =>
      emitText(
        [
          folded([
            ["My-Bucket", "bucket"],
            ["MyBucket", "bucket"],
          ]),
        ],
        [],
      );
    expect(run).toThrow(InputError);
    expect(run).toThrow(
      /^Constructs Stack\/My-Bucket and Stack\/MyBucket both normalize to the LikeC4 id myBucket\.\nFix: Rename one/,
    );
  });

  describe("with several stacks", () => {
    const api = folded(
      [
        ["Handler", "function"],
        ["Endpoint", "api"],
      ],
      "Api",
    );
    const data = folded([["Orders", "database"]], "Data");

    it("writes one module per stack, cross-module relations after the modules, and a view per module", () => {
      const text = emitText(
        [api, data],
        [
          edge("Api/Handler", "Data/Orders", "write", ["P: dynamodb:PutItem"]),
          edge("Api/Endpoint", "Api/Handler", "route", ["M: AWS::ApiGateway::Method"]),
        ],
      );
      expect(declarations(text)).toEqual([
        "element api",
        "element database",
        "element function",
        "element module",
        "relationship route",
        "relationship write",
      ]);
      expect(text.slice(text.indexOf("\nmodel {\n") + 1)).toBe(
        [
          "model {",
          "  api = module 'Api' {",
          "    #generated",
          "    metadata {",
          "      cdkPath 'Api'",
          "    }",
          "",
          "    endpoint = api 'Endpoint' {",
          "      #generated",
          "      metadata {",
          "        cdkPath 'Api/Endpoint'",
          "        cfnTypes 'T::Endpoint, AWS::IAM::Role'",
          "      }",
          "    }",
          "",
          "    handler = function 'Handler' {",
          "      #generated",
          "      metadata {",
          "        cdkPath 'Api/Handler'",
          "        cfnTypes 'T::Handler, AWS::IAM::Role'",
          "      }",
          "    }",
          "",
          "    endpoint -[route]-> handler {",
          "      metadata {",
          "        via 'iam'",
          "        confidence 'high'",
          "        evidence 'M: AWS::ApiGateway::Method'",
          "      }",
          "    }",
          "  }",
          "",
          "  data = module 'Data' {",
          "    #generated",
          "    metadata {",
          "      cdkPath 'Data'",
          "    }",
          "",
          "    orders = database 'Orders' {",
          "      #generated",
          "      metadata {",
          "        cdkPath 'Data/Orders'",
          "        cfnTypes 'T::Orders, AWS::IAM::Role'",
          "      }",
          "    }",
          "  }",
          "",
          "  api.handler -[write]-> data.orders {",
          "    metadata {",
          "      via 'iam'",
          "      confidence 'high'",
          "      evidence 'P: dynamodb:PutItem'",
          "    }",
          "  }",
          "}",
          "",
          "views {",
          "  view index {",
          "    include *",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view api of api {",
          "    include *",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view data of data {",
          "    include *",
          "    autoLayout TopBottom 90 50",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });
    it("writes no cross-module section when every relation stays inside its module", () => {
      const text = emitText([api, data], []);
      expect(text).toContain("    }\n  }\n}\n\nviews {\n  view index {\n");
    });
    it("sorts cross-module relations by (from, to, kind) of their dotted references", () => {
      const text = emitText(
        [api, data],
        [
          edge("Data/Orders", "Api/Handler", "trigger", ["E: AWS::Lambda::EventSourceMapping"]),
          edge("Api/Handler", "Data/Orders", "write", ["P: dynamodb:PutItem"]),
          edge("Api/Endpoint", "Data/Orders", "uses", ["P2: kms:Decrypt"]),
          edge("Api/Handler", "Data/Orders", "read", ["P: dynamodb:GetItem"]),
        ],
      );
      expect(text.match(/^ {2}\S+ -\[\w+\]-> \S+ \{$/gm)).toEqual([
        "  api.endpoint -[uses]-> data.orders {",
        "  api.handler -[read]-> data.orders {",
        "  api.handler -[write]-> data.orders {",
        "  data.orders -[trigger]-> api.handler {",
      ]);
      expect(declarations(text).filter((line) => line.startsWith("relationship"))).toEqual([
        "relationship read",
        "relationship trigger",
        "relationship uses",
        "relationship write",
      ]);
    });
    it("checks leaf ids per module, so two stacks may hold the same construct path", () => {
      const text = emitText(
        [folded([["Handler", "function"]], "A"), folded([["Handler", "function"]], "B")],
        [edge("A/Handler", "B/Handler", "invoke", ["P: lambda:InvokeFunction"])],
      );
      expect(text.match(/^ {4}handler = function 'Handler' \{$/gm)).toHaveLength(2);
      expect(text).toContain("  a.handler -[invoke]-> b.handler {");
    });
    it("stops on stacks whose module ids collide instead of numbering them", () => {
      const run = (first: string, second: string) => () =>
        emitText([folded([["A", "resource"]], first), folded([["B", "resource"]], second)], []);
      expect(run("My-Api", "MyApi")).toThrow(InputError);
      expect(run("My-Api", "MyApi")).toThrow(
        /^Stacks My-Api and MyApi both normalize to the LikeC4 module id myApi\.\nFix: Rename one of the stacks/,
      );
      expect(run("Api", "Team/Api")).toThrow(/^Stacks Api and Team\/Api both normalize/);
    });
    it.each(["Index", "Alarms", "Encryption", "Internals"])(
      "stops on a stack whose module id names a view of several stacks (%s)",
      (stack) => {
        const id = stack.toLowerCase();
        const run = () =>
          emitText([folded([["A", "resource"]], "Data"), folded([["B", "resource"]], stack)], []);
        expect(run).toThrow(InputError);
        expect(run).toThrow(
          new RegExp(`^Stack ${stack} has the LikeC4 module id ${id}, .*\\nFix: Rename the stack`),
        );
        expect(emitText([folded([["B", "resource"]], stack)], [])).toContain(
          `  view index of ${id} {\n`,
        );
      },
    );
    it("gathers the alarms of several stacks into one view", () => {
      const model = emitText(
        [
          folded(
            [
              ["Fn", "function"],
              ["Alarm", "alarm"],
            ],
            "Api",
          ),
          folded([["Table", "database"]], "Data"),
          folded([["Alarm", "alarm"]], "Ops"),
        ],
        [],
      );
      expect(model).toContain(
        [
          "  view api of api {",
          "    include *",
          "    exclude api.* where kind is alarm",
          "    exclude * -> * where source.kind is alarm",
          "    exclude * -> * where target.kind is alarm",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view data of data {",
          "    include *",
          "    exclude * -> * where source.kind is alarm",
          "    exclude * -> * where target.kind is alarm",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view ops of ops {",
          "    include *",
          "    exclude ops.* where kind is alarm",
          "    exclude * -> * where source.kind is alarm",
          "    exclude * -> * where target.kind is alarm",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view alarms {",
          "    title 'Alarms'",
          "    include api.* where kind is alarm",
          "    include api.* -> * where source.kind is alarm",
          "    include * -> api.* where target.kind is alarm",
          "    include ops.* where kind is alarm",
          "    include ops.* -> * where source.kind is alarm",
          "    include * -> ops.* where target.kind is alarm",
          "    autoLayout TopBottom 90 50",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });
    it("draws the relations into an alarm's feeder from each module they start in, without the module boxes", () => {
      const model = emitText(
        [
          folded([["Trail", "management"]], "Audit"),
          folded(
            [
              ["Filter", "management"],
              ["Aa", "function"],
              ["Alarm", "alarm"],
            ],
            "Detection",
          ),
        ],
        [
          edge("Audit/Trail", "Detection/Filter", "write", ["F: AWS::Logs::MetricFilter"]),
          edge("Detection/Aa", "Detection/Filter", "write", ["P: logs:PutLogEvents"]),
          edge("Detection/Filter", "Detection/Alarm", "publish", ["A: AWS::CloudWatch::Alarm"]),
        ],
      );
      expect(model.slice(model.indexOf("  view alarms"))).toBe(
        [
          "  view alarms {",
          "    title 'Alarms'",
          "    include detection.* where kind is alarm",
          "    include detection.* -> * where source.kind is alarm",
          "    include * -> detection.* where target.kind is alarm",
          "    include audit.* -> detection.filter",
          "    include detection.* -> detection.filter",
          "    autoLayout TopBottom 90 50",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });
    it("leaves out of the alarms view what flows into a stack that has a relation into an alarm", () => {
      const model = emitText(
        [folded([["Alarm", "alarm"]], "Ops"), folded([["Fn", "function"]], "Api")],
        [
          edge("Api", "Ops/Alarm", "depends", ["S: AWS::CloudFormation::Stack"]),
          edge("Api/Fn", "Api", "depends", ["F: AWS::Lambda::Function"]),
        ],
      );
      expect(model).not.toContain("include api.* ->");
    });
    it("rejects an alarm's feeder whose id the alarms view cannot reference", () => {
      const run = () =>
        emitText(
          [
            folded([
              ["Trail", "management"],
              ["1st", "management"],
              ["Alarm", "alarm"],
            ]),
          ],
          [
            edge("Stack/Trail", "Stack/1st", "write", ["F: AWS::Logs::MetricFilter"]),
            edge("Stack/1st", "Stack/Alarm", "publish", ["A: AWS::CloudWatch::Alarm"]),
          ],
        );
      expect(run).toThrow(
        /^Construct Stack\/1st has the LikeC4 id _1st, which the alarms view cannot reference\.\nFix: Rename the construct/,
      );
    });
    it("gathers the KMS keys of several stacks and the relations into them into one view", () => {
      const model = emitText(
        [
          folded([["Fn", "function"]], "Api"),
          folded(
            [
              ["Table", "database"],
              ["Key", "key"],
            ],
            "Data",
          ),
          folded([["Key", "key"]], "Ops"),
        ],
        [
          edge("Api/Fn", "Data/Key", "uses", ["P: kms:Decrypt"]),
          edge("Data/Table", "Data/Key", "uses", ["Data/Table.SSESpecification.KMSMasterKeyId"]),
        ],
      );
      expect(model.slice(model.indexOf("views {"))).toBe(
        [
          "views {",
          "  view index {",
          "    include *",
          "    exclude * -> * where target.kind is key",
          "    exclude * -> * where source.kind is key",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view api of api {",
          "    include *",
          "    exclude * -> * where target.kind is key",
          "    exclude * -> * where source.kind is key",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view data of data {",
          "    include *",
          "    exclude data.* where kind is key",
          "    exclude * -> * where target.kind is key",
          "    exclude * -> * where source.kind is key",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view ops of ops {",
          "    include *",
          "    exclude ops.* where kind is key",
          "    exclude * -> * where target.kind is key",
          "    exclude * -> * where source.kind is key",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view encryption {",
          "    title 'Encryption'",
          "    include data.* where kind is key",
          "    include * -> data.* where target.kind is key",
          "    include data.* -> * where source.kind is key",
          "    include ops.* where kind is key",
          "    include * -> ops.* where target.kind is key",
          "    include ops.* -> * where source.kind is key",
          "    exclude * where kind is module",
          "    autoLayout TopBottom 90 50",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });
    it("gathers the CDK internals of several stacks into one view, with a frame titled by each stack", () => {
      const model = emitText(
        [
          folded([["Fn", "function"]], "Api"),
          folded(
            [
              ["Table", "database"],
              ["AutoDelete", "internal"],
            ],
            "Data",
          ),
          folded([["Seed", "internal"]], "Ops"),
        ],
        [
          edge("Api/Fn", "Data/Table", "write", ["P: dynamodb:PutItem"]),
          {
            ...edge("Data/Table", "Data/AutoDelete", "invoke", ["A: Custom::AutoDelete"]),
            via: "service-token",
          },
        ],
      );
      expect(model.slice(model.indexOf("views {"))).toBe(
        [
          "views {",
          "  view index {",
          "    include *",
          "    exclude * -> * where source.kind is internal",
          "    exclude * -> * where target.kind is internal",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view api of api {",
          "    include *",
          "    exclude * -> * where source.kind is internal",
          "    exclude * -> * where target.kind is internal",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view data of data {",
          "    include * where kind is not internal",
          "    exclude * -> * where source.kind is internal",
          "    exclude * -> * where target.kind is internal",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view ops of ops {",
          "    include * where kind is not internal",
          "    exclude * -> * where source.kind is internal",
          "    exclude * -> * where target.kind is internal",
          "    autoLayout TopBottom 90 50",
          "  }",
          "",
          "  view internals {",
          "    title 'Internals'",
          "    group 'Data' {",
          "      include data.* where kind is internal",
          "      include data.* -> * where source.kind is internal",
          "      include * -> data.* where target.kind is internal",
          "    }",
          "    group 'Ops' {",
          "      include ops.* where kind is internal",
          "      include ops.* -> * where source.kind is internal",
          "      include * -> ops.* where target.kind is internal",
          "    }",
          "    exclude * where kind is module",
          "    autoLayout TopBottom 90 50",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });
    it("stops on a cross-module relation to an id that LikeC4 cannot resolve after a dot", () => {
      const stacks = [
        folded([["Fn", "function"]], "Api"),
        folded(
          [
            ["1st", "queue"],
            ["2nd", "queue"],
          ],
          "Data",
        ),
      ];
      const run = (from: string, to: string) => () =>
        emitText(stacks, [edge(from, to, "write", ["P: sqs:SendMessage"])]);
      expect(run("Api/Fn", "Data/1st")).toThrow(InputError);
      expect(run("Api/Fn", "Data/1st")).toThrow(
        /^Construct Data\/1st has the LikeC4 id _1st, which a relation from another stack cannot reference\.\nFix: Rename the construct so that its stack-relative path starts with a letter; LikeC4 does not resolve an id that starts with _ and a digit after a dot\.$/,
      );
      expect(run("Data/2nd", "Api/Fn")).toThrow(/^Construct Data\/2nd has the LikeC4 id _2nd/);
      expect(run("Data/2nd", "Data/1st")()).toContain("    _2nd -[write]-> _1st {");
      expect(
        emitText(
          [folded([["Fn", "function"]], "Api"), folded([["Task_1", "queue"]], "Data")],
          [edge("Api/Fn", "Data/Task_1", "write", ["P: sqs:SendMessage"])],
        ),
      ).toContain("  api.fn -[write]-> data.task_1 {");
    });
    it("masks account ids in module ids and cross-module references", () => {
      const text = emitText(
        [
          folded([["Fn", "function"]], "Prod-123456789012"),
          folded([["Logs-123456789012", "bucket"]], "Data"),
        ],
        [
          edge("Prod-123456789012/Fn", "Data/Logs-123456789012", "read", [
            "P: arn:aws:s3:::logs-123456789012",
          ]),
        ],
      );
      expect(text).not.toMatch(/[0-9]{12}/);
      expect(text).toContain("  prod.fn -[read]-> data.logs {");
      expect(text).toContain("  view prod of prod {");
    });
  });
});

describe("containers", () => {
  const element = (path: string) => ({
    path: p(path),
    primaryType: "AWS::SNS::Topic",
    kind: "topic" as const,
    icon: undefined,
    cfnTypes: ["AWS::SNS::Topic"],
  });
  const stack = (paths: readonly string[], containers: readonly string[]) => ({
    stackPath: p("S"),
    elements: paths.map(element),
    absorbedBy: new Map(),
    containers: containers.map(p),
  });

  it("nests the elements below a container under it, titled and described like an element", () => {
    const text = emitText(
      [stack(["Top", "Shared/Baseline/A", "Shared/Baseline/B"], ["Shared/Baseline"])],
      [],
    );
    expect(text).toContain(
      [
        "    sharedBaseline = module 'Baseline' {",
        "      #generated",
        "      description 'Shared'",
        "      metadata {",
        "        cdkPath 'S/Shared/Baseline'",
        "      }",
        "",
        "      a = topic 'A' {",
        "        #generated",
        "        description 'Shared/Baseline'",
      ].join("\n"),
    );
    expect(text).toContain("    include *\n    include s.sharedBaseline.*\n");
  });

  it("leaves out an internal element in a container like one in the module (INV-18)", () => {
    const handler = { ...element("Baseline/Handler"), kind: "internal" as const };
    const edge: Edge = {
      from: p("S/Baseline/Handler"),
      to: p("S/Baseline/Fn"),
      kind: "write",
      via: "ref",
      confidence: "high",
      evidence: ["Handler: Ref Fn"],
    };
    const base = stack(["Product", "Baseline/Fn"], ["Baseline"]);
    const withHandler = emitText([{ ...base, elements: [...base.elements, handler] }], [edge]);
    expect(withHandler).toContain("      handler = internal 'Handler' {");
    expect(withHandler).toContain("include s.baseline.* where kind is not internal");
    expect(withoutInternals(withHandler)).toBe(emitText([base], []));
  });

  it("rejects a container whose id is an element's", () => {
    const run = () => emitText([stack(["baseline", "Baseline/A"], ["Baseline"])], []);
    expect(run).toThrow(InputError);
    expect(run).toThrow(
      /Constructs S\/Baseline and S\/baseline both normalize to the LikeC4 id baseline/,
    );
  });

  it("rejects a relation from another module into a contained element whose id starts with _ and a digit", () => {
    const other = { stackPath: p("O"), elements: [element("Caller")], absorbedBy: new Map() };
    const edge: Edge = {
      from: p("O/Caller"),
      to: p("S/Baseline/1st"),
      kind: "uses",
      via: "ref",
      confidence: "high",
      evidence: ["R: T"],
    };
    const run = () => emitText([stack(["Baseline/1st"], ["Baseline"]), other], [edge]);
    expect(run).toThrow(/Construct S\/Baseline\/1st has the LikeC4 id baseline\._1st/);
  });
});
