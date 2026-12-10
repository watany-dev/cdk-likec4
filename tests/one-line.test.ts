import { describe, expect, it } from "vite-plus/test";
import { oneLine } from "../src/core/index.js";

describe("oneLine", () => {
  it("joins the first and last non-empty lines, trimmed", () => {
    expect(oneLine("Expecting: one of:\n  1. [a]\n  2. [b]\nbut found: '}'")).toBe(
      "Expecting: one of: ... but found: '}'",
    );
    expect(oneLine("\n first \r\n\n middle\n last \n \n")).toBe("first ... last");
  });
  it("keeps a message that has one non-empty line, without the blank lines", () => {
    expect(oneLine("Could not resolve 'x'.")).toBe("Could not resolve 'x'.");
    expect(oneLine("Could not resolve 'x'.\n")).toBe("Could not resolve 'x'.");
    expect(oneLine(" \n")).toBe("");
  });
});
