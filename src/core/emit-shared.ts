import { InputError } from "./errors.js";
import type { VpcPlace } from "./infer-placement.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Edge } from "./ir.js";
import { maskAccountIds } from "./mask.js";
import { CONTROL_CHARACTERS } from "./naming.js";
import type { ElementKind } from "./registry.js";

export function quote(value: string): string {
  const escaped = value
    .replace(CONTROL_CHARACTERS, " ")
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "\\'");
  return `'${escaped}'`;
}

export const mask = (path: string) => constructPath(maskAccountIds(path));

/**
 * Where a relation end is written: its module, its id there unless it is the module (with its
 * container's id first when it is in one), the module or container it is directly in, and its
 * full construct path.
 */
export interface End {
  readonly module: string;
  readonly id?: string;
  readonly scope: string;
  readonly kind?: ElementKind;
  readonly path: ConstructPath;
}

export interface Container {
  readonly id: string;
  readonly title: string;
  readonly description: string | undefined;
  /** Stack-relative. */
  readonly path: ConstructPath;
  readonly cdkPath: ConstructPath;
}

/** An element of a module, with its masked paths, id, and the VPC it is in, if one. */
export interface ModuleElement {
  readonly id: string;
  /** The id of the container it is in, if one. */
  readonly container: string | undefined;
  readonly place: VpcPlace | undefined;
  readonly kind: ElementKind;
  readonly icon: string | undefined;
  readonly title: string | undefined;
  readonly description: string | undefined;
  /** Stack-relative. */
  readonly path: ConstructPath;
  readonly cdkPath: ConstructPath;
  readonly cfnTypes: readonly string[];
}

/** The module of one stack, with its containers and elements sorted by id. */
export interface Module {
  readonly id: string;
  readonly title: string;
  readonly description: string | undefined;
  readonly stackPath: ConstructPath;
  readonly containers: readonly Container[];
  /** The module, then each container, by full id: where its elements are. */
  readonly scopes: readonly string[];
  readonly elements: readonly ModuleElement[];
}

/** An edge with its ends, its module when both ends are in one, and the refs that it is written with. */
export type Relation = Edge & {
  readonly source: End;
  readonly target: End;
  readonly module: string | undefined;
  readonly fromRef: string;
  readonly toRef: string;
};

/**
 * Whether LikeC4 can resolve a dotted reference: it cannot when a segment after a dot starts with
 * _ and a digit.
 */
export const resolvable = (ref: string) => !/\._[0-9]/.test(ref);

/**
 * The full id of an end for a relation between modules, or for a view naming the end; with
 * `inModule`, its id in its module, for a relation inside the module.
 */
export function dotted(
  end: End,
  referrer = "a relation from another stack",
  inModule = false,
): string {
  if (end.id === undefined) return end.module;
  const ref = inModule ? end.id : `${end.module}.${end.id}`;
  if (!resolvable(ref))
    throw new InputError(
      `Construct ${end.path} has the LikeC4 id ${end.id}, which ${referrer} cannot reference.`,
      "Rename the construct so that its stack-relative path starts with a letter; LikeC4 does not " +
        "resolve an id that starts with _ and a digit after a dot.",
    );
  return ref;
}
