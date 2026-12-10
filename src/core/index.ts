import { manifestWarnings, parseTemplate, parseTree, stackLayout } from "./assembly.js";
import { emit } from "./emit.js";
import { extract } from "./extract.js";
import { fold } from "./fold.js";
import { inferEvents } from "./infer-events.js";
import { inferIam } from "./infer-iam.js";
import type { Edge, Json } from "./ir.js";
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

/** One edge per direction between two elements; an event source says more than the IAM grant behind it. */
function mergeSameDirection(events: readonly Edge[], iam: readonly Edge[]): Edge[] {
  const taken = new Set(events.map((edge) => JSON.stringify([edge.from, edge.to])));
  return [...events, ...iam.filter((edge) => !taken.has(JSON.stringify([edge.from, edge.to])))];
}

export function generate(input: GenerateInput): GenerateResult {
  const warnings = manifestWarnings(input.manifest);
  const layout = stackLayout(input.manifest);
  const template = parseTemplate(input.template, layout.templateFile);
  const folded = fold(extract(layout, parseTree(input.tree), template));
  const iam = inferIam(template, folded.absorbedBy);
  const events = inferEvents(template, folded.absorbedBy);
  return {
    model: emit(folded, mergeSameDirection(events.edges, iam.edges)),
    warnings: [
      ...new Set([...warnings, ...iam.warnings, ...events.warnings].map(maskAccountIds)),
    ].sort(),
  };
}
