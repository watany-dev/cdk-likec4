import { readFileSync } from "node:fs";
import { emitText, multiStackAssembly } from "./helpers.js";
import type { TestStack } from "./helpers.js";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { LikeC4 } from "likec4";
import { describe, expect, it } from "vite-plus/test";
import { parseConfig } from "../src/core/config.js";
import type { Folded } from "../src/core/fold.js";
import { generate, InputError } from "../src/core/index.js";
import { constructPath } from "../src/core/ir.js";
import type { EdgeKind } from "../src/core/ir.js";
import { ICON_RULES, KIND_STYLES, RELATION_STYLES } from "../src/core/registry.js";
import type { ElementKind, Icon } from "../src/core/registry.js";

function likec4Keywords(): string[] {
  const entry = createRequire(import.meta.url).resolve("likec4");
  const grammar = readFileSync(join(dirname(entry), "chunks", "node.mjs"), "utf8");
  const words = [...grammar.matchAll(/"\$type":"Keyword","value":"([A-Za-z][A-Za-z0-9]*)"/g)];
  return [...new Set(words.map((match) => match[1] as string))].sort();
}

async function errorsOf(source: string): Promise<string[]> {
  const likec4 = await LikeC4.fromSource(source);
  try {
    return likec4.getErrors().map((error) => `line ${error.line}: ${error.message}`);
  } finally {
    await likec4.dispose();
  }
}

