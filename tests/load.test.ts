import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";

const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-load-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("loadAssembly", () => {
  it("reports a missing or unparsable file as an input error", () => {
    expect(() => loadAssembly(join(dir, "missing"))).toThrow(
      expect.objectContaining({ code: "invalid-input" }),
    );
    writeFileSync(join(dir, "manifest.json"), "not json");
    expect(() => loadAssembly(dir)).toThrow(expect.objectContaining({ code: "invalid-input" }));
  });
});
