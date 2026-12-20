import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_CONFIG, parseConfig } from "../src/core/config.js";
import { InputError } from "../src/core/errors.js";
import { defineConfig } from "../src/index.js";

const FILE = "cdk-likec4.config.ts";

function failure(value: unknown): string {
  try {
    parseConfig(value, FILE);
  } catch (error) {
    if (error instanceof InputError) return error.message;
    throw error;
  }
  throw new Error(`${JSON.stringify(value)} parsed`);
}

describe("parseConfig", () => {
  it("reads rename, title, describe and relations.minConfidence", () => {
    expect(
      parseConfig(
        {
          rename: { "ApiStack/Handler": "apiStack.orderHandler", ApiStack: "api", "A/B": "_b1" },
          title: { "apiStack.orderHandler": "注文ハンドラ" },
          describe: { apiStack: "注文 API" },
          relations: { minConfidence: "high" },
        },
        "conf/my.config.ts",
      ),
    ).toEqual({
      file: "conf/my.config.ts",
      rename: new Map([
        ["ApiStack/Handler", { module: "apiStack", id: "orderHandler" }],
        ["ApiStack", { module: undefined, id: "api" }],
        ["A/B", { module: undefined, id: "_b1" }],
      ]),
      title: new Map([["apiStack.orderHandler", "注文ハンドラ"]]),
      describe: new Map([["apiStack", "注文 API"]]),
      minConfidence: "high",
    });
  });

  it("takes from defineConfig exactly what the author wrote", () => {
    const written = { rename: { S: "s2" }, relations: { minConfidence: "low" } } as const;
    expect(defineConfig(written)).toBe(written);
    expect(parseConfig(defineConfig(written), FILE)).toEqual(parseConfig(written, FILE));
  });

  it("gives the defaults for an empty config and for empty sections", () => {
    expect(parseConfig({}, FILE)).toEqual(DEFAULT_CONFIG);
    expect(parseConfig({ rename: {}, title: {}, describe: {}, relations: {} }, "other.ts")).toEqual(
      { ...DEFAULT_CONFIG, file: "other.ts" },
    );
    expect(DEFAULT_CONFIG.minConfidence).toBe("medium");
    expect(parseConfig(Object.create(null), FILE)).toEqual(DEFAULT_CONFIG);
    for (const minConfidence of ["low", "medium", "high"] as const)
      expect(parseConfig({ relations: { minConfidence } }, FILE).minConfidence).toBe(minConfidence);
  });

  it("rejects a default export that is not a plain object", () => {
    expect(failure(undefined)).toBe(
      `${FILE} exports undefined as its default export.\n` +
        "Fix: Export the settings as an object: export default defineConfig({ ... }).",
    );
    expect(failure(null)).toMatch(/^cdk-likec4\.config\.ts exports null as/);
    expect(failure([])).toMatch(/exports an array as/);
    expect(failure(() => ({}))).toMatch(/exports a function as/);
    expect(failure("x")).toMatch(/exports a string as/);
    expect(failure(new Map())).toMatch(/exports an object that is not a plain object as/);
  });

  it("names the spec's keys that this version does not read yet", () => {
    expect(failure({ fold: {}, assembly: "cdk.out", rename: {} })).toBe(
      `${FILE} sets assembly, fold, which this version of cdk-likec4 does not support yet.\n` +
        "Fix: Remove them; this version reads only rename, title, describe, relations. " +
        "Pass the cloud assembly and the output directory with --assembly and --out.",
    );
    for (const key of ["out", "stages", "kinds", "maskAccountId"])
      expect(failure({ [key]: 1 })).toMatch(
        new RegExp(`^${FILE} sets ${key}, which .*\\nFix: Remove it; `),
      );
    expect(failure({ fold: {} })).toMatch(/reads only rename, title, describe, relations\.$/);
    expect(failure({ out: "o" })).toMatch(/relations\. Pass the cloud assembly/);
  });

  it("names unknown keys, sorted, with the keys nearest to each", () => {
    expect(failure({ renam: {}, zzz: 1, Title: {} })).toBe(
      [
        `${FILE} has unknown keys:`,
        '  "Title" (did you mean: title?)',
        '  "renam" (did you mean: rename?)',
        '  "zzz"',
        "Fix: Use only rename, title, describe, relations.",
      ].join("\n"),
    );
    expect(failure({ relations: { minConfidense: "high" } })).toBe(
      [
        `${FILE} has unknown keys in relations:`,
        '  "minConfidense" (did you mean: minConfidence?)',
        "Fix: Use only minConfidence in relations.",
      ].join("\n"),
    );
  });

  it("rejects a title or description that LikeC4 would not show", () => {
    expect(failure({ title: { "s.q": "", s: "ok", t: " \u0085\t" } })).toBe(
      `${FILE} sets title "s.q", "t" to a blank string, which LikeC4 does not show.\n` +
        "Fix: Give each key of title text with a visible character, or leave the key out.",
    );
    expect(failure({ describe: { s: "  " } })).toMatch(/sets describe "s" to a blank string/);
  });

  it("rejects sections that are not objects of strings", () => {
    expect(failure({ title: "x" })).toBe(
      `${FILE} sets title to a string.\n` +
        "Fix: Set title to an object whose values are strings, or leave it out.",
    );
    expect(failure({ rename: [] })).toMatch(/sets rename to an array\./);
    expect(failure({ describe: { b: 1, a: null, c: "ok" } })).toBe(
      `${FILE} sets describe "a" to null, "b" to a number.\nFix: Give each key of describe a string.`,
    );
    expect(failure({ rename: { a: { id: "x" } } })).toMatch(
      /sets rename "a" to an object that is not a plain object\./,
    );
    expect(failure({ relations: "high" })).toBe(
      `${FILE} sets relations to a string.\n` +
        'Fix: Set relations to an object such as { minConfidence: "medium" }, or leave it out.',
    );
  });

  it("rejects a confidence that is not low, medium or high", () => {
    expect(failure({ relations: { minConfidence: "certain" } })).toBe(
      `${FILE} sets relations.minConfidence to "certain".\n` +
        'Fix: Set it to one of "low", "medium", "high".',
    );
    expect(failure({ relations: { minConfidence: 2 } })).toMatch(
      /sets relations\.minConfidence to a number\./,
    );
  });

  it("rejects a rename to something that is no LikeC4 id, or to a LikeC4 keyword", () => {
    for (const to of [
      "",
      "1st",
      "a-b",
      "a.b.c",
      ".a",
      "a.",
      "a b",
      "a.1",
      "_",
      "__",
      "s._",
      "_.a",
      "_1q",
      "s.__1",
    ])
      expect(failure({ rename: { "S/A": to } })).toBe(
        `${FILE} renames "S/A" to ${JSON.stringify(to)}, which is no LikeC4 id that relations ` +
          "and instanceOf can reference.\n" +
          "Fix: Give an id of letters, digits and _ that starts with a letter, or with _ before " +
          "a letter, or <module>.<id> for an element.",
      );
    expect(failure({ rename: { "S/A": "s.title" } })).toBe(
      `${FILE} renames "S/A" to "s.title", but LikeC4 reserves title.\n` +
        "Fix: Choose another id; LikeC4 does not accept its keywords as ids.",
    );
    expect(failure({ rename: { S: "view" } })).toMatch(/LikeC4 reserves view\./);
    expect(failure({ rename: { S: "TopBottom" } })).toMatch(/LikeC4 reserves TopBottom\./);
    for (const rename of [
      { "S/B": "1b", "S/A": "a-b" },
      { "S/A": "a-b", "S/B": "1b" },
    ])
      expect(failure({ rename })).toMatch(/^cdk-likec4\.config\.ts renames "S\/A" to "a-b", /);
    expect(failure({ rename: { "S/A": "this.a" } })).toMatch(/LikeC4 reserves this\./);
  });
});
