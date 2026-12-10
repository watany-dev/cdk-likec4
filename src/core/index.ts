import { manifestWarnings, parseTemplate, parseTree, stackLayout } from "./assembly.js";
import { emit } from "./emit.js";
import { extract } from "./extract.js";
import { fold } from "./fold.js";
import { inferIam } from "./infer-iam.js";
import type { Json } from "./ir.js";
import { maskAccountIds } from "./mask.js";

export { parseJson, stackLayout } from "./assembly.js";
export type { StackLayout } from "./assembly.js";
export { firstDifferentLine } from "./diff.js";
export { compare } from "./emit.js";
export { InputError } from "./errors.js";
export { maskAccountIds } from "./mask.js";
export { oneLine } from "./one-line.js";

export interface GenerateInput {
  readonly manifest: Json;
  readonly tree: Json;
  readonly template: Json;
}

export interface GenerateResult {
  /** Contents of `model.c4`. */
  readonly model: string;
  /** Sorted, distinct; for stderr, never part of the output. */
  readonly warnings: readonly string[];
}

export function generate(input: GenerateInput): GenerateResult {
  const warnings = manifestWarnings(input.manifest);
  const layout = stackLayout(input.manifest);
  const template = parseTemplate(input.template, layout.templateFile);
  const folded = fold(extract(layout, parseTree(input.tree), template));
  const iam = inferIam(template, folded.absorbedBy);
  return {
    model: emit(folded, iam.edges),
    warnings: [...new Set([...warnings, ...iam.warnings].map(maskAccountIds))].sort(),
  };
}
