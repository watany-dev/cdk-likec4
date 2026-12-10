import { describe, expect, it } from "vite-plus/test";
// @ts-expect-error The gate is deliberately plain ESM for direct Node execution.
import { checkTrace, retiredIds } from "../scripts/check-invariants.mjs";

describe("invariant trace gate", () => {
  it("accepts numbered test titles", () => {
    expect(checkTrace("INV-1 INV-2", 'it("INV-1 INV-2: contract", () => {})')).toBe(2);
  });
  it("rejects missing IDs, comments-only matches and empty documentation", () => {
    expect(() => checkTrace("INV-1", "// INV-1")).toThrow(/Missing/);
    expect(() => checkTrace("INV-1", 'it("INV-10: other", () => {})')).toThrow(/Missing/);
    expect(() => checkTrace("no IDs", "")).toThrow(/No invariants/);
  });
  it("skips retired table rows but still requires every active ID", () => {
    const doc = [
      "INV-1〜3 の説明",
      "| ID    | 守る条件 |",
      "| INV-1 | 廃止。理由 |",
      "| INV-2 | 条件 |",
      "| INV-3 | 条件。廃止ではない |",
    ].join("\n");
    expect([...retiredIds(doc)]).toEqual(["INV-1"]);
    expect(checkTrace(doc, 'it("INV-2 INV-3: ok", () => {})')).toBe(2);
    expect(() => checkTrace(doc, 'it("INV-2: ok", () => {})')).toThrow(/INV-3/);
    expect(() => checkTrace("| INV-1 | 廃止。 |", "")).toThrow(/No invariants/);
  });
});
