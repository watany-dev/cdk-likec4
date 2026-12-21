import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const fixture = process.env.FIXTURE ?? "artifact-store";
const assembly = resolve("cdk.out");
if (!existsSync(join(assembly, "manifest.json")))
  throw new Error(`No cloud assembly at ${assembly}. Run \`npm run synth\` first.`);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const work = mkdtempSync(join(tmpdir(), "cdk-likec4-pack-"));
// --pack-destination <dir> keeps the tarball that this script tested (release.yml publishes it).
const { values } = parseArgs({ options: { "pack-destination": { type: "string" } } });
const destination = resolve(values["pack-destination"] ?? work);
mkdirSync(destination, { recursive: true });

function run(command, args, cwd, expectedStatus) {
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
  const [packed] = JSON.parse(
    execFileSync(npm, ["pack", "--json", "--pack-destination", destination], { encoding: "utf8" }),
  );
  const allowed =
    /^(package\.json|README\.md|LICENSE|lib\/(bin\/|src\/((cli|core)\/)?)[\w-]+\.(js|d\.ts))$/;
  const unexpected = packed.files.map((file) => file.path).filter((path) => !allowed.test(path));
  if (unexpected.length > 0) throw new Error(`Unexpected files in the tarball: ${unexpected}`);
  console.log(`Packed ${packed.filename}: ${packed.files.length} files, ${packed.size} bytes`);

  const app = join(work, "app");
  cpSync(assembly, join(app, "cdk.out"), { recursive: true });
  writeFileSync(join(app, "package.json"), `${JSON.stringify({ private: true }, null, 2)}\n`);
  run(npm, ["install", "--no-audit", "--no-fund", join(destination, packed.filename)], app, 0);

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
  for (const type of [undefined, "commonjs", "module"]) {
    writeFileSync(
      join(app, "package.json"),
      `${JSON.stringify({ private: true, ...(type === undefined ? {} : { type }) }, null, 2)}\n`,
    );
    const { stderr } = run(npx, ["--no-install", "cdk-likec4", "gen"], app, 0);
    if (stderr !== "") throw new Error(`gen with a config file wrote to stderr: ${stderr}`);
    if (!readFileSync(model, "utf8").includes("    store = bucket 'Artifact store' {\n"))
      throw new Error(`${model} does not have the config's id and title`);
    run(npx, ["--no-install", "cdk-likec4", "check"], app, 0);
  }

  writeFileSync(join(app, "architecture", "views.c4"), "views {\n  view gone of gone {}\n}\n");
  run(npx, ["--no-install", "cdk-likec4", "check"], app, 1);
  console.log("pack smoke test passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
