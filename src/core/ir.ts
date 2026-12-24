declare const constructPathBrand: unique symbol;

export type ConstructPath = string & { readonly [constructPathBrand]: true };

export function constructPath(value: string): ConstructPath {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only place that makes the brand
  return value as ConstructPath;
}

export type Json = null | boolean | number | string | Json[] | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };

/** `JSON.parse`, typed as what it returns. Throws the SyntaxError of a text that is not JSON. */
export function jsonOf(text: string): Json {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse returns `any`, which is always a Json
  return JSON.parse(text) as Json;
}

export function isJsonObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface Model {
  readonly nodes: readonly Node[];
}

export interface Node {
  readonly id: ConstructPath;
  readonly parent?: ConstructPath;
  readonly level: "stack" | "construct" | "resource";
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
