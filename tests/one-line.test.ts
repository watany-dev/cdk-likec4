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

  it("INV-12: leaves no line break, and splits lines where LikeC4 does, at CR, LF and CRLF", () => {
    // Every message of up to 6 characters over these 5: 19,531 messages.
    let layer = [""];
    const messages = [""];
    for (let length = 1; length <= 6; length++) {
      layer = layer.flatMap((prefix) => ["a", "b", " ", "\r", "\n"].map((char) => prefix + char));
      messages.push(...layer);
    }
    for (const message of messages) {
      const lines = message
        .split(/\r\n|\r|\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
      const expected = lines.length > 1 ? `${lines[0]} ... ${lines.at(-1)}` : (lines[0] ?? "");
      const shown = (text: string) => JSON.stringify(text);
      expect([shown(message), shown(oneLine(message))]).toEqual([shown(message), shown(expected)]);
    }
  });
});
