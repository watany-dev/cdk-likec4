import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InputError, parseJson, stackLayouts } from "../core/index.js";
import type { GenerateInput, StackLayout } from "../core/index.js";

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
  const layouts = stackLayouts(manifest);
  return {
    manifest,
    tree: readJson(assembly, shown, (layouts[0] as StackLayout).treeFile),
    templates: Object.fromEntries(
      layouts.map((layout) => [
        layout.templateFile,
        readJson(assembly, shown, layout.templateFile),
      ]),
    ),
  };
}
