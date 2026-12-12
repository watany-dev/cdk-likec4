// PROTOTYPE: covers the shared security group modes on the prototype apps.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { synth } from "../prototypes/shared-sg/app.js";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";
import { parseSharedGroupMode } from "../src/core/shared-sg.js";

const root = mkdtempSync(join(tmpdir(), "shared-sg-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const assemblies = Object.fromEntries(
  (["small", "large"] as const).map((size) => {
    synth(size, join(root, size));
    return [size, loadAssembly(join(root, size))];
  }),
);
const run = (size: "small" | "large", mode: string) =>
  generate({ ...assemblies[size]!, sharedGroups: parseSharedGroupMode(mode) });
const count = (model: string, pattern: RegExp) => model.match(pattern)?.length ?? 0;

describe("shared security groups (prototype)", () => {
  it("parses modes", () => {
    expect(parseSharedGroupMode(undefined)).toEqual({ mode: "box" });
    expect(parseSharedGroupMode("")).toEqual({ mode: "box" });
    expect(parseSharedGroupMode("member")).toEqual({ mode: "member" });
    expect(parseSharedGroupMode("hybrid:6")).toEqual({ mode: "hybrid", maxEdges: 6 });
    expect(() => parseSharedGroupMode("nope")).toThrow(/Unknown/);
  });

  it("box keeps the groups as they are", () => {
    const { model, decisions } = run("small", "box");
    expect(decisions).toEqual([]);
    expect(model).toContain("appSg = resource 'AppSg'");
  });

  it("rewire moves each connect end to every user", () => {
    const { model, decisions } = run("small", "rewire");
    expect(decisions).toEqual([expect.stringMatching(/AppSg: 3 users, 2 peers, 6 .* rewire$/)]);
    expect(model).not.toContain("'AppSg'");
    expect(count(model, /-\[connect\]->/g)).toBe(7);
  });

  it("member keeps a shielded box that each user uses", () => {
    const { model } = run("large", "member");
    expect(count(model, /icon bootstrap:shield-lock/g)).toBe(2);
    expect(count(model, /-\[uses\]-> (appSg|toolsSg)/g)).toBe(10);
  });

  it("hybrid rewires small groups and boxes large ones", () => {
    const { model, decisions } = run("large", "hybrid:6");
    expect(decisions).toEqual([
      expect.stringMatching(/AppSg: .* member$/),
      expect.stringMatching(/ToolsSg: .* rewire$/),
    ]);
    expect(model).toContain("appSg = security 'AppSg'");
    expect(model).not.toContain("'ToolsSg'");
  });
});
