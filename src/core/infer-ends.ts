import type { CfnResource, Template } from "./assembly.js";
import { referencedIds } from "./cfn-values.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json, InferResult } from "./ir.js";
import type { NameLookup } from "./names.js";
import { isAwsManagedKey } from "./unspecific.js";

/** A value with the property path that holds it; warnings name the path, never the value. */
export interface Held {
  readonly property: string;
  readonly value: Json;
}

export interface End {
  readonly values: readonly Held[];
  /** An end outside the stack gives no warning: its values may be addresses, not resources. */
  readonly quiet?: true;
  /** A value outside the stack gives a warning even next to one inside it. */
  readonly each?: true;
}

export type Ends = (resource: CfnResource) => readonly [from: End, to: End];

/** Whether a value names a stack resource; `AWS::Region` and other pseudo parameters name none. */
export const namesStackResource = (value: Json | undefined) => referencedIds(value).length > 0;

export const self = (resource: CfnResource): End => ({
  values: [{ property: "self", value: { Ref: resource.logicalId } }],
});

export function dig(value: Json | undefined, keys: readonly string[]): Json[] {
  if (Array.isArray(value)) return value.flatMap((item) => dig(item, keys));
  const [key, ...rest] = keys;
  if (key === undefined) return value === undefined ? [] : [value];
  return isJsonObject(value) ? dig(value[key], rest) : [];
}

export const quiet = (end: End): End => ({ ...end, quiet: true });
export const each = (end: End): End => ({ ...end, each: true });

export const valuesAt = (resource: CfnResource, path: string): Json[] =>
  dig(resource.properties, path.split("."));

export const at = (resource: CfnResource, ...paths: readonly string[]): End => ({
  values: paths.flatMap((property) =>
    valuesAt(resource, property).map((value) => ({ property, value })),
  ),
});

type Naming =
  | { readonly byRef: true }
  | { readonly byRef: false; readonly nameEvidence: readonly string[] };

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
  named: NameLookup = () => undefined,
): InferResult {
  const isHidden = (value: Json) => {
    const ids = referencedIds(value);
    return ids.length > 0 && ids.every((id) => hidden.has(id));
  };
  const visible = (end: End): End => ({
    ...end,
    values: end.values.filter(({ value }) => !isHidden(value)),
  });
  const elementsOf = (end: End): Map<ConstructPath, Naming> => {
    const elements = new Map<ConstructPath, Naming>();
    for (const { value } of end.values) {
      const byRef = referencedIds(value)
        .map((id) => absorbedBy.get(id))
        .filter((element) => element !== undefined);
      for (const element of byRef) elements.set(element, { byRef: true });
      const byName = byRef.length === 0 ? named(value) : undefined;
      const naming = byName === undefined ? undefined : elements.get(byName.element);
      if (byName !== undefined && naming?.byRef !== true)
        elements.set(byName.element, {
          byRef: false,
          nameEvidence: [...(naming?.nameEvidence ?? []), byName.evidence],
        });
    }
    return elements;
  };
  const warnings: string[] = [];
  const unlisted: string[] = [];
  const warn = (resource: CfnResource, outside: readonly Held[]) => {
    for (const property of new Set(outside.map((held) => held.property))) {
      const values = outside.filter((held) => held.property === property);
      (values.every(({ value }) => isAwsManagedKey(value)) ? unlisted : warnings).push(
        `${relation.warningSubject} ${resource.logicalId} (${resource.type}): ${property} is not in this stack; no relation inferred.`,
      );
    }
  };
  // Resources arrive sorted by logical id, so evidence is already in order.
  const evidenceByPair = new Map<
    string,
    {
      from: ConstructPath;
      to: ConstructPath;
      evidence: Set<string>;
      nameEvidence: Set<string>;
      byRef: boolean;
    }
  >();

  for (const resource of template.resources)
    for (const endsOf of [table[resource.type] ?? []].flat()) {
      const [from, to] = endsOf(resource);
      const [source, target] = [visible(from), visible(to)];
      if (source.values.length === 0 || target.values.length === 0) continue;
      const sources = elementsOf(source);
      const targets = elementsOf(target);
      const missing = sources.size === 0 ? source : targets.size === 0 ? target : undefined;
      if (missing !== undefined) {
        if (!missing.quiet) warn(resource, missing.values);
        continue;
      }
      for (const end of [source, target])
        if (end.each)
          warn(
            resource,
            end.values.filter((held) => elementsOf({ values: [held] }).size === 0),
          );
      for (const [from, fromNaming] of sources) {
        for (const [to, toNaming] of [...targets].filter(([target]) => target !== from)) {
          const key = JSON.stringify([from, to]);
          const pair = evidenceByPair.get(key) ?? {
            from,
            to,
            evidence: new Set<string>(),
            nameEvidence: new Set<string>(),
            byRef: false,
          };
          pair.evidence.add(`${resource.logicalId}: ${resource.type}`);
          for (const naming of [fromNaming, toNaming])
            if (!naming.byRef) for (const each of naming.nameEvidence) pair.nameEvidence.add(each);
          if (fromNaming.byRef && toNaming.byRef) pair.byRef = true;
          evidenceByPair.set(key, pair);
        }
      }
    }

  const edges = [...evidenceByPair.values()].map(
    ({ from, to, evidence, nameEvidence, byRef }): Edge => ({
      from,
      to,
      kind: relation.kind,
      via: relation.via,
      confidence: byRef ? relation.confidence : "medium",
      evidence: [...evidence, ...[...nameEvidence].sort()],
    }),
  );
  return { edges, warnings, unlisted };
}
