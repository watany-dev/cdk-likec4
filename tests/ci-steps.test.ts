import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const runs = (workflow: string): string[] =>
  [...readFileSync(`.github/workflows/${workflow}`, "utf8").matchAll(/^ +- run: (.+)$/gm)].map(
    (match) => match[1] ?? "",
  );
const scripts: Record<string, string> = JSON.parse(readFileSync("package.json", "utf8")).scripts;
const check = scripts.check?.split(" && ") ?? [];

describe("workflow steps", () => {
  it("ci.yml runs every command of npm run check, in order", () => {
    const ci = runs("ci.yml");
    const start = ci.indexOf(check[0] ?? "");
    expect(check.length).toBeGreaterThan(1);
    expect(ci.slice(start, start + check.length)).toEqual(check);
  });
  it("release.yml runs the ci.yml steps, then publishes", () => {
    const release = runs("release.yml").flatMap((step) =>
      step === "npm run check" ? check : [step],
    );
    expect(release).toEqual([...runs("ci.yml"), "npm publish --access public"]);
  });
});
