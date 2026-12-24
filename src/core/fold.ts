import { compare } from "./compare.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Model, Node } from "./ir.js";
import {
  iconOf,
  isAuxiliary,
  kindOf,
  UNSPLIT_CHILDREN,
  UNSPLIT_CONSTRUCT_FQNS,
} from "./registry.js";
import { must } from "./must.js";
import type { ElementKind, Icon } from "./registry.js";

export const PRIMARY_CHILD_IDS: readonly string[] = ["Resource", "Default"];

export interface Element {
  /** Stack-relative construct path, e.g. `Artifacts/Bucket`. */
  readonly path: ConstructPath;
  /** CloudFormation type of the resource that decides `kind` and `icon`. */
  readonly primaryType: string;
  readonly kind: ElementKind;
  /** Decided by the same resource as `kind`; absent when no bundled icon fits. */
  readonly icon: Icon | undefined;
  /** Sorted, distinct CloudFormation types of the absorbed resources. */
  readonly cfnTypes: readonly string[];
}

export interface Folded {
  readonly stackPath: ConstructPath;
  /** Sorted by path. */
  readonly elements: readonly Element[];
  /**
   * Full construct path of every resource node that belongs to an element → the element's path.
   * Dropped auxiliary resources are absent.
   */
  readonly absorbedBy: ReadonlyMap<ConstructPath, ConstructPath>;
}

interface Resource {
  readonly id: ConstructPath;
  readonly type: string;
  readonly segments: readonly string[];
  readonly auxiliary: boolean;
}

export function fold(model: Model): Folded {
  const stack = must(model.nodes.find((node) => node.level === "stack"));
  const prefix = `${stack.id}/`;
  const resources: Resource[] = model.nodes
    .filter((node) => node.level === "resource")
    .map((node) => ({
      id: node.id,
      type: must(node.cfnType),
      segments: node.id.slice(prefix.length).split("/"),
      auxiliary: node.namedByRef !== true && isAuxiliary(must(node.cfnType)),
    }));
  const byPath = new Map(resources.map((resource) => [resource.segments.join("/"), resource]));

  const primaryOf = (path: string): Resource | undefined =>
    PRIMARY_CHILD_IDS.map((id) => byPath.get(`${path}/${id}`)).find(
      (resource) => resource !== undefined && !resource.auxiliary,
    );

  const outermost = (resource: Resource, test: (path: string) => boolean): string | undefined => {
    for (let depth = 1; depth <= resource.segments.length; depth++) {
      const path = resource.segments.slice(0, depth).join("/");
      if (test(path)) return path;
    }
    return undefined;
  };
  const fqnOf = new Map<ConstructPath | undefined, string | undefined>(
    model.nodes.map((node) => [node.id, node.fqn]),
  );
  const isUnsplit = (node: Node) =>
    UNSPLIT_CONSTRUCT_FQNS.some((fqn) => fqn === node.fqn) ||
    UNSPLIT_CHILDREN.some(
      ([parentFqn, id]) =>
        node.id === `${node.parent}/${id}` && fqnOf.get(node.parent) === parentFqn,
    );
  const unsplit = new Set(
    model.nodes
      .filter(isUnsplit)
      .map((node) => node.id.slice(prefix.length))
      .filter((path) =>
        resources.some(
          (resource) => !resource.auxiliary && resource.segments.join("/").startsWith(`${path}/`),
        ),
      ),
  );
  const isOwner = (path: string) => primaryOf(path) !== undefined || unsplit.has(path);
  const standalone = new Set(
    resources
      .filter((resource) => !resource.auxiliary && outermost(resource, isOwner) === undefined)
      .map((resource) => resource.segments.join("/")),
  );

  const absorbedBy = new Map<ConstructPath, ConstructPath>();
  const members = new Map<string, Resource[]>();
  for (const resource of resources) {
    const owner = outermost(resource, (path) => isOwner(path) || standalone.has(path));
    if (owner === undefined) continue;
    absorbedBy.set(resource.id, constructPath(owner));
    members.set(owner, [...(members.get(owner) ?? []), resource]);
  }

  const elements = [...members]
    .map(([path, absorbed]): Element => {
      const kindSource =
        primaryOf(path) ??
        byPath.get(path) ??
        must(absorbed.find((resource) => !resource.auxiliary));
      return {
        path: constructPath(path),
        primaryType: kindSource.type,
        kind: kindOf(kindSource.type),
        icon: iconOf(kindSource.type),
        cfnTypes: [...new Set(absorbed.map((resource) => resource.type))].sort(),
      };
    })
    .sort((a, b) => compare(a.path, b.path));
  return { stackPath: stack.id, elements, absorbedBy };
}
