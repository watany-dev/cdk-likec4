declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Full construct path, e.g. `ApiStack/Handler/Resource`. */
export type ConstructPath = Brand<string, "ConstructPath">;
/** CloudFormation resource type, e.g. `AWS::Lambda::Function`. */
export type CfnType = Brand<string, "CfnType">;
export type LogicalId = Brand<string, "LogicalId">;

export interface StackNode {
  readonly level: "stack";
  readonly id: ConstructPath;
  readonly fqn?: string;
}

export interface ConstructNode {
  readonly level: "construct";
  readonly id: ConstructPath;
  readonly parent: ConstructPath;
  readonly fqn?: string;
}

export interface ResourceNode {
  readonly level: "resource";
  readonly id: ConstructPath;
  readonly parent: ConstructPath;
  readonly fqn?: string;
  readonly cfnType: CfnType;
  readonly logicalId: LogicalId;
}

export type Node = StackNode | ConstructNode | ResourceNode;

export interface Edge {
  readonly from: ConstructPath;
  readonly to: ConstructPath;
  readonly kind:
    | "invoke"
    | "read"
    | "write"
    | "readwrite"
    | "publish"
    | "trigger"
    | "route"
    | "uses"
    | "depends";
  readonly via: "iam" | "event-source" | "integration" | "env" | "ref" | "hint";
  readonly confidence: "high" | "medium" | "low";
  readonly evidence: readonly [string, ...string[]];
}

export interface Model {
  readonly schemaVersion: 1;
  readonly stages: readonly ["default"];
  /** Sorted by id. */
  readonly nodes: readonly Node[];
  readonly edges: readonly Edge[];
}
