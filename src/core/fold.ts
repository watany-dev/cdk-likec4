/** Mapper, P0 subset: fold rules 1 and 3 of spec §5 into leaf elements under one module per stack. */
import { constructPath } from "./ir.js";
import type { ConstructPath, Model, Node } from "./ir.js";
import { isAuxiliary, kindOf } from "./registry.js";
import type { ElementKind } from "./registry.js";

/** Child ids that mark the primary L1 resource of a construct (rule 1). */
export const PRIMARY_CHILD_IDS: readonly string[] = ["Resource", "Default"];

export interface Element {
  /** Stack-relative construct path, e.g. `Artifacts/Bucket`. */
  readonly path: ConstructPath;
  readonly kind: ElementKind;
  /** Sorted, distinct CloudFormation types of the absorbed resources. */
  readonly cfnTypes: readonly string[];
}

export interface Folded {
  /** Construct path of the stack; becomes the top-level `module`. */
  readonly stackPath: ConstructPath;
  /** Sorted by path. */
  readonly elements: readonly Element[];
  /** Every logical id that belongs to an element. Dropped auxiliary resources are absent. */
  readonly absorbedBy: ReadonlyMap<string, ConstructPath>;
}

interface Resource {
  readonly logicalId: string;
  readonly type: string;
  readonly segments: readonly string[];
}

export function fold(model: Model): Folded {
  const stack = model.nodes.find((node) => node.level === "stack") as Node;
  const prefix = `${stack.id}/`;
  const resources: Resource[] = model.nodes
    .filter((node) => node.level === "resource")
    .map((node) => ({
      logicalId: node.logicalId as string,
      type: node.cfnType as string,
      segments: node.id.slice(prefix.length).split("/"),
    }));
  const byPath = new Map(resources.map((resource) => [resource.segments.join("/"), resource]));

  /** The non-auxiliary primary resource of a construct, if any (rules 1 and 3). */
  const primaryOf = (path: string): Resource | undefined =>
    PRIMARY_CHILD_IDS.map((id) => byPath.get(`${path}/${id}`)).find(
      (resource) => resource !== undefined && !isAuxiliary(resource.type),
    );

  /** The outermost ancestor-or-self path of a resource that passes the test. */
  const outermost = (resource: Resource, test: (path: string) => boolean): string | undefined => {
    for (let depth = 1; depth <= resource.segments.length; depth++) {
      const path = resource.segments.slice(0, depth).join("/");
      if (test(path)) return path;
    }
    return undefined;
  };
  const isOwner = (path: string) => primaryOf(path) !== undefined;
  // A non-auxiliary resource outside every rule-1 element becomes its own leaf, which is kept
  // (like any leaf) from containing other elements.
  const standalone = new Set(
    resources
      .filter(
        (resource) => !isAuxiliary(resource.type) && outermost(resource, isOwner) === undefined,
      )
      .map((resource) => resource.segments.join("/")),
  );

  const absorbedBy = new Map<string, ConstructPath>();
  const members = new Map<string, Resource[]>();
  for (const resource of resources) {
    // The outermost leaf above (or at) the resource absorbs it; auxiliary leftovers are dropped.
    const owner = outermost(resource, (path) => isOwner(path) || standalone.has(path));
    if (owner === undefined) continue;
    absorbedBy.set(resource.logicalId, constructPath(owner));
    members.set(owner, [...(members.get(owner) ?? []), resource]);
  }

  const elements = [...members]
    .map(([path, absorbed]): Element => {
      const kindSource = primaryOf(path) ?? (byPath.get(path) as Resource);
      return {
        path: constructPath(path),
        kind: kindOf(kindSource.type),
        cfnTypes: [...new Set(absorbed.map((resource) => resource.type))].sort(),
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  return { stackPath: stack.id, elements, absorbedBy };
}
