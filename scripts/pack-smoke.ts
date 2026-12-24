import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const fixture = process.env.FIXTURE ?? "artifact-store";
const assembly = resolve("cdk.out");
if (!existsSync(join(assembly, "manifest.json")))
  throw new Error(`No cloud assembly at ${assembly}. Run \`npm run synth\` first.`);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const tsc = resolve("node_modules/typescript/bin/tsc");
const work = mkdtempSync(join(tmpdir(), "cdk-likec4-pack-"));
// --tarball <file> tests a tarball packed elsewhere (release.yml publishes that same file).
const { values } = parseArgs({ options: { tarball: { type: "string" } } });

function run(command: string, args: string[], cwd: string, expectedStatus: number) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { cwd, encoding: "utf8", shell: false });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== expectedStatus)
    throw new Error(
      `Expected exit ${expectedStatus}, got ${result.status}: ${command} ${args.join(" ")}`,
    );
  return result;
}

try {
  let tarball = values.tarball === undefined ? undefined : resolve(values.tarball);
  if (tarball === undefined) {
    const [packed] = JSON.parse(
      execFileSync(npm, ["pack", "--json", "--pack-destination", work], { encoding: "utf8" }),
    ) as { filename: string }[];
    if (packed === undefined) throw new Error("npm pack reported no tarball");
    tarball = join(work, packed.filename);
  }
  const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.replace(/^package\//, ""));
  const allowed =
    /^(package\.json|README\.md|LICENSE|lib\/(bin\/|src\/((cli|core)\/)?)[\w-]+\.(js|d\.ts))$/;
  const unexpected = files.filter((path) => !allowed.test(path));
  if (unexpected.length > 0)
    throw new Error(`Unexpected files in the tarball: ${unexpected.join(", ")}`);
  console.log(
    `Testing ${basename(tarball)}: ${files.length} files, ${statSync(tarball).size} bytes`,
  );

  const app = join(work, "app");
  cpSync(assembly, join(app, "cdk.out"), { recursive: true });
  writeFileSync(join(app, "package.json"), `${JSON.stringify({ private: true }, null, 2)}\n`);
  run(npm, ["install", "--no-audit", "--no-fund", tarball], app, 0);
  for (const path of ["lib/src/index.d.ts", "lib/src/core/config.d.ts"])
    if (!readFileSync(join(app, "node_modules", "cdk-likec4", path), "utf8").includes("/**"))
      throw new Error(`${path} in the tarball has no JSDoc`);

  run(npx, ["--no-install", "cdk-likec4", "gen"], app, 0);
  const model = join(app, "architecture", "generated", "model.c4");
  const expected = join("fixtures", fixture, "expected", "model.c4");
  if (!readFileSync(model).equals(readFileSync(expected)))
    throw new Error(`${model} differs from ${expected}`);
  run(npx, ["--no-install", "cdk-likec4", "check"], app, 0);

  mkdirSync(join(app, "lib"), { recursive: true });
  writeFileSync(join(app, "lib", "names.ts"), "export const title: string = 'Artifact store';\n");
  writeFileSync(
    join(app, "cdk-likec4.config.ts"),
    [
      'import { defineConfig } from "cdk-likec4";',
      'import { title } from "./lib/names.ts";',
      "",
      "export default defineConfig({",
      '  rename: { "CdkLikec4Sample/Artifacts/Bucket": "store" },',
      '  title: { "cdkLikec4Sample.store": title },',
      "});",
      "",
    ].join("\n"),
  );
  const resolutions = ["nodenext", "bundler"];
  for (const moduleResolution of resolutions)
    writeFileSync(
      join(app, `tsconfig.${moduleResolution}.json`),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            module: moduleResolution === "bundler" ? "preserve" : moduleResolution,
            moduleResolution,
            strict: true,
            skipLibCheck: false,
            types: [],
            allowImportingTsExtensions: true,
            noEmit: true,
          },
          files: ["cdk-likec4.config.ts"],
        },
        null,
        2,
      )}\n`,
    );
  for (const type of [undefined, "commonjs", "module"]) {
    writeFileSync(
      join(app, "package.json"),
      `${JSON.stringify({ private: true, ...(type === undefined ? {} : { type }) }, null, 2)}\n`,
    );
    for (const moduleResolution of resolutions)
      run(process.execPath, [tsc, "-p", `tsconfig.${moduleResolution}.json`], app, 0);
    const { stderr } = run(npx, ["--no-install", "cdk-likec4", "gen"], app, 0);
    if (stderr !== "") throw new Error(`gen with a config file wrote to stderr: ${stderr}`);
    if (!readFileSync(model, "utf8").includes("    store = bucket 'Artifact store' {\n"))
      throw new Error(`${model} does not have the config's id and title`);
    run(npx, ["--no-install", "cdk-likec4", "check"], app, 0);
  }

  writeFileSync(join(app, "architecture", "views.c4"), "views {\n  view gone of gone {}\n}\n");
  run(npx, ["--no-install", "cdk-likec4", "check"], app, 1);

  // From here the folder that holds node_modules is a monorepo of two apps.
  const apps = ["orders", "site"].map((name) => join(app, "apps", name));
  for (const each of apps) {
    cpSync(assembly, join(each, "cdk.out"), { recursive: true });
    writeFileSync(join(each, "cdk.json"), "{}\n");
  }
  rmSync(join(app, "cdk.out"), { recursive: true });
  run(npx, ["--no-install", "cdk-likec4", "gen", "--root", "."], app, 0);
  for (const each of apps) {
    const written = join(each, "architecture", "generated", "model.c4");
    if (!readFileSync(written).equals(readFileSync(expected)))
      throw new Error(`${written} differs from ${expected}`);
  }
  run(npx, ["--no-install", "cdk-likec4", "check", "--root", "."], app, 0);
  console.log("pack smoke test passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
