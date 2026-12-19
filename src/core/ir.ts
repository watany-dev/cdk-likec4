declare const constructPathBrand: unique symbol;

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
  /** Template that declares a resource node; nested stacks have templates of their own. */
  readonly templateFile?: string;
  /** A custom resource that a resource of a type that is not auxiliary names with `Ref` (INV-39). */
  readonly namedByRef?: true;
}

export type EdgeKind =
  | "invoke"
  | "read"
  | "write"
  | "readwrite"
  | "publish"
  | "trigger"
  | "route"
  | "connect"
  | "uses"
  | "monitor"
  | "deploy"
  | "hosts"
  | "depends";

export interface Edge {
  /** Caller side. */
  readonly from: ConstructPath;
  /** Callee side. */
  readonly to: ConstructPath;
  readonly kind: EdgeKind;
  readonly via:
    | "iam"
    | "event-source"
    | "integration"
    | "security-group"
    | "env"
    | "ref"
    | "metric"
    | "cache"
    | "pipeline"
    | "product"
    | "service-token"
    | "hint";
  readonly confidence: "high" | "medium" | "low";
  readonly evidence: readonly string[];
}

export interface InferResult {
  readonly edges: readonly Edge[];
  readonly warnings: readonly string[];
  /** Warnings about things no stack can hold; for --verbose, summed up in one line otherwise. */
  readonly unlisted?: readonly string[];
}
