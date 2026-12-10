/** Spec §4 intermediate representation. Pure data; no I/O. */

declare const constructPathBrand: unique symbol;

/** A construct path such as `ApiStack/Handler`. Branded so plain strings are not mixed in by accident. */
export type ConstructPath = string & { readonly [constructPathBrand]: true };

export function constructPath(value: string): ConstructPath {
  return value as ConstructPath;
}

export type Json = null | boolean | number | string | Json[] | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };

export function isJsonObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface Model {
  readonly schemaVersion: 1;
  readonly stages: readonly string[];
  readonly nodes: readonly Node[];
  readonly edges: readonly Edge[];
}

export interface Node {
  readonly id: ConstructPath;
  readonly parent?: ConstructPath;
  readonly level: "stage" | "stack" | "construct" | "resource";
  readonly fqn?: string;
  readonly cfnType?: string;
  readonly logicalId?: string;
}

export type EdgeKind =
  | "invoke"
  | "read"
  | "write"
  | "readwrite"
  | "publish"
  | "trigger"
  | "route"
  | "uses"
  | "depends";

export interface Edge {
  /** Caller side. */
  readonly from: ConstructPath;
  /** Callee side. */
  readonly to: ConstructPath;
  readonly kind: EdgeKind;
  readonly via: "iam" | "event-source" | "integration" | "env" | "ref" | "hint";
  readonly confidence: "high" | "medium" | "low";
  readonly evidence: readonly string[];
}