describe("emitted model.c4 is accepted by the LikeC4 parser", () => {
  const keywords = likec4Keywords();

  it("reads the keyword list from the installed LikeC4 grammar", () => {
    expect(keywords).toEqual(expect.arrayContaining(["model", "title", "tag", "views"]));
    expect(keywords.length).toBeGreaterThan(100);
  });

  it("for elements and relation endpoints named after every LikeC4 keyword", async () => {
    const paths = keywords.map((word) => constructPath(word));
    const folded: Folded = {
      stackPath: constructPath("Stack"),
      elements: paths.map((path) => ({
        path,
        primaryType: "T",
        kind: "function",
        icon: "aws:lambda",
        cfnTypes: ["AWS::Lambda::Function"],
      })),
      absorbedBy: new Map(),
    };
    const full = (path: string) => constructPath(`Stack/${path}`);
    const edges = paths.slice(1).map((to, index) => ({
      from: full(paths[index] as string),
      to: full(to),
      kind: "read" as const,
      via: "iam" as const,
      confidence: "high" as const,
      evidence: [`P${index}: s3:GetObject`],
    }));
    expect(await errorsOf(emitText([folded], edges))).toEqual([]);
  }, 120000);

  it("for module names that are LikeC4 keywords", async () => {
    for (const word of ["Model", "View", "Tag", "Title"]) {
      const folded: Folded = {
        stackPath: constructPath(word),
        elements: [
          {
            path: constructPath("Fn"),
            primaryType: "T",
            kind: "function",
            icon: undefined,
            cfnTypes: [],
          },
        ],
        absorbedBy: new Map(),
      };
      expect(await errorsOf(emitText([folded], []))).toEqual([]);
    }
  }, 60000);

  it("for titles, descriptions and evidence with quotes, backslashes, braces and control characters", async () => {
    const odd = "It's a \\ {x} ${y} // \r\n\tz";
    // The last path segment is the title and the rest the description, so each gets the odd text.
    const path = `P ${odd}/A ${odd.replaceAll("/", "")}`;
    const folded: Folded = {
      stackPath: constructPath("Stack"),
      elements: [
        {
          path: constructPath(path),
          primaryType: "T",
          kind: "function",
          icon: undefined,
          cfnTypes: [odd],
        },
        {
          path: constructPath("B"),
          primaryType: "T",
          kind: "bucket",
          icon: undefined,
          cfnTypes: [],
        },
      ],
      absorbedBy: new Map(),
    };
    const text = emitText(
      [folded],
      [
        {
          from: constructPath(`Stack/${path}`),
          to: constructPath("Stack/B"),
          kind: "read",
          via: "iam",
          confidence: "high",
          evidence: [`Raw: ${odd}`],
        },
      ],
    );
    expect(text).not.toMatch(/[\r\t]/);
    expect(text).toContain("= function 'A It\\'s a \\\\ {x} ${y}     z' {");
    expect(await errorsOf(text)).toEqual([]);
  }, 60000);

  it("applies the color and shape of every element kind and the label, color and line of every relationship kind", async () => {
    const kinds = Object.keys(KIND_STYLES) as ElementKind[];
    const folded: Folded = {
      stackPath: constructPath("Stack"),
      elements: kinds.map((kind) => ({
        path: constructPath(`Group/${kind}/Resource`),
        primaryType: "T",
        kind,
        icon: undefined,
        cfnTypes: [],
      })),
      absorbedBy: new Map(),
    };
    const edges = (Object.keys(RELATION_STYLES) as EdgeKind[]).map((kind, index) => ({
      from: constructPath(`Stack/Group/${kinds[index] as string}/Resource`),
      to: constructPath(`Stack/Group/${kinds[index + 1] as string}/Resource`),
      kind,
      via: "iam" as const,
      confidence: "high" as const,
      evidence: ["P: s3:GetObject"],
    }));
    const text = emitText([folded], edges);
    expect(await errorsOf(text)).toEqual([]);
    const likec4 = await LikeC4.fromSource(text);
    try {
      const model = await likec4.computedModel();
      const nodes = new Map(
        [...model.views()].flatMap((view) =>
          [...view.nodes()]
            .filter((node) => !node.isGroup())
            .map((node) => [String(node.id), node]),
        ),
      );
      expect(nodes.size).toBe(kinds.length + 1);
      for (const kind of kinds) {
        const node = nodes.get(
          `stack.group${kind.charAt(0).toUpperCase()}${kind.slice(1)}Resource`,
        );
        expect(node?.title).toBe("Resource");
        expect(node?.$node.description).toEqual({ txt: `Group/${kind}` });
        expect([node?.color, node?.shape]).toEqual([
          KIND_STYLES[kind].color,
          KIND_STYLES[kind].shape,
        ]);
      }
      const relations = [...model.relationships()];
      expect(relations).toHaveLength(edges.length);
      for (const relation of relations) {
        const style = RELATION_STYLES[relation.kind as EdgeKind];
        expect([relation.technology, relation.color, relation.line]).toEqual([
          style.title,
          style.color,
          style.line,
        ]);
      }
      const titles = Object.values(RELATION_STYLES).map((style) => style.title);
      expect(new Set(titles).size).toBe(titles.length);
      expect(titles).not.toContain("");
    } finally {
      await likec4.dispose();
    }
  }, 60000);

  it("for every icon in the registry, and rejects an icon LikeC4 does not bundle", async () => {
    const icons = [...new Set(ICON_RULES.map(([, icon]) => icon))];
    const folded = (list: readonly Icon[]): Folded => ({
      stackPath: constructPath("Stack"),
      elements: list.map((icon, index) => ({
        path: constructPath(`E${index}`),
        primaryType: "T",
        kind: "resource",
        icon,
        cfnTypes: [],
      })),
      absorbedBy: new Map(),
    });
    expect(await errorsOf(emitText([folded(icons)], []))).toEqual([]);
    expect(await errorsOf(emitText([folded(["aws:not-a-real-icon"])], []))).toEqual([
      expect.stringMatching(/not-a-real-icon/),
    ]);
  }, 60000);

  it("for a container or an element in it whose id starts with _ and a digit, or stops with an error when a view or relation would reference it after a dot", async () => {
    const element = (path: string, kind: ElementKind) => ({
      path: constructPath(path),
      primaryType: "T",
      kind,
      icon: undefined,
      cfnTypes: [],
    });
    const relation = (from: string, to: string) => ({
      from: constructPath(`S/${from}`),
      to: constructPath(`S/${to}`),
      kind: "uses" as const,
      via: "ref" as const,
      confidence: "high" as const,
      evidence: ["R: T"],
    });
    for (const box of ["Baseline", "1Baseline"])
      for (const fn of ["Fn", "1Fn"])
        for (const inner of [false, true]) {
          const folded = {
            stackPath: constructPath("S"),
            elements: [
              element("Product", "management"),
              element(`${box}/${fn}`, "function"),
              element(`${box}/Alarm`, "alarm"),
              element(`${box}/Key`, "key"),
              element(`${box}/Handler`, "internal"),
            ],
            absorbedBy: new Map(),
            containers: [constructPath(box)],
          };
          const edges = [
            relation("Product", box),
            ...(inner ? [relation(`${box}/${fn}`, `${box}/Key`)] : []),
          ];
          const run = () => emitText([folded], edges);
          if (box === "1Baseline")
            expect(run).toThrow(
              /^Construct S\/1Baseline has the LikeC4 id _1Baseline, which the views of its module/,
            );
          else if (fn === "1Fn" && inner)
            expect(run).toThrow(
              /^Construct S\/Baseline\/1Fn has the LikeC4 id baseline\._1Fn, which a relation in its module/,
            );
          else expect(await errorsOf(run())).toEqual([]);
        }
  }, 60000);

  it("for a container holding elements of every split kind, with relations into it from its module and from another module", async () => {
    const element = (path: string, kind: ElementKind) => ({
      path: constructPath(path),
      primaryType: "T",
      kind,
      icon: undefined,
      cfnTypes: [],
    });
    const catalog = {
      stackPath: constructPath("Catalog"),
      elements: [
        element("Product", "management"),
        element("Baseline/Fn", "function"),
        element("Baseline/Alarm", "alarm"),
        element("Baseline/Key", "key"),
        element("Baseline/Handler", "internal"),
      ],
      absorbedBy: new Map(),
      containers: [constructPath("Baseline")],
    };
    const other: Folded = {
      stackPath: constructPath("Other"),
      elements: [element("Caller", "function")],
      absorbedBy: new Map(),
    };
    const relation = (from: string, to: string, kind: EdgeKind) => ({
      from: constructPath(from),
      to: constructPath(to),
      kind,
      via: "ref" as const,
      confidence: "high" as const,
      evidence: ["R: T"],
    });
    const text = emitText(
      [catalog, other],
      [
        relation("Catalog/Product", "Catalog/Baseline", "deploy"),
        relation("Catalog/Baseline/Fn", "Catalog/Baseline/Key", "uses"),
        relation("Catalog/Baseline/Alarm", "Catalog/Baseline/Fn", "monitor"),
        relation("Catalog/Baseline/Handler", "Catalog/Baseline/Fn", "uses"),
        relation("Other/Caller", "Catalog/Baseline/Fn", "invoke"),
      ],
    );
    expect(await errorsOf(text)).toEqual([]);
    const likec4 = await LikeC4.fromSource(text);
    try {
      const model = await likec4.computedModel();
      const shown = (id: string) =>
        [...(model.findView(id)?.nodes() ?? [])].map((node) => String(node.id)).sort();
      expect(shown("catalog")).toEqual([
        "catalog",
        "catalog.baseline",
        "catalog.baseline.fn",
        "catalog.product",
        "other",
      ]);
      expect(shown("alarms")).toContain("catalog.baseline.alarm");
      expect(shown("encryption")).toContain("catalog.baseline.key");
      expect(shown("internals")).toContain("catalog.baseline.handler");
    } finally {
      await likec4.dispose();
    }
  }, 60000);

  it("for several modules with relations inside and across modules", async () => {
    const stack = (stackPath: string, ...paths: string[]): Folded => ({
      stackPath: constructPath(stackPath),
      elements: paths.map((path) => ({
        path: constructPath(path),
        primaryType: "T",
        kind: "function",
        icon: "aws:lambda",
        cfnTypes: ["AWS::Lambda::Function"],
      })),
      absorbedBy: new Map(),
    });
    const relation = (from: string, to: string) => ({
      from: constructPath(from),
      to: constructPath(to),
      kind: "read" as const,
      via: "iam" as const,
      confidence: "high" as const,
      evidence: ["P: s3:GetObject"],
    });
    const text = emitText(
      [
        stack("Api", "Data", "Handler", "View"),
        stack("Data", "Orders", "Task_1"),
        stack("9", "Model", "1st"),
      ],
      [
        relation("Api/Handler", "Api/Data"),
        relation("Api/Handler", "Data/Orders"),
        relation("Data/Orders", "Api/View"),
        relation("Api/Handler", "Data/Task_1"),
        relation("9/Model", "Api/Handler"),
        relation("9/1st", "9/Model"),
      ],
    );
    expect(await errorsOf(text)).toEqual([]);
    const likec4 = await LikeC4.fromSource(text);
    try {
      const model = await likec4.computedModel();
      expect(
        [...model.relationships()].map((r) => `${r.source.id} -> ${r.target.id}`).sort(),
      ).toEqual([
        "_9._1st -> _9.model",
        "_9.model -> api.handler",
        "api.handler -> api.data",
        "api.handler -> data.orders",
        "api.handler -> data.task_1",
        "data.orders -> api._view",
      ]);
      expect([...model.views()].map((view) => view.id).sort()).toEqual([
        "_9",
        "api",
        "data",
        "index",
      ]);
    } finally {
      await likec4.dispose();
    }
  }, 60000);

  it("for a relation between a stack and its element when an element has the module's id: LikeC4 rejects it instead of drawing it to that element", async () => {
    const el = (path: string): Folded["elements"][number] => ({
      path: constructPath(path),
      primaryType: "T",
      kind: "function",
      icon: undefined,
      cfnTypes: ["AWS::Lambda::Function"],
    });
    const relation = (from: string, to: string) => ({
      from: constructPath(from),
      to: constructPath(to),
      kind: "deploy" as const,
      via: "ref" as const,
      confidence: "high" as const,
      evidence: ["Pipe: AWS::CodePipeline::Pipeline"],
    });
    const orders: Folded = {
      stackPath: constructPath("Orders"),
      elements: [el("Orders"), el("Pipe")],
      absorbedBy: new Map(),
    };
    for (const [from, to] of [
      ["Orders/Pipe", "Orders"],
      ["Orders", "Orders/Pipe"],
    ] as const) {
      const text = emitText([orders], [relation(from, to)]);
      expect(await errorsOf(text)).toEqual([
        expect.stringContaining("Invalid parent-child relationship"),
      ]);
    }
  }, 60000);

  it("INV-46: for every rename value that the config accepts, as a module id, the view it names and an element id: each id of up to three of a, A, _ and 1, and each keyword as written and capitalized", async () => {
    const small: string[] = [];
    const grow = (id: string): void => {
      small.push(id);
      if (id.length < 3) for (const next of ["a", "A", "_", "1"]) grow(`${id}${next}`);
    };
    for (const first of ["a", "A", "_", "1"]) grow(first);
    const capitalized = keywords.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`);
    const accepted = [...new Set([...small, ...keywords, ...capitalized])].filter((id) => {
      try {
        parseConfig({ rename: { S: id } }, "cdk-likec4.config.ts");
        return true;
      } catch (error) {
        if (error instanceof InputError) return false;
        throw error;
      }
    });
    // LikeC4 reads these after a dot, so the config takes them. It reads _1 only before a dot.
    expect(accepted).toEqual(expect.arrayContaining(["__a", "a_1", "A", "Model"]));
    expect(accepted).not.toContain("_1");
    const stack: TestStack = {
      resources: {
        Fn: {
          type: "AWS::Lambda::Function",
          path: "Fn/Resource",
          properties: { Role: { "Fn::GetAtt": ["Role", "Arn"] } },
        },
        Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
        Policy: {
          type: "AWS::IAM::Policy",
          path: "Fn/Role/Policy/Resource",
          properties: {
            Roles: [{ Ref: "Role" }],
            PolicyDocument: {
              Statement: [
                {
                  Effect: "Allow",
                  Action: "sqs:SendMessage",
                  Resource: { "Fn::GetAtt": ["Q", "Arn"] },
                },
              ],
            },
          },
        },
        Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
      },
    };
    const { model } = generate(
      multiStackAssembly(Object.fromEntries(accepted.map((_, index) => [`S${index}`, stack]))),
      parseConfig(
        {
          rename: Object.fromEntries(
            accepted.flatMap((id, index) => [
              [`S${index}`, id],
              [`S${index}/Fn`, id],
            ]),
          ),
        },
        "cdk-likec4.config.ts",
      ),
    );
    expect(await errorsOf(model)).toEqual([]);
  }, 120000);
});
