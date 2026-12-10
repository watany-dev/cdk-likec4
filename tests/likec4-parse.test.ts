import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { LikeC4 } from "likec4";
import { describe, expect, it } from "vite-plus/test";
import { emit } from "../src/core/emit.js";
import type { Folded } from "../src/core/fold.js";
import { constructPath } from "../src/core/ir.js";
import { ICON_RULES } from "../src/core/registry.js";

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
        kind: "function",
        icon: "aws:lambda",
        cfnTypes: ["AWS::Lambda::Function"],
      })),
      absorbedBy: new Map(),
    };
    const edges = paths.slice(1).map((to, index) => ({
      from: paths[index] as (typeof paths)[number],
      to,
      kind: "read" as const,
      via: "iam" as const,
      confidence: "high" as const,
      evidence: [`P${index}: s3:GetObject`],
    }));
    expect(await errorsOf(emit(folded, edges))).toEqual([]);
  }, 120000);

  it("for module names that are LikeC4 keywords", async () => {
    for (const word of ["Model", "View", "Tag", "Title"]) {
      const folded: Folded = {
        stackPath: constructPath(word),
        elements: [{ path: constructPath("Fn"), kind: "function", icon: undefined, cfnTypes: [] }],
        absorbedBy: new Map(),
      };
      expect(await errorsOf(emit(folded, []))).toEqual([]);
    }
  }, 60000);

  it("for titles and evidence with quotes, backslashes, braces and control characters", async () => {
    const odd = "It's a \\ {x} ${y} // \r\n\tz";
    const folded: Folded = {
      stackPath: constructPath("Stack"),
      elements: [
        { path: constructPath(`A ${odd}`), kind: "function", icon: undefined, cfnTypes: [odd] },
        { path: constructPath("B"), kind: "bucket", icon: undefined, cfnTypes: [] },
      ],
      absorbedBy: new Map(),
    };
    const text = emit(folded, [
      {
        from: constructPath(`A ${odd}`),
        to: constructPath("B"),
        kind: "read",
        via: "iam",
        confidence: "high",
        evidence: [`Raw: ${odd}`],
      },
    ]);
    expect(text).not.toMatch(/[\r\t]/);
    expect(await errorsOf(text)).toEqual([]);
  }, 60000);

  it("for every icon in the registry, and rejects an icon LikeC4 does not bundle", async () => {
    const icons = [...new Set(ICON_RULES.map(([, icon]) => icon))];
    const folded = (list: readonly `aws:${string}`[]): Folded => ({
      stackPath: constructPath("Stack"),
      elements: list.map((icon, index) => ({
        path: constructPath(`E${index}`),
        kind: "resource",
        icon,
        cfnTypes: [],
      })),
      absorbedBy: new Map(),
    });
    expect(await errorsOf(emit(folded(icons), []))).toEqual([]);
    expect(await errorsOf(emit(folded(["aws:not-a-real-icon"]), []))).toEqual([
      expect.stringMatching(/not-a-real-icon/),
    ]);
  }, 60000);
});
