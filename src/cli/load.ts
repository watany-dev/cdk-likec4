import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asError, InputError, missingFiles, parseJson } from "../core/index.js";
import type { GenerateInput } from "../core/index.js";
import { jsonOf } from "../core/ir.js";
import type { Json } from "../core/ir.js";

function readJson(assembly: string, shown: string, file: string) {
  let text: string;
  try {
    text = readFileSync(join(assembly, file), "utf8");
  } catch (error) {
    const { code }: NodeJS.ErrnoException = asError(error);
    throw new InputError(
      `Cannot read ${file} in the assembly directory ${shown} (${code}).`,
      "Run `cdk synth` first and pass its output directory with --assembly (default cdk.out).",
    );
  }
  return parseJson(text, file);
}

/** Reads manifest.json and every file it leads to. `shown` is the directory as the user gave it, for messages. */
export function loadAssembly(assembly: string, shown = assembly): GenerateInput {
  const files: Record<string, Json> = {};
  for (let missing = ["manifest.json"]; missing.length > 0; missing = missingFiles(files))
    for (const file of missing) files[file] = readJson(assembly, shown, file);
  return { files };
}

/** Reads the output of `terraform show -json`. `shown` is the file as the user gave it, for messages. */
export function loadPlan(file: string, shown = file): Json {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const { code }: NodeJS.ErrnoException = asError(error);
    throw new InputError(
      `Cannot read the Terraform plan ${shown} (${code}).`,
      "Write it with `terraform show -json <plan file>` and pass it with --plan.",
    );
  }
  try {
    return jsonOf(text);
  } catch (error) {
    throw new InputError(
      `${shown} is not valid JSON (${asError(error).message}).`,
      "Write it with `terraform show -json <plan file>`; the plan file itself is binary.",
    );
  }
}
