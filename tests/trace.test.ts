import { describe, expect, it } from "vite-plus/test";
// @ts-expect-error The gate is deliberately plain ESM for direct Node execution.
import { checkTrace } from "../scripts/check-invariants.mjs";

const table = (...rows: string[]) =>
  ["| ID | 守る条件 |", "| -- | -- |", ...rows.map((row) => `| ${row} |`)].join("\n");
const one = table("INV-1 | 条件");
const proof = 'it("INV-1: ok", () => {});';

describe("invariant trace gate", () => {
  it("accepts numbered test titles, also inside describe", () => {
    const doc = table("INV-1 | 条件", "INV-2 | 条件");
    expect(checkTrace(doc, 'it("INV-1 INV-2: contract", () => {})')).toBe(2);
    expect(checkTrace(doc, `describe("a", () => { ${proof} it('INV-2: "ok"', () => {}); })`)).toBe(
      2,
    );
    expect(checkTrace(one, 'it("INV-1: ok", { skip: false }, () => {})')).toBe(1);
  });

  it("rejects missing IDs and empty documentation", () => {
    expect(() => checkTrace(one, "")).toThrow(/Missing PBT test titles: INV-1$/);
    expect(() => checkTrace(one, 'it("INV-10: other", () => {})')).toThrow(/titles: INV-1$/);
    expect(() => checkTrace("no IDs", "")).toThrow(/No invariants/);
    expect(() => checkTrace(table("INV-1 | 廃止。"), "")).toThrow(/No invariants/);
  });

  it.each([
    ["a mention in a comment", "// INV-1"],
    ["a line comment", `// ${proof}`],
    ["a block comment", `/* ${proof} */`],
    ["a string", `const source = '${proof}';`],
    ["it.skip", 'it.skip("INV-1: ok", () => {})'],
    ["it.todo", 'it.todo("INV-1: ok")'],
    ["a skip option", 'it("INV-1: ok", { skip: true }, () => {})'],
    ["describe.skip", `describe.skip("a", () => { ${proof} })`],
    ["describe.skip.each", `describe.skip.each([1])("a", () => { ${proof} })`],
    ["describe.skipIf", `describe.skipIf(ci)("a", () => { ${proof} })`],
    ["a nested describe.skip", `describe.skip("a", () => { describe("b", () => { ${proof} }) })`],
    ["a describe title", 'describe("INV-1", () => {})'],
  ])("does not count %s as a test", (_, tests) => {
    expect(() => checkTrace(one, tests)).toThrow(/^Missing PBT test titles: INV-1$/);
  });

  it.each([
    ["it", 'it("INV-99: ok", () => {})'],
    ["it.each", 'it.each([1])("INV-99: %s", () => {})'],
    ["describe", 'describe("INV-99", () => {})'],
  ])("rejects an undocumented ID in the title of %s", (_, tests) => {
    expect(() => checkTrace(one, `${proof}\n${tests}`)).toThrow(/^Test titles .*: INV-99$/);
  });

  it("rejects two rows with the same ID", () => {
    const doc = table("INV-1 | 条件", "INV-1 | 別の条件");
    expect(() => checkTrace(doc, proof)).toThrow(/^Duplicate rows: INV-1$/);
  });

  it("rejects a number without a row", () => {
    const doc = table("INV-1 | 条件", "INV-3 | 条件");
    const tests = 'it("INV-1 INV-3: ok", () => {})';
    expect(() => checkTrace(doc, tests)).toThrow(/^Missing rows: INV-2$/);
    // The last row leaves no gap in the numbers, so the prose or the test title has to tell.
    expect(() => checkTrace(`INV-1〜2 の説明\n${one}\nINV-2 を参照`, proof)).toThrow(
      /^Missing rows: INV-2$/,
    );
  });

  it("keeps 廃止 and 欠番 rows out of the tests but requires every other ID", () => {
    const doc = table(
      "INV-1 | 廃止。理由",
      "INV-2 | 条件",
      "INV-3 | 欠番。理由",
      "INV-4 | 条件。廃止ではない",
    );
    expect(checkTrace(doc, 'it("INV-2 INV-4: ok", () => {})')).toBe(2);
    expect(() => checkTrace(doc, 'it("INV-2: ok", () => {})')).toThrow(/titles: INV-4$/);
    expect(() => checkTrace(doc, 'it("INV-2 INV-3 INV-4: ok", () => {})')).toThrow(
      /^Test titles name IDs that are not active: INV-3$/,
    );
  });
});
