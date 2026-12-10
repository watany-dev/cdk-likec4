import type { CfnResource, Template } from "./assembly.js";
import { referencedIds } from "./infer-iam.js";
import type { InferResult } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";

export interface End {
  /** Property name used in warnings. */
  readonly name: string;
  readonly values: Json[];
}

export type Ends = (resource: CfnResource) => readonly [from: End, to: End];

export const self = (resource: CfnResource): End => ({
  name: "self",
  values: [{ Ref: resource.logicalId }],
});

function dig(value: Json | undefined, keys: readonly string[]): Json[] {
  if (Array.isArray(value)) return value.flatMap((item) => dig(item, keys));
  if (keys.length === 0) return value === undefined ? [] : [value];
  const [key, ...rest] = keys;
  return isJsonObject(value) ? dig(value[key as string], rest) : [];
}

/** An end that names nothing, so the resource gives no relation and no warning. */
export const none = (name: string): End => ({ name, values: [] });

export const at = (resource: CfnResource, path: string, ...more: readonly string[]): End => ({
  name: path.split(".")[0] as string,
  values: [path, ...more].flatMap((each) => dig(resource.properties, each.split("."))),
});

export interface Relation {
  readonly kind: Edge["kind"];
  readonly via: Edge["via"];
  readonly warningSubject: string;
}

export function inferFromEnds(
  table: Readonly<Record<string, Ends>>,
  relation: Relation,
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  /** References to resources `hideInternal` removed; an end that names one is dropped silently. */
  hidden: ReadonlySet<string>,
): InferResult {
  const elementsOf = (end: End): ConstructPath[] => [
    ...new Set(
      referencedIds(end.values)
        .map((id) => absorbedBy.get(id))
        .filter((element) => element !== undefined),
    ),
  ];
  const warnings: string[] = [];
  // Resources arrive sorted by logical id, so evidence is already in order.
  const evidenceByPair = new Map<
    string,
    { from: ConstructPath; to: ConstructPath; evidence: Set<string> }
  >();

  for (const resource of template.resources) {
    const ends = table[resource.type]?.(resource);
    if (ends === undefined || ends.some((end) => end.values.length === 0)) continue;
    const [source, target] = ends;
    const sources = elementsOf(source);
    const targets = elementsOf(target);
    const missing = sources.length === 0 ? source : targets.length === 0 ? target : undefined;
    if (missing !== undefined) {
      if (referencedIds(missing.values).some((id) => hidden.has(id))) continue;
      warnings.push(
        `${relation.warningSubject} ${resource.logicalId} (${resource.type}): ${missing.name} is not in this stack; no relation inferred.`,
      );
      continue;
    }
    for (const from of sources) {
      for (const to of targets.filter((target) => target !== from)) {
        const key = JSON.stringify([from, to]);
        const pair = evidenceByPair.get(key) ?? { from, to, evidence: new Set<string>() };
        pair.evidence.add(`${resource.logicalId}: ${resource.type}`);
        evidenceByPair.set(key, pair);
      }
    }
  }

  const edges = [...evidenceByPair.values()].map(({ from, to, evidence }): Edge => ({
    from,
    to,
    kind: relation.kind,
    via: relation.via,
    confidence: "high",
    evidence: [...evidence],
  }));
  return { edges, warnings };
}
