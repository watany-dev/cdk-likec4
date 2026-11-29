import { describe, expect, it } from "vite-plus/test";
// @ts-expect-error The gate is deliberately plain ESM for direct Node execution.
import { checkTrace } from "../scripts/check-invariants.mjs";

describe("invariant trace gate", () => {
  it("accepts numbered test titles", () => {
    expect(checkTrace("INV-1 INV-2", 'it("INV-1 INV-2: contract", () => {})')).toBe(2);
  });
  it("rejects missing IDs, comments-only matches and empty documentation", () => {
    expect(() => checkTrace("INV-1", "// INV-1")).toThrow(/Missing/);
    expect(() => checkTrace("INV-1", 'it("INV-10: other", () => {})')).toThrow(/Missing/);
    expect(() => checkTrace("no IDs", "")).toThrow(/No invariants/);
  });
  it("skips retired rows but still checks the IDs they name", () => {
    const doc = "| INV-1 | 廃止。INV-2 に置き換え。 | - |\n| INV-2 | active | x |";
    expect(checkTrace(doc, 'it("INV-2: contract", () => {})')).toBe(1);
    expect(() => checkTrace(doc, 'it("INV-1: old", () => {})')).toThrow(
      /Missing PBT test titles: INV-2$/,
    );
    expect(() => checkTrace("| INV-1 | active, not 廃止 | x |", "")).toThrow(/INV-1/);
  });
});
