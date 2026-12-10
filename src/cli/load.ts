/** Loader: reads an existing cdk.out with node:fs. No synth, no network, no AWS credentials. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InputError, parseJson, stackLayout } from "../core/index.js";
import type { GenerateInput } from "../core/index.js";

function readJson(assembly: string, file: string) {
  let text: string;
  try {
    text = readFileSync(join(assembly, file), "utf8");
  } catch (error) {
    throw new InputError(
      `Cannot read ${file} in the assembly directory ${assembly} (${(error as NodeJS.ErrnoException).code}).`,
      "Run `cdk synth` first and pass its output directory with --assembly (default cdk.out).",
    );
  }
  return parseJson(text, file);
}

export function loadAssembly(assembly: string): GenerateInput {
  const manifest = readJson(assembly, "manifest.json");
  const layout = stackLayout(manifest);
  return {
    manifest,
    tree: readJson(assembly, layout.treeFile),
    template: readJson(assembly, layout.templateFile),
  };
}
