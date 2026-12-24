import { describe, expect, it } from "vite-plus/test";
import { asError } from "../src/core/errors.js";
import { must } from "../src/core/must.js";

describe("must", () => {
  it("returns a value that is there, falsy ones too", () => {
    for (const value of ["bucket", "", 0, false, null]) expect(must(value)).toBe(value);
  });

  it("throws an internal error, which the CLI does not report as an input problem", () => {
    expect(() => must(new Map<string, string>().get("missing"))).toThrow(
      /^Internal error: a value that cdk-likec4 always sets is missing\. Please report it at https:\/\/github\.com\/watany-dev\/cdk-likec4\/issues with this stack trace\.$/,
    );
  });
});

describe("asError", () => {
  it("returns an Error, and throws anything else again", () => {
    const error = new SyntaxError("Unexpected token");
    expect(asError(error)).toBe(error);
    let thrown: unknown;
    try {
      asError("not an Error");
    } catch (caught) {
      thrown = caught;
    }
    expect(thrown).toBe("not an Error");
  });
});
