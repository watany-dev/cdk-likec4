import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { main } from "../src/cli/main.js";
import { compare } from "../src/core/compare.js";
import { assembly } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-root-pbt-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// "a-b" sorts before "a/x" in byte order, though a walk in name order reaches "a" first.
const pathArb = fc.array(fc.constantFrom("a", "a-b", "x"), { maxLength: 3 });

const appArb = fc.record({
  path: pathArb,
  fixture: fc.constantFrom(...FIXTURE_NAMES),
  output: fc.constantFrom("cdk.out", "build/cdk.out"),
  cdkJson: fc.boolean(),
  config: fc.boolean(),
});

const isUnder = (path: string, ancestor: string) => `${path}/`.startsWith(`${ancestor}/`);

/** Apps none of which is in the folder of another, so that each writes its own model.c4. */
const appsArb = fc
  .array(appArb, { minLength: 1, maxLength: 3 })
  .map((apps) =>
    apps
      .map((app) => ({ ...app, path: ["root", ...app.path].join("/") }))
      .filter(
        ({ path }, i, all) =>
          !all.some(
            (other, j) => i !== j && isUnder(path, other.path) && (path !== other.path || j < i),
          ),
      ),
  );

function writeAssembly(to: string): void {
  mkdirSync(to, { recursive: true });
  const { files } = assembly({ B: { type: "AWS::S3::Bucket", path: "B/Resource" } });
  for (const [file, json] of Object.entries(files))
    writeFileSync(join(to, file), JSON.stringify(json));
}

const linked = join(dir, "linked");
writeAssembly(linked);

/** What --root must not count, each written into a folder of its own that holds no cdk.json. */
const DECOYS = {
  "web manifest": (at: string) =>
    writeFileSync(join(at, "manifest.json"), JSON.stringify({ name: "PWA", icons: [] })),
  node_modules: (at: string) => writeAssembly(join(at, "node_modules", "app", "cdk.out")),
  "dot directory": (at: string) => writeAssembly(join(at, ".cache", "cdk.out")),
  link: (at: string) => symlinkSync(linked, join(at, "cdk.out"), "dir"),
};
const decoysArb = fc.array(
  fc.record({
    path: pathArb,
    kind: fc.constantFrom("web manifest", "node_modules", "dot directory", "link"),
  }),
  { maxLength: 4 },
);

async function gen(args: readonly string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) };
  return { code: await main(["gen", ...args], io, cwd), out, err };
}

/** Every model.c4 under `cwd` with its text, by path. */
const models = (cwd: string) =>
  new Map(
    readdirSync(cwd, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith("model.c4"))
      .sort(compare)
      .map((file) => [file, readFileSync(join(cwd, file), "utf8")]),
  );

describe("cdk-likec4 --root invariants", () => {
  it("INV-57: gen --root writes, for each app and for nothing else, byte for byte the model.c4 that gen writes run in the app's folder, and prints the same lines in the order of the assembly paths", async () => {
    await fc.assert(
      fc.asyncProperty(appsArb, decoysArb, async (apps, decoys) => {
        const cwd = mkdtempSync(join(dir, "case-"));
        const runs = apps.map(({ path, fixture, output, cdkJson, config }) => {
          const assemblyDir = `${path}/${output}`;
          cpSync(join(inject("assemblies"), fixture), join(cwd, assemblyDir), { recursive: true });
          if (cdkJson) writeFileSync(join(cwd, path, "cdk.json"), JSON.stringify({ output }));
          const app = cdkJson ? path : assemblyDir;
          if (config)
            writeFileSync(
              join(cwd, app, "cdk-likec4.config.ts"),
              'export default { relations: { minConfidence: "high" } };\n',
            );
          return { app, assemblyDir, given: cdkJson ? output : "." };
        });
        decoys.forEach(({ path, kind }, i) => {
          const at = join(cwd, "root", ...path, `decoy${i}`);
          mkdirSync(at, { recursive: true });
          DECOYS[kind](at);
        });

        const expected = { code: 0, out: [] as string[], err: [] as string[] };
        for (const { app, given } of runs.sort((a, b) => compare(a.assemblyDir, b.assemblyDir))) {
          const alone = await gen(["--assembly", given], join(cwd, app));
          expect(alone.code).toBe(0);
          const prefix = app === "root" ? "" : `${app.slice("root/".length)}: `;
          const prefixed = (text: string) => text.replaceAll(/^/gm, prefix);
          expected.out.push(...alone.out.map(prefixed));
          expected.err.push(...alone.err.map(prefixed));
        }
        const written = models(cwd);
        expect(written.size).toBe(runs.length);
        for (const file of written.keys()) rmSync(dirname(join(cwd, file)), { recursive: true });

        expect(await gen(["--root", "root"], cwd)).toEqual(expected);
        expect(models(cwd)).toEqual(written);
        rmSync(cwd, { recursive: true });
      }),
    );
  });
});
