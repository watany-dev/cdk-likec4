import { describe, expect, it } from "vite-plus/test";
import { firstDifferentLine } from "../src/core/index.js";

describe("firstDifferentLine", () => {
  it("is undefined for equal text", () => {
    expect(firstDifferentLine("", "")).toBeUndefined();
    expect(firstDifferentLine("a\nb\n", "a\nb\n")).toBeUndefined();
  });
  it("is the 1-based line where the texts first differ", () => {
    expect(firstDifferentLine("a\nb\nc\n", "a\nx\nc\n")).toBe(2);
    expect(firstDifferentLine("a\n", "b\n")).toBe(1);
    expect(firstDifferentLine("a\nb\n", "a\nb\nc\n")).toBe(3);
    expect(firstDifferentLine("a\nb\nc\n", "a\nb\n")).toBe(3);
    expect(firstDifferentLine("a\nb", "a\nb\n")).toBe(2);
    expect(firstDifferentLine("a\r\nb\n", "a\nb\n")).toBe(1);
    expect(firstDifferentLine("", "a")).toBe(1);
  });
  it("counts an extra trailing blank line as the line after the last shared one", () => {
    expect(firstDifferentLine("a\nb\n\n", "a\nb\n")).toBe(3);
    expect(firstDifferentLine("a\nb\n\n// note\n", "a\nb\n")).toBe(3);
    expect(firstDifferentLine("a\nb\n", "a\nb\n\n")).toBe(3);
    expect(firstDifferentLine("\uFEFFa\n", "a\n")).toBe(1);
  });
});
