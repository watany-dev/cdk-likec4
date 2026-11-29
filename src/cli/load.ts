import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, parseTemplate, parseTree } from "../core/assembly.js";
import { InputError } from "../core/errors.js";
import type { ExtractInput } from "../core/extract.js";

function readJson(dir: string, file: string): unknown {
  const path = join(dir, file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new InputError("invalid-input", `cannot read ${path}; run cdk synth or pass --assembly`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError("invalid-input", `${path} is not valid JSON`);
  }
}

/** Reads a single-stack cloud assembly directory and parses it at the boundary. */
export function loadAssembly(dir: string): ExtractInput {
  const manifest = parseManifest(readJson(dir, "manifest.json"));
  return {
    tree: parseTree(readJson(dir, manifest.treeFile), manifest.treeFile),
    stackPath: manifest.stackPath,
    template: parseTemplate(readJson(dir, manifest.templateFile), manifest.templateFile),
  };
}
