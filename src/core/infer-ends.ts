import type { CfnResource, Template } from "./assembly.js";
import { referencedIds } from "./infer-iam.js";
import type { InferResult } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";
import { isAwsManagedKey } from "./unspecific.js";

export interface End {
  /** Property name used in warnings. */
  readonly name: string;
  readonly values: Json[];
  /** An end outside the stack gives no warning: its values may be addresses, not resources. */
  readonly quiet?: true;
}

export type Ends = (resource: CfnResource) => readonly [from: End, to: End];

/** Whether a value names a stack resource; `AWS::Region` and other pseudo parameters name none. */
export const namesStackResource = (value: Json | undefined) =>
  referencedIds(value).some((id) => !id.startsWith("AWS::"));

export const self = (resource: CfnResource): End => ({
  name: "self",
  values: [{ Ref: resource.logicalId }],
});

export function dig(value: Json | undefined, keys: readonly string[]): Json[] {
  if (Array.isArray(value)) return value.flatMap((item) => dig(item, keys));
  if (keys.length === 0) return value === undefined ? [] : [value];
  const [key, ...rest] = keys;
  return isJsonObject(value) ? dig(value[key as string], rest) : [];
}

export const quiet = (end: End): End => ({ ...end, quiet: true });

export const at = (resource: CfnResource, path: string, ...more: readonly string[]): End => ({
  name: path.split(".")[0] as string,
  values: [path, ...more].flatMap((each) => dig(resource.properties, each.split("."))),
});

export interface Relation {
  readonly kind: Edge["kind"];
  readonly via: Edge["via"];
  readonly confidence: Edge["confidence"];
  readonly warningSubject: string;
}

export function inferFromEnds(
  table: Readonly<Record<string, Ends | readonly Ends[]>>,
  relation: Relation,
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  hidden: ReadonlySet<string>,
): InferResult {
  const isHidden = (value: Json) => {
    const ids = referencedIds(value);
    return ids.length > 0 && ids.every((id) => hidden.has(id));
  };
  const elementsOf = (end: End): ConstructPath[] => [
    ...new Set(
      referencedIds(end.values)
        .map((id) => absorbedBy.get(id))
        .filter((element) => element !== undefined),
    ),
  ];
  const warnings: string[] = [];
  const unlisted: string[] = [];
  // Resources arrive sorted by logical id, so evidence is already in order.
  const evidenceByPair = new Map<
    string,
    { from: ConstructPath; to: ConstructPath; evidence: Set<string> }
  >();

  for (const resource of template.resources)
    for (const endsOf of [table[resource.type] ?? []].flat()) {
      const [source, target] = endsOf(resource).map((end): End => ({
        ...end,
        values: end.values.filter((value) => !isHidden(value)),
      })) as [End, End];
      if (source.values.length === 0 || target.values.length === 0) continue;
      const sources = elementsOf(source);
      const targets = elementsOf(target);
      const missing = sources.length === 0 ? source : targets.length === 0 ? target : undefined;
      if (missing !== undefined) {
        if (missing.quiet) continue;
        (missing.values.every(isAwsManagedKey) ? unlisted : warnings).push(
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
    confidence: relation.confidence,
    evidence: [...evidence],
  }));
  return { edges, warnings, unlisted };
}
