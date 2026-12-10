/** Loader: reads an existing cdk.out with node:fs. No synth, no network, no AWS credentials. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InputError, parseJson, stackLayout } from "../core/index.js";
import type { GenerateInput } from "../core/index.js";

function readJson(assembly: string, shown: string, file: string) {
  let text: string;
  try {
    text = readFileSync(join(assembly, file), "utf8");
  } catch (error) {
    throw new InputError(
      `Cannot read ${file} in the assembly directory ${shown} (${(error as NodeJS.ErrnoException).code}).`,
      "Run `cdk synth` first and pass its output directory with --assembly (default cdk.out).",
    );
  }
  return parseJson(text, file);
}

/** `shown` is the directory as the user gave it, for messages. */
export function loadAssembly(assembly: string, shown = assembly): GenerateInput {
  const manifest = readJson(assembly, shown, "manifest.json");
  const layout = stackLayout(manifest);
  return {
    manifest,
    tree: readJson(assembly, shown, layout.treeFile),
    template: readJson(assembly, shown, layout.templateFile),
  };
}
